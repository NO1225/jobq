// A test world: an origin with one commit (t/repo, under the origin base origins/), m1's repos folder
// its commits are pushed to (its bare made by the first push, #87), the server on 127.0.0.1 with a
// hand clock (w.T), and fake-worker helpers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from '../server.mjs';

const fwd = (p) => p.replace(/\\/g, '/');

export const SEC = 1000;
export const MIN = 60 * SEC;
// Each kind's old seed (cores, minutes): the test world's default estimate (#66).
const SIZED = { check: [3, 2], unit: [4, 5], spec: [6, 10], build: [8, 10], measure: [6, 20], gate: [12, 20], mobile: [8, 20] };
export const TOK = { agents: 'agents-token-0123456789', m1: 'm1-token-0123456789abc', m2: 'm2-token-0123456789abc', m3: 'm3-token-0123456789abc', ci1: 'ci1-token-0123456789ab', ci2: 'ci2-token-0123456789ab' };
export const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// #249: the runs a test's workers left (a red test, mid-run), stopped as a worker stops one, from what
// each home's state.json lists: on Windows by the home's winjob; elsewhere by its group, only while its
// leader still names this world (a pgid may be another's by now). A run started after the last save
// is not listed (a beat saves it).
function stopRuns(dir) {
  const win = process.platform === 'win32';
  const rows = win ? [] : execFileSync('ps', ['-A', '-o', 'pid=,args='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().match(/^(\d+) (.*)$/)).filter(Boolean);
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const home = path.join(dir, d.name);
    let runs;
    try { runs = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')).runs; } catch { continue; }
    const winjob = win && fs.readdirSync(home).find((n) => /^winjob-[0-9a-f]+\.exe$/.test(n));
    for (const r of runs ?? []) {
      if (winjob && r.runId) spawnSync(path.join(home, winjob), ['kill', r.runId], { timeout: 30_000 });
      else if (!win && r.pgid && rows.some(([, pid, args]) => Number(pid) === r.pgid && args.includes(dir))) {
        try { process.kill(-r.pgid, 'SIGKILL'); } catch {}
      }
    }
  }
}

// A fresh world: an origin with one commit, m1's repos folder, the server. m1Push: m1's push base
// (file://, so the default world pushes to a folder).
export async function world(t, { m1Push, log, fetchMs, fetchWaits, slowMs, m1Budget = 8, jobq, m1GpuPages, jobqTar, m3 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-'));
  const origins = path.join(dir, 'origins');
  const origin = path.join(origins, 't', 'repo.git');
  const work = path.join(dir, 'work');
  // m1's repos: a real worker's (its home home-w1), and the fake claims' (w.claim).
  const m1repos = path.join(dir, 'home-w1', 'repos');
  const m1repo = path.join(m1repos, 't', 'repo.git');
  sh(dir, 'init', '-q', '--bare', origin);
  sh(dir, 'init', '-q', work);
  fs.writeFileSync(path.join(work, 'a.txt'), 'a\n');
  sh(work, 'add', '.');
  sh(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one');
  sh(work, 'push', '-q', origin, 'HEAD:refs/heads/main');
  const sha = sh(work, 'rev-parse', 'HEAD');
  const data = path.join(dir, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'tokens.json'), JSON.stringify(TOK));
  const config = {
    origin: origins.replace(/\\/g, '/') + '/',
    tokens: [{ name: 'agents', role: 'submit' }, { name: 'm1', role: 'worker', machine: 'm1' }, { name: 'm2', role: 'worker', machine: 'm2' }, ...(m3 ? [{ name: 'm3', role: 'worker', machine: 'm3' }] : []), { name: 'ci1', role: 'ci', machine: 'm1' }, { name: 'ci2', role: 'ci', machine: 'm1' }],
    ci: { cmd: '/usr/local/bin/ci-job-hold' },
    machines: [
      { name: 'm1', os: 'linux', budget: m1Budget, browserMax: 1, push: m1Push ?? 'file://', loadMax: 8, speed: 1, ...(m1GpuPages && { gpuPages: m1GpuPages }) },
      { name: 'm2', os: 'linux', budget: 8, browserMax: 1, speed: 2 },
      ...(m3 ? [{ name: 'm3', os: 'linux', budget: 8, browserMax: 1 }] : []), // a third machine, where a test asks for it
    ],
  };
  for (const m of config.machines) m.never = [];
  // ends: what a test started in this world (a worker, its jobs), stopped newest first before its folder
  // goes (#20): node:test runs t.after hooks in the order they were added, so a worker's own would come
  // after the world's, and Windows will not remove a folder a live process still has open.
  // guards: checks of what a test's workers reported, run after the ends (the server still up); a
  // failed one fails the test, after the world is cleaned up.
  // jobq: the commit the server says it runs (#297); a restart may change it (w.jobq = …).
  const w = { dir, data, config, sha, work, origin, m1repos, m1repo, T: 1_800_000_000_000, ends: [], guards: [], jobq };
  w.start = async () => {
    w.q = createServer({ data, config, now: () => w.T, ...(log ? { log } : {}), ...(fetchMs ? { fetchMs } : {}), ...(fetchWaits ? { fetchWaits } : {}), ...(slowMs !== undefined ? { slowMs } : {}), ...(w.jobq ? { jobq: w.jobq } : {}), ...(jobqTar ? { jobqTar } : {}) });
    await new Promise((r) => w.q.server.listen(0, '127.0.0.1', r));
    w.base = `http://127.0.0.1:${w.q.server.address().port}`;
  };
  // Once per server: a test that stopped it and failed before a restart has its cleanup stop it again
  // (#266), and a second close of the same server never ends.
  w.stop = () => (w.q.closed ??= w.q.close());
  w.api = async (method, p, body, token) => {
    const r = await fetch(w.base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { 'x-jobq-token': TOK[token] } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: r.status, json, text, headers: r.headers };
  };
  // Every submit carries the submitter's estimate (#66); by default its kind's old seed, so a test's
  // sizes stay what they were.
  w.submit = (o = {}) => {
    const kind = o.kind ?? 'unit';
    return w.api('POST', '/api/jobs', { lane: 'bugs', kind, repo: 't/repo', sha, cmd: 'npx vp test', cores: SIZED[kind]?.[0] ?? 3, minutes: SIZED[kind]?.[1] ?? 10, ...o }, 'agents');
  };
  // A setup proof (#68): the one job that names its machine.
  w.probe = (m, o = {}) => {
    const kind = o.kind ?? 'check';
    return w.api('POST', `/api/machines/${m}/probe`, { lane: 'bugs', kind, repo: 't/repo', sha, cmd: 'npx vp test', cores: SIZED[kind]?.[0] ?? 3, minutes: SIZED[kind]?.[1] ?? 10, ...o }, 'agents');
  };
  // A beat as a worker sends it: m1 can push and has a browser (#97, #114), m2 has a browser.
  w.beat = (m, jobs = [], extra = {}) => w.api('POST', '/api/beat', { machine: m, jobs, busy: 0, github: { state: m === 'm1' ? 'ok' : 'login' }, caps: { browser: { ok: true, why: 'a stand-in' } }, ...extra }, m);
  w.claim = (m, request) => w.api('POST', '/api/claim', { machine: m, request, repos: m1repos.replace(/\\/g, '/') }, m);
  w.done = (m, id, attempt, o = {}) => w.api('POST', `/api/jobs/${id}/done`, { machine: m, attempt, exit: 0, ...o }, m);
  w.job = async (id) => (await w.api('GET', `/api/jobs/${id}`)).json;
  // m1's repo holds every push until release() (a pre-receive hook waiting for a file).
  w.holdPush = () => {
    w.m1bare();
    const go = path.join(dir, `go-${Math.random().toString(36).slice(2)}`).replace(/\\/g, '/');
    fs.writeFileSync(path.join(m1repo, 'hooks', 'pre-receive'), `#!/bin/sh\nwhile [ ! -e "${go}" ]; do sleep 0.1; done\n`, { mode: 0o755 });
    return () => fs.writeFileSync(go, '');
  };
  // Another repo no config names (#87): a copy of t/repo's origin under the origin base.
  w.addRepo = (repo) => { const o = path.join(origins, ...repo.split('/')) + '.git'; if (!fs.existsSync(o)) sh(dir, 'clone', '-q', '--bare', origin, o); };
  // m1's bare for t/repo, before any push made it (a test that puts a hook in it).
  w.m1bare = () => fs.existsSync(m1repo) || sh(dir, 'init', '-q', '--bare', m1repo);
  // A condition that never comes fails its test after `ms`, never hangs the file.
  w.until = async (fn, ms = 60_000) => {
    for (const t0 = Date.now(); !(await fn()); await new Promise((r) => setTimeout(r, 50)))
      if (Date.now() - t0 > ms) throw new Error(`until: not true after ${ms} ms: ${fn}`);
  };
  w.on = async (...ms) => { for (const m of ms) { await w.api('POST', `/api/machines/${m}/on`); await w.beat(m); } };
  await w.start();
  t.after(async () => {
    for (const end of w.ends.reverse()) await end().catch(() => {});
    stopRuns(dir);
    const failed = [];
    for (const g of w.guards) await g().catch((e) => failed.push(e));
    await w.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    if (failed.length) throw failed[0];
  });
  return w;
}


// The mirror's fetches from origin go through a stand-in upload-pack: it counts them, and from the
// fetch numbered `from` on it waits until release(). Made after the world's first submit (the clone).
export function gateOrigin(w, from) {
  const dir = path.join(w.dir, 'gate');
  fs.mkdirSync(dir);
  const script = path.join(dir, 'upload-pack.sh');
  fs.writeFileSync(script, [
    '#!/bin/sh',
    `d=${fwd(dir)}`,
    'n=$(cat "$d/count" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$d/count"',
    `if [ $n -ge ${from} ]; then : > "$d/started-$n"; while [ ! -e "$d/go" ]; do sleep 0.1; done; fi`,
    'git upload-pack "$@"; rc=$?; : > "$d/ended-$n"; exit $rc',
    '',
  ].join('\n'));
  sh(w.dir, '--git-dir', path.join(w.data, 'mirrors', 't__repo.git'), 'config', 'remote.origin.uploadpack', `sh ${fwd(script)}`);
  const release = () => fs.writeFileSync(path.join(dir, 'go'), '');
  // Released, then every fetch it let in has ended: Windows does not stop a killed git's upload-pack,
  // and one still running holds the world's folder. A fetch a server's close stopped (#266) ends with
  // its git, before its upload-pack can say so: stopped() counts it.
  const files = (re) => fs.readdirSync(dir).filter((f) => re.test(f)).length;
  let stopped = 0;
  w.ends.push(async () => (release(), await w.until(() => files(/^ended-/) >= Number(fs.readFileSync(path.join(dir, 'count'), 'utf8').trim() || 0) - stopped)));
  return { release, count: () => Number(fs.readFileSync(path.join(dir, 'count'), 'utf8').trim() || 0), started: (n) => fs.existsSync(path.join(dir, `started-${n}`)), stopped: () => (stopped += 1) };
}
