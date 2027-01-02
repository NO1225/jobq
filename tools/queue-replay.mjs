// The planner's check: the recorded jobs arrive when they did, plan.mjs places them, and each takes its
// real time, carried to another machine or fewer cores by the paces the whole record teaches. What a
// rule does to the queue is the difference between another tree's plan.mjs (the base) and this one's.
//
//   node tools/queue-replay.mjs <copy of jobq.db> <base plan.mjs> <config.json> <from> <to> [runs]
//
// A planner change is judged by at least six runs a day (fewer are refused), never by one: each run moves
// every submit by up to a minute, the same moves for both sides, and that alone moves one run's total by a
// quarter. #395 looked 18 % better in one run and was 10 % worse in six. Replay a quiet day and a full one.
// Read the pairs, not the totals: a run of each side with the same moves, their difference, landings, jobs that
// need the gpu and other jobs apart (and the background jobs among them), with the range chance leaves (95 %). A range that holds 0 shows nothing (#428: twelve runs, and six
// still said 45 s a job where twelve said 15).
//
// Take the copy with VACUUM INTO. config.json: the server's. from, to: ISO times; twelve hours take about
// two minutes a run. ponytail: a job's real work beyond its recorded cpu is a guess by kind (RATIO), and a
// run elsewhere is as long as the paces say: read the two sides against each other, never as minutes.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [dbFile, baseFile, configFile, from, to, n = '6'] = process.argv.slice(2);
const A = Date.parse(from);
const B = Date.parse(to);
if (!(A < B) || !(Number(n) >= 6)) {
  console.error('usage: node tools/queue-replay.mjs <copy of jobq.db> <base plan.mjs> <config.json> <from> <to> [runs, 6 or more]');
  process.exit(2);
}
const db = new DatabaseSync(dbFile, { readOnly: true });
const { machines } = JSON.parse(readFileSync(configFile, 'utf8'));
const TICK = 30_000;
const MIN = 60_000;
const RATIO = { check: 0.7, unit: 0.6, spec: 0.4, measure: 0.3, build: 0.7, gate: 0.6, mobile: 0.6 }; // threads busy per core asked
const json = (s, d) => (s == null ? d : JSON.parse(s));
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const mean = (xs) => sum(xs) / xs.length;
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.floor(p * (xs.length - 1))];

const beat = db.prepare('SELECT max(last_beat) AS t FROM machines').get().t; // the copy's now
const ref = json(db.prepare("SELECT value FROM settings WHERE key = 'pace_ref'").get()?.value, null);
const seeds = Object.fromEntries(machines.map((m) => [m.name, m.speed ?? 1]));
const hist = db.prepare('SELECT *, cmd IS NOT NULL AS recorded FROM history WHERE exit IS NULL OR exit = 0 ORDER BY at, rowid').all().map((r) => ({ ...r, shared_by: json(r.shared_by, null) }));
const cpu = new Map(db.prepare('SELECT job, cpu_s FROM history WHERE cpu_s > 0').all().map((r) => [r.job, r.cpu_s / 60]));
const steps = db.prepare('SELECT s.job, s.attempt, j.cmd, j.kind, r.machine, s.key, s.ms, s.exit, s.n, s.start_ms AS start, r.ended - r.claimed AS run, j.cap, r.ended AS at, r.setup FROM steps s JOIN jobs j ON j.id = s.job JOIN runs r ON r.job = s.job AND r.attempt = s.attempt ORDER BY s.job, s.attempt, s.i').all();
const jobs = db.prepare("SELECT * FROM jobs WHERE submitted < ? AND (ended IS NULL OR ended > ?) AND hold = 0 AND state != 'no-commit'").all(B, A)
  .map((j) => ({ ...j, needs: json(j.needs, []), prefers: json(j.prefers, []), gpuPages: j.gpu_pages ?? 0, exclusive: !!j.exclusive }));
const seen = new Map(db.prepare('SELECT * FROM machines').all().map((m) => {
  const caps = json(m.caps, {});
  return [m.name, { needs: Object.entries(caps.checks ?? caps).filter(([, v]) => v?.ok).map(([k]) => k).concat('gh-push'), vitals: json(m.vitals, {}) }];
}));

function run(P, seed, T = sides.base) { // T: whose paces say how long a job really takes, the same for both sides
  const all = jobs.map((j) => ({ ...j }));
  const early = (j) => j.started && j.started < A;
  let r = seed * 7919;
  for (const j of all) {
    r = (r * 48271) % 2147483647;
    if (!early(j)) j.submitted += (r % 60) * 1000;
  }
  const paces = T.makeEstimator(hist, seeds, steps, ref).paces().machines;
  const paceOf = (m, j) => paces[m]?.tools?.[j.cmd ? T.toolOf(T.shapes(j.cmd).shape) : null]?.pace ?? paces[m]?.pace ?? 1;
  // A job's length on m with c cores; one that was stopped is taken for its estimate, if longer.
  const real = (j, m, c) => {
    if (!j.started) return null;
    const took = (j.ended ?? beat) - j.started;
    const ms = j.state === 'cancelled' || !j.ended ? Math.max(took, j.est_ms ?? 0) : took;
    if (j.kind === 'measure') return ms; // by the clock: as long anywhere
    const had = j.cap ?? j.reserved ?? c;
    return (ms * paceOf(m, j)) / paceOf(j.machine, j) * Math.sqrt(Math.max(1, had / c)) / Math.sqrt(Math.max(1, Math.min(c, j.cores || c) / had));
  };
  const busy = (j) => {
    const min = ((j.ended ?? beat) - j.started) / MIN;
    return cpu.has(j.id) && min > 0.2 ? cpu.get(j.id) / min : (j.peak ?? j.reserved ?? 3) * (RATIO[j.kind] ?? 0.5);
  };
  const byId = new Map(all.map((j) => [j.id, j]));
  const running = new Map(all.filter(early).map((j) => [j.id, { j, start: j.started, end: j.ended ?? beat, m: j.machine, cores: j.reserved, w: busy(j) }]));
  const done = new Map();
  const ci = all.filter((j) => j.kind === 'ci' && j.started && !running.has(j.id)).sort((a, b) => a.started - b.started);
  const arrivals = all.filter((j) => j.kind !== 'ci' && !running.has(j.id)).sort((a, b) => a.submitted - b.submitted);
  const gone = (j) => (j.state === 'cancelled' ? j.ended : Infinity);
  const waits = new Map();
  const lastStart = {};
  let queued = [];
  let est;
  for (let t = A, i = 0; t < B; t += TICK, i++) {
    while (arrivals.length && Math.max(A, arrivals[0].submitted) <= t) queued.push(arrivals.shift());
    for (const [id, x] of running) if (x.end <= t) running.delete(id), done.set(id, x);
    while (ci.length && ci[0].started <= t) {
      const j = ci.shift();
      running.set(j.id, { j, start: t, end: Math.max(j.ended ?? beat, t), m: j.machine, cores: 6, w: 3 });
    }
    for (const j of queued.filter((x) => gone(x) <= t)) waits.set(j.id, Math.max(0, j.ended - j.submitted) / MIN), done.set(j.id, {});
    queued = queued.filter((j) => !done.has(j.id));
    if (i % 10 === 0) est = P.makeEstimator(hist.filter((h) => h.at < t), seeds, steps.filter((s) => s.at < t), ref);
    if (!queued.length) continue;
    const ms = machines.map((m) => {
      const on = [...running.values()].filter((x) => x.m === m.name);
      const { needs: has, vitals } = seen.get(m.name);
      const needs = has.filter((n) => !(n === 'gpu' && m.drawsOn)); // as the server says it (#401)
      return { ...m, loadMax: m.loadMax ?? null, overbook: m.overbook ?? null, needs, why: {}, threads: vitals.threads, cpus: vitals.setCpus ?? null,
        busy: sum(on.map((x) => (t - x.start < 15_000 ? x.cores : x.w))),
        running: on.map((x) => ({ id: x.j.id, kind: x.j.kind, lane: x.j.lane, priority: x.j.priority, browser: x.j.needs.includes('browser'), gpu: x.gpu ?? 0, exclusive: x.j.exclusive,
          end: P.runningEnd(x.start, x.p90 ?? x.j.est_p90 ?? 10 * MIN, t), cpus: x.j.kind === 'ci' ? 0 : x.cores,
          cores: t - x.start < 5 * MIN || x.j.exclusive || x.j.kind === 'ci' ? x.cores : Math.min(x.cores, Math.ceil(1.5 * x.w) + 2) })) };
    });
    const ended = (id) => !running.has(id) && !queued.some((x) => x.id === id) && (done.has(id) || !(byId.get(id)?.submitted > t));
    const now = queued.map((j) => ({ ...j, afterDone: j.after != null && ended(j.after),
      sameOn: j.same == null ? null : (running.get(j.same) ?? done.get(j.same))?.m ?? (queued.some((x) => x.id === j.same) ? null : j.machine) }));
    for (const p of P.plan(now, ms, est, t, lastStart, []).placed) {
      if (p.start !== t) continue;
      const j = byId.get(p.id);
      running.set(j.id, { j, start: t, end: Math.min(t + (real(j, p.machine, p.cores) ?? p.ms), Math.max(gone(j), t)), m: p.machine, cores: p.cores, gpu: p.gpu, p90: p.p90, w: Math.min(p.cores, busy(j)) });
      lastStart[`${j.priority}\0${j.lane}`] = t;
      waits.set(j.id, Math.max(0, t - Math.max(j.submitted, done.get(j.after)?.end ?? 0) - TICK) / MIN);
    }
    queued = queued.filter((j) => !running.has(j.id));
  }
  for (const j of queued) waits.set(j.id, (B - j.submitted) / MIN);
  return waits;
}

const load = (f) => import(pathToFileURL(path.resolve(f)).href);
const sides = { base: await load(baseFile), this: await import(new URL('../plan.mjs', import.meta.url).href) };
const got = { base: [], this: [] };
for (let s = 1; s <= Number(n); s++) for (const k in sides) got[k].push(run(sides[k], s));
console.log('minutes waited | total, mean (lowest-highest run) | a job: median | p90 | longest');
for (const k in got) {
  const totals = got[k].map((w) => sum([...w.values()]));
  const each = got[k].flatMap((w) => [...w.values()]);
  console.log(`${k} | ${mean(totals).toFixed(0)} (${Math.min(...totals).toFixed(0)}-${Math.max(...totals).toFixed(0)}) | ${pct(each, 0.5).toFixed(1)} | ${pct(each, 0.9).toFixed(0)} | ${Math.max(...each).toFixed(0)}`);
}
const kinds = new Map(jobs.map((j) => [j.id, j.kind === 'gate' ? 'gate' : j.needs.includes('gpu') ? 'gpu' : j.priority === 'background' ? 'low' : '']));
for (const [name, is] of [['landings', (k) => k === 'gate'], ['jobs that need the gpu', (k) => k === 'gpu'], ['other jobs', (k) => !k || k === 'low'], ['of them background', (k) => k === 'low']]) {
  const total = (w) => sum([...w].filter(([id]) => is(kinds.get(id))).map(([, v]) => v));
  const pairs = got.this.map((w, i) => total(w) - total(got.base[i]));
  const count = [...got.base[0].keys()].filter((id) => is(kinds.get(id))).length;
  if (!count) continue;
  const d = mean(pairs);
  const by = 2.6 * Math.sqrt(sum(pairs.map((x) => (x - d) ** 2)) / (pairs.length - 1) / pairs.length); // t for six runs; a little wide for more
  const s = (x) => ((60 * x) / count).toFixed(0);
  console.log(`${name}, this less base in pairs: ${d.toFixed(0)} min (${(d - by).toFixed(0)} to ${(d + by).toFixed(0)}), ${s(d)} s for each of ${count} (${s(d - by)} to ${s(d + by)}); less in ${pairs.filter((x) => x < 0).length} of ${pairs.length}`);
}
const kind = new Map(jobs.map((j) => [j.id, `${j.kind} ${j.lane}`]));
const of = (k, id) => got[k].filter((w) => w.has(id)).map((w) => w.get(id));
const moved = [...kind.keys()].filter((id) => of('base', id).length && of('this', id).length).map((id) => ({ id, a: mean(of('base', id)), b: mean(of('this', id)) })).sort((x, y) => y.b - y.a - (x.b - x.a));
console.log(`jobs that wait over a minute longer: ${moved.filter((x) => x.b - x.a > 1).length}, shorter: ${moved.filter((x) => x.a - x.b > 1).length}`);
console.log(`worst: ${moved.slice(0, 5).map((x) => `#${x.id} ${kind.get(x.id)} ${x.a.toFixed(0)} to ${x.b.toFixed(0)}`).join('; ')}`);
