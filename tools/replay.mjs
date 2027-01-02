// The estimator's check (#69): replay a database's history in time order and predict each run from
// the earlier passing runs only, with another tree's plan.mjs (the base) and with this one's. A
// change to shapes() or the estimator should not predict worse than its base on the same history.
//
//   node tools/replay.mjs <copy of jobq.db> <base plan.mjs> [config.json] [runs.tsv]
//
// Take the copy with VACUUM INTO, never by copying the file (WAL). The base: for example
// `git show origin/main:plan.mjs > /tmp/plan-main.mjs`. config.json: the server's, for its machines'
// speeds (else 1). runs.tsv: more runs from outside jobq, one per
// line: <end, epoch s> <tab> <seconds> <tab> <exit> <tab> <tab> <tab> <command> (all on one machine,
// "pc"). Prints, per set of runs: how many each predicts, the median and p90 of |predicted − actual| /
// actual, the share within 2x, and the runs where the two differ by more than 2x. Then the jobq runs a
// stated estimate priced (#316): each priced as submitted, with its --minutes and --cores, scored where
// either tree's source is that estimate (a machine's speed or pace acts there).
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [dbFile, baseFile, configFile, tsv] = process.argv.slice(2);
if (!dbFile || !baseFile) {
  console.error('usage: node tools/replay.mjs <copy of jobq.db> <base plan.mjs> [config.json] [runs.tsv]');
  process.exit(2);
}
const base = await import(pathToFileURL(path.resolve(baseFile)).href);
const head = await import(new URL('../plan.mjs', import.meta.url).href);
const db = new DatabaseSync(dbFile, { readOnly: true });
const speed = {};
if (configFile) for (const m of JSON.parse(readFileSync(configFile, 'utf8')).machines ?? []) speed[m.name] = m.speed ?? 1;
const med = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.floor(p * (xs.length - 1))];

const jobs = db.prepare("SELECT * FROM jobs WHERE state IN ('done','failed') AND kind != 'ci' AND hold = 0 AND started IS NOT NULL AND ended IS NOT NULL").all();
const jobEnds = new Set(jobs.map((j) => j.ended));
// History rows that are not these jobs (an import, lane holds): their shape only, the same for both.
const prior = db.prepare('SELECT * FROM history ORDER BY at, rowid').all().filter((h) => !jobEnds.has(h.at));
// #324: a run's worker setup (its last attempt's), where the copy has them.
const has = (table, col) => db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(col);
const setupOf = new Map(has('runs', 'setup') ? db.prepare('SELECT job, setup FROM runs ORDER BY job, attempt').all().map((r) => [r.job, r.setup]) : []);
const runs = jobs.map((j) => ({ src: 'jobq', setup: setupOf.get(j.id) ?? null, id: j.id, cmd: j.cmd, kind: j.kind, machine: j.machine, start: j.started, end: j.ended, ms: j.ended - j.started, peak: j.peak, exit: j.exit, cap: j.cap, minutes: j.minutes, cores: j.cores }));
// Each run's steps (#139), known once it ended: for a base that reads none, an argument it ignores.
const stepRows = db.prepare(`SELECT s.job, s.attempt, j.cmd, r.machine, s.key, s.ms, s.exit, s.n, s.start_ms AS start, r.ended - r.claimed AS run, r.ended, j.cap, r.ended AS at${has('runs', 'setup') ? ', r.setup' : ''} FROM steps s JOIN jobs j ON j.id = s.job JOIN runs r ON r.job = s.job AND r.attempt = s.attempt ORDER BY s.job, s.attempt, s.i`).all();
if (tsv) {
  for (const l of readFileSync(tsv, 'utf8').split('\n').filter(Boolean)) {
    const [t, secs, rc, , , cmd] = l.split('\t');
    const kind = /playwright/.test(cmd) ? 'spec' : /dotnet test|vp test/.test(cmd) ? 'unit' : /build/.test(cmd) ? 'build' : 'check';
    runs.push({ src: 'tsv', cmd: cmd.trim(), kind, machine: 'pc', start: (+t - +secs) * 1000, end: +t * 1000, ms: +secs * 1000, peak: null, exit: +rc });
  }
}
runs.sort((a, b) => a.end - b.end);

function replay(mod) {
  const hist = prior.map((h) => ({ shape: h.shape, fallback: h.fallback, kind: h.kind, machine: h.machine, ms: h.ms, peak: h.peak, at: h.at, cap: h.cap, setup: h.setup ?? null, recorded: false }));
  return runs.map((r) => {
    const sh = mod.shapes(r.cmd);
    const est = mod.makeEstimator(hist.filter((h) => h.at < r.start), speed, stepRows.filter((s) => s.ended < r.start));
    const d = est.duration({ ...sh, cmd: r.cmd, kind: r.kind, cores: 0, minutes: 0 }, r.machine);
    // As submitted (#316): a stated job's own estimate, where nothing better priced it.
    const s = r.minutes > 0 ? est.duration({ ...sh, cmd: r.cmd, kind: r.kind, cores: r.cores ?? 0, minutes: r.minutes }, r.machine) : null;
    if (r.exit === 0) hist.push({ shape: sh.shape, fallback: sh.fallback, kind: r.kind, machine: r.machine, ms: r.ms, peak: r.peak, at: r.end, cap: r.cap, setup: r.setup ?? null, job: r.id, cmd: r.src === 'jobq' ? r.cmd : null, recorded: true });
    return { r, shape: sh.shape, pred: /^(estimate|default)/.test(d.source) ? null : d.ms, stated: s?.ms ?? null, byEstimate: !!s && /^estimate/.test(s.source) };
  });
}
const row = (label, xs) => {
  const got = xs.filter((x) => x.pred > 0);
  const e = got.map((x) => Math.abs(x.pred - x.r.ms) / x.r.ms);
  const w2 = got.filter((x) => x.pred / x.r.ms <= 2 && x.pred / x.r.ms >= 0.5).length;
  const p = (v) => (v == null ? '-' : `${Math.round(v * 100)} %`);
  return `| ${label} | ${xs.length} | ${got.length} | ${p(e.length && med(e))} | ${p(e.length && pct(e, 0.9))} | ${p(got.length && w2 / got.length)} |`;
};
const a = replay(base);
const b = replay(head);
const sets = { 'runs of 10 s+': (x) => x.r.ms >= 10_000, 'jobq runs of 10 s+': (x) => x.r.ms >= 10_000 && x.r.src === 'jobq', 'passing runs of 10 s+': (x) => x.r.ms >= 10_000 && x.r.exit === 0 };
for (const [name, f] of Object.entries(sets)) {
  console.log(`\n### ${name}\n| key | runs | predicted | median error | p90 error | within 2x |\n|---|---|---|---|---|---|`);
  console.log(row('base', a.filter(f)));
  console.log(row('this tree', b.filter(f)));
}
const both = a.map((x, i) => [x, b[i]]).filter(([x, y]) => x.r.ms >= 10_000 && x.pred > 0 && y.pred > 0);
console.log(`\n### both predict (10 s+)\n| key | runs | predicted | median error | p90 error | within 2x |\n|---|---|---|---|---|---|`);
console.log(row('base', both.map(([x]) => x)));
console.log(row('this tree', both.map(([, y]) => y)));
// #316: the runs a stated estimate priced in either tree, each tree's price (its speed or pace).
const est = a.map((x, i) => [x, b[i]]).filter(([x, y]) => x.r.ms >= 10_000 && (x.byEstimate || y.byEstimate));
const asStated = (x) => ({ ...x, pred: x.stated });
console.log(`\n### stated runs priced by their estimate (10 s+; #316)\n| key | runs | predicted | median error | p90 error | within 2x |\n|---|---|---|---|---|---|`);
console.log(row('base', est.map(([x, y]) => asStated(x))));
console.log(row('this tree', est.map(([x, y]) => asStated(y))));
for (const m of [...new Set(est.map(([x]) => x.r.machine))].sort()) {
  const on = est.filter(([x]) => x.r.machine === m);
  console.log(row(`base, ${m}`, on.map(([x, y]) => asStated(x))));
  console.log(row(`this tree, ${m}`, on.map(([x, y]) => asStated(y))));
}
console.log('\n### more than 2x apart (10 s+)');
for (const [x, y] of both) {
  const q = x.pred / y.pred;
  if (q > 2 || q < 0.5) console.log(`${x.r.src} ${x.r.id ?? ''} ${x.r.machine}: ${Math.round(x.r.ms / 1000)} s; base ${Math.round(x.pred / 1000)} s (${x.shape.slice(0, 50)}); this tree ${Math.round(y.pred / 1000)} s (${y.shape.slice(0, 70)})`);
}
