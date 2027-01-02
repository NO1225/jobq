// The Actions runner's hooks (ci/jobq-ci-start.sh, ci/jobq-ci-done.sh) against the server on
// 127.0.0.1, run as the runner runs them: `bash -e` (its diag log), here with pipefail too. And the
// hold's process, ci/jobq-ci-hold.sh (Linux: it reads /proc).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { world, TOK } from './world.mjs';
import { fakeRunnerWorker, realRunnerWorker } from './runner-worker.mjs';

const BASH = process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/bash.exe' : 'bash';
const LINUX = process.platform === 'linux';
const hook = (name) => fileURLToPath(new URL(`../ci/${name}`, import.meta.url)).replace(/\\/g, '/');
const KEEP_ENV = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG'];

// The hooks' world: no /etc/jobq/env (JOBQ_ENV names a missing file), a 1-s poll and retry.
function setup(w, url = w.base, more = {}) {
  const dir = path.join(w.dir, 'ci');
  fs.mkdirSync(dir, { recursive: true });
  const tokenFile = path.join(w.dir, 'ci-token');
  fs.writeFileSync(tokenFile, TOK.ci1 + '\n');
  const env = {
    ...Object.fromEntries(KEEP_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])),
    JOBQ_ENV: path.join(w.dir, 'no-env-file'), JOBQ_URL: url, JOBQ_CI_TOKEN_FILE: tokenFile, JOBQ_CI_DIR: dir, JOBQ_CI_POLL: '1', JOBQ_CI_RETRY: '1',
    RUNNER_NAME: 'tower', GITHUB_REPOSITORY: 'example/site', GITHUB_JOB: 'build', ...more,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const idFile = path.join(dir, 'hold-tower.id');
  const run = (name) => {
    const p = spawn(BASH, ['-e', '-o', 'pipefail', hook(name)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => p.kill(), 60_000);
    const done = new Promise((r) => p.on('close', (code) => (clearTimeout(timer), r({ code, out }))));
    done.out = () => out;
    return done;
  };
  return { run, idFile, env, dir };
}
// A queue that makes hold #5 (or answers post() for it) and answers its nth poll with answer(n): a
// state, the job's fields, or null to drop the connection.
async function fakeQueue(t, answer, seen = {}, { port = 0, post = () => [201, { id: 5 }] } = {}) {
  let n = 0;
  const srv = http.createServer((req, res) => {
    if (req.method === 'POST') {
      if (req.url.endsWith('/cancel')) return (seen.cancels = (seen.cancels ?? 0) + 1), res.end('{}');
      seen.posts = (seen.posts ?? 0) + 1;
      const [code, body] = post();
      return res.writeHead(code), res.end(JSON.stringify(body));
    }
    const a = answer((seen.polls = ++n));
    if (a == null) return req.socket.destroy();
    res.end(JSON.stringify({ id: 5, ...(typeof a === 'string' ? { state: a } : a) }));
  });
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  t.after(() => srv.close());
  return `http://127.0.0.1:${srv.address().port}`;
}
// A port nothing listens on (yet).
async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

test('start hook: a CI hold pinned to the tower; it waits until the hold runs; the done hook cancels it', async (t) => {
  const w = await world(t);
  const { run, idFile } = setup(w);
  const start = run('jobq-ci-start.sh');
  await w.until(() => fs.existsSync(idFile));
  const id = Number(fs.readFileSync(idFile, 'utf8'));
  const j = await w.job(id);
  assert.deepEqual([j.kind, j.priority, j.pin, j.cmd], ['ci', 'top', 'm1', '/usr/local/bin/ci-job-hold site build']);
  assert.equal(start.out().includes('Waiting'), true);
  await w.on('m1');
  assert.equal((await w.claim('m1')).json.id, id);
  const s = await start;
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /runs: the CI job goes on/);
  assert.doesNotMatch(s.out, new RegExp(TOK.ci1)); // the token is never printed
  const d = await run('jobq-ci-done.sh');
  assert.equal(d.code, 0, d.out);
  assert.equal((await w.job(id)).state, 'stopping'); // its worker ends it
  assert.equal(fs.existsSync(idFile), false);
});

test('hooks: JOBQ_URL from /etc/jobq/env (JOBQ_ENV); with none at all the CI job runs at once, without a hold', async (t) => {
  const w = await world(t);
  const envFile = path.join(w.dir, 'jobq-env');
  fs.writeFileSync(envFile, `JOBQ_URL=${w.base}\n`);
  const fromFile = setup(w, undefined, { JOBQ_ENV: envFile, JOBQ_URL: undefined });
  const start = fromFile.run('jobq-ci-start.sh');
  await w.until(() => fs.existsSync(fromFile.idFile));
  await w.on('m1');
  await w.claim('m1');
  assert.equal((await start).code, 0);
  const none = setup(w, undefined, { JOBQ_URL: undefined });
  fs.rmSync(none.idFile, { force: true });
  const s = await none.run('jobq-ci-start.sh');
  assert.deepEqual([s.code, fs.existsSync(none.idFile)], [0, false]);
  assert.match(s.out, /no JOBQ_URL \(set it in .*no-env-file\): the CI job runs without a hold/);
});

test('start hook: a hold left by a CI job that ran no end hook is superseded by the new one', async (t) => {
  const w = await world(t);
  const { run, idFile } = setup(w);
  const first = (await w.api('POST', '/api/ci/hold', { runner: 'tower', repo: 'site', job: 'old' }, 'ci1')).json.id;
  fs.writeFileSync(idFile, String(first));
  const start = run('jobq-ci-start.sh');
  await w.until(async () => fs.existsSync(idFile) && Number(fs.readFileSync(idFile, 'utf8')) !== first);
  assert.equal((await w.job(first)).state, 'cancelled');
  await w.on('m1');
  await w.claim('m1');
  assert.equal((await start).code, 0);
});

test('start hook: jobq not answering, it asks again (saying so once a minute), and waits as usual once jobq answers; the done hook is harmless meanwhile', async (t) => {
  const w = await world(t);
  const port = await freePort();
  const { run, idFile } = setup(w, `http://127.0.0.1:${port}`);
  const start = run('jobq-ci-start.sh');
  await w.until(() => /jobq at .* does not answer \(000\); asking again/.test(start.out()));
  const seen = {};
  await fakeQueue(t, (n) => (n < 2 ? 'queued' : 'running'), seen, { port });
  const s = await start;
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /hold #5 runs: the CI job goes on/);
  assert.equal(seen.posts, 1);
  // Asked 4 times in 3 s (503 three times): said once.
  const busy = {};
  const b = await setup(w, await fakeQueue(t, () => 'running', busy, { post: () => (busy.posts <= 3 ? [503, { error: 'restarting' }] : [201, { id: 5 }]) })).run('jobq-ci-start.sh');
  assert.equal(b.code, 0, b.out);
  assert.equal(busy.posts, 4);
  assert.equal(b.out.match(/does not answer \(503\); asking again/g).length, 1, b.out);
  const down = setup(w, `http://127.0.0.1:${await freePort()}`);
  fs.writeFileSync(idFile, '7');
  assert.equal((await down.run('jobq-ci-done.sh')).code, 0);
  assert.equal(fs.existsSync(idFile), false);
});

// Simulate being descheduled just after the hook sets its deadline. No real sleep.
for (const status of [201, 503]) {
  test(`start hook: the deadline ticks before the first hold request (${status})`, async (t) => {
    const w = await world(t);
    const clock = path.join(w.dir, 'clock');
    fs.writeFileSync(clock, "sleep() { echo slept; }\ntrap 'if [[ -v end ]]; then SECONDS=$end; trap - DEBUG; echo deadline; fi' DEBUG\n");
    const seen = {};
    const url = await fakeQueue(t, () => 'running', seen, { post: () => [seen.posts === 1 ? status : 400, { id: 5 }] });
    const { run, idFile } = setup(w, url, { JOBQ_ENV: clock, JOBQ_CI_MAX_WAIT: '1' });
    const s = await run('jobq-ci-start.sh');
    assert.equal(s.code, 0, s.out);
    assert.match(s.out, /^deadline$/m);
    assert.doesNotMatch(s.out, /slept/);
    assert.deepEqual(seen, status === 201 ? { posts: 1, cancels: 1 } : { posts: 1 });
    if (status === 201) {
      assert.equal(fs.readFileSync(idFile, 'utf8').trim(), '5');
      assert.match(s.out, /hold #5 came after the deadline: given back, the CI job runs without one/);
      assert.doesNotMatch(s.out, /Waiting for a place|no place in jobq/);
    } else assert.match(s.out, /does not answer \(503\)[\s\S]*no answer from jobq after 1 s/);
  });
}

// Freeze Bash's clock until sleep, then move it to the deadline.
for (const [remaining, retry, expected] of [[1, 15, 1], [20, 3, 3]]) {
  test(`start hook: retry sleep with ${remaining} s remaining and a ${retry} s retry (#143)`, async (t) => {
    const w = await world(t);
    const clock = path.join(w.dir, 'clock');
    fs.writeFileSync(clock, 'unset SECONDS; SECONDS=0\nsleep() { echo "sleep $1"; SECONDS=$end; }\n');
    const seen = {};
    const url = await fakeQueue(t, () => 'running', seen, { post: () => [503, {}] });
    const s = await setup(w, url, { JOBQ_ENV: clock, JOBQ_CI_MAX_WAIT: String(remaining), JOBQ_CI_RETRY: String(retry) }).run('jobq-ci-start.sh');
    assert.equal(s.code, 0, s.out);
    assert.deepEqual(s.out.match(/^sleep .*$/gm), [`sleep ${expected}`]);
    assert.deepEqual(seen, { posts: 1 });
  });
}

test('start hook: zero wait skips the first hold request', async (t) => {
  const w = await world(t);
  const seen = {};
  const url = await fakeQueue(t, () => 'running', seen);
  const s = await setup(w, url, { JOBQ_CI_MAX_WAIT: '0' }).run('jobq-ci-start.sh');
  assert.equal(s.code, 0, s.out);
  assert.deepEqual(seen, {});
});

test('start hook: jobq not answering until the deadline: the CI job runs without a hold; a connection that never answers counts as none (15 s)', async (t) => {
  const w = await world(t);
  const { run, idFile } = setup(w, `http://127.0.0.1:${await freePort()}`, { JOBQ_CI_MAX_WAIT: '2' });
  const s = await run('jobq-ci-start.sh');
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /no answer from jobq after 2 s: the CI job runs without a hold/);
  assert.equal(fs.existsSync(idFile), false);
  const socks = [];
  const hung = net.createServer((x) => socks.push(x));
  await new Promise((r) => hung.listen(0, '127.0.0.1', r));
  t.after(() => (socks.forEach((x) => x.destroy()), hung.close()));
  const h = setup(w, `http://127.0.0.1:${hung.address().port}`, { JOBQ_CI_MAX_WAIT: '1' });
  const t0 = Date.now();
  const g = await h.run('jobq-ci-start.sh');
  assert.equal(g.code, 0, g.out);
  assert.equal(socks.length, 1);
  assert.match(g.out, /does not answer \(000\)[\s\S]*no answer from jobq after 1 s/);
  assert.ok(Date.now() - t0 < 45_000, `took ${Date.now() - t0} ms`); // curl gives up after 15 s
});

test('start hook: a refusal lets the CI job run at once, without a hold (CI never blocks on jobq)', async (t) => {
  const w = await world(t);
  const bad = setup(w);
  fs.writeFileSync(bad.env.JOBQ_CI_TOKEN_FILE, 'not-a-token\n');
  const s = await bad.run('jobq-ci-start.sh');
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /jobq refused the hold \(401 "error":"[^"]+"\): the CI job runs without one/);
  assert.equal(fs.existsSync(bad.idFile), false);
  const seen = {};
  const r400 = setup(w, await fakeQueue(t, () => 'running', seen, { post: () => [400, { error: 'runner: not valid' }] }));
  const r = await r400.run('jobq-ci-start.sh');
  assert.match(r.out, /refused the hold \(400 "error":"runner: not valid"\)/);
  assert.deepEqual([r.code, seen.posts, seen.polls], [0, 1, undefined]);
});

test('start hook: a hold that ends before it runs (superseded, cancelled on the page) lets the CI job run', async (t) => {
  const w = await world(t);
  const { run, idFile } = setup(w);
  const start = run('jobq-ci-start.sh');
  await w.until(() => fs.existsSync(idFile));
  const id = Number(fs.readFileSync(idFile, 'utf8'));
  await w.api('POST', `/api/jobs/${id}/cancel`, {}, 'ci1');
  const s = await start;
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /cancelled/);
});

test('start hook: failed polls are asked again until jobq answers; the hold is kept', async (t) => {
  const w = await world(t);
  const seen = {};
  const flaky = setup(w, await fakeQueue(t, (n) => (n <= 4 ? null : 'running'), seen));
  const s = await flaky.run('jobq-ci-start.sh');
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /does not answer \(000\)[\s\S]*hold #5 runs: the CI job goes on/);
  assert.deepEqual([seen.polls, seen.cancels], [5, undefined]);
});

test('start hook: the machine\'s worker silent for 5 min: the hold given back, the CI job runs without one', async (t) => {
  const w = await world(t);
  const seen = {};
  const q = setup(w, await fakeQueue(t, (n) => ({ state: 'queued', machineSilentMs: n < 3 ? 299_999 : 300_000 }), seen));
  const s = await q.run('jobq-ci-start.sh');
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /jobq worker has been silent for 5 min \(is jobq-worker running\?\): hold #5 given back, the CI job runs without one/);
  assert.deepEqual([seen.polls, seen.cancels], [3, 1]);
  // The server tells a CI hold how long its worker is silent.
  const id = (await w.api('POST', '/api/ci/hold', { runner: 'x' }, 'ci1')).json.id;
  w.T += 90_000;
  assert.equal((await w.job(id)).machineSilentMs, 90_000);
});

test('start hook: the wait ends at its deadline (JOBQ_CI_MAX_WAIT seconds): the hold given back, the CI job goes on', async (t) => {
  const w = await world(t);
  // This case must reach the waiting loop even when starting curl takes a second.
  const clock = path.join(w.dir, 'clock');
  fs.writeFileSync(clock, 'unset SECONDS; SECONDS=0\nsleep() { echo polled; SECONDS=$end; }\n');
  const { run, idFile } = setup(w, w.base, { JOBQ_ENV: clock, JOBQ_CI_MAX_WAIT: '1' });
  const t0 = Date.now();
  const s = await run('jobq-ci-start.sh');
  assert.equal(s.code, 0, s.out);
  const id = Number(fs.readFileSync(idFile, 'utf8'));
  assert.match(s.out, /^polled$/m);
  assert.match(s.out, new RegExp(`no place in jobq after 1 s: hold #${id} given back, the CI job runs without one`));
  assert.equal((await w.job(id)).state, 'cancelled');
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
});

test('start hook: a hold whose id cannot be kept is given back at once, and the CI job runs', async (t) => {
  const w = await world(t);
  const { run, idFile } = setup(w, w.base, { JOBQ_CI_MAX_WAIT: '2' }); // without the give-back it ends soon
  fs.mkdirSync(idFile, { recursive: true }); // the id file's place is taken: the write fails
  const s = await run('jobq-ci-start.sh');
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /cannot keep the hold's id/);
  const hold = (await w.api('GET', '/api/state')).json.recent.find((j) => j.kind === 'ci');
  assert.equal(hold?.state, 'cancelled');
});

test('start hook: a typo in JOBQ_CI_MAX_WAIT or JOBQ_CI_POLL means their defaults, not a failed hook', async (t) => {
  const w = await world(t);
  const { run, idFile } = setup(w, w.base, { JOBQ_CI_MAX_WAIT: '3h', JOBQ_CI_POLL: 'x' });
  const start = run('jobq-ci-start.sh');
  await w.until(() => fs.existsSync(idFile));
  await w.on('m1');
  await w.claim('m1');
  const s = await start;
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /runs: the CI job goes on/);
  const seen = {};
  const slow = setup(w, await fakeQueue(t, () => 'queued', seen), { JOBQ_CI_MAX_WAIT: '6', JOBQ_CI_POLL: 'x' });
  assert.equal((await slow.run('jobq-ci-start.sh')).code, 0);
  assert.ok(seen.polls <= 2, `${seen.polls} polls in 6 s`); // 5 s apart (at 0 and 5 s), not a tight loop
});

test('start hook: JOBQ_CI_MAX_WAIT 08 (octal to bash) or 19 digits (it wraps below 0), JOBQ_CI_POLL under 1 s: their defaults', async (t) => {
  const w = await world(t);
  for (const max of ['08', '9'.repeat(19)]) {
    const { run, idFile } = setup(w, w.base, { JOBQ_CI_MAX_WAIT: max });
    const start = run('jobq-ci-start.sh');
    await w.until(() => fs.existsSync(idFile));
    await w.on('m1');
    const id = Number(fs.readFileSync(idFile, 'utf8'));
    assert.equal((await w.claim('m1')).json.id, id);
    const s = await start;
    assert.equal(s.code, 0, s.out);
    assert.match(s.out, /runs: the CI job goes on/, max);
    await w.api('POST', `/api/jobs/${id}/cancel`, {}, 'ci1');
    await w.done('m1', id, 1, { exit: 143 });
    fs.rmSync(idFile);
  }
  for (const poll of ['0', '0.001']) {
    const seen = {};
    const fast = setup(w, await fakeQueue(t, () => 'queued', seen), { JOBQ_CI_MAX_WAIT: '6', JOBQ_CI_POLL: poll });
    assert.equal((await fast.run('jobq-ci-start.sh')).code, 0);
    assert.ok(seen.polls <= 2, `${seen.polls} polls in 6 s at ${poll}`);
  }
});

// ---- the hold's process, against Runner.Worker stand-ins (runner-worker.mjs).
function holdScript(t, w, env) {
  const envFile = path.join(w.dir, `hold-env-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(''));
  const p = spawn('bash', [hook('jobq-ci-hold.sh'), 'site', 'build'], { env: { PATH: process.env.PATH, JOBQ_ENV: envFile }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  t.after(() => p.exitCode === null && p.kill());
  const done = new Promise((r) => p.on('close', (code) => r({ code, out })));
  done.p = p;
  done.out = () => out;
  return done;
}
// Two checks found its runner working (two sleeps between checks); a hold that ended already fails
// at once, with what it said.
const twoChecks = (w, h, seen = new Set()) => w.until(() => {
  assert.equal(h.p.exitCode ?? h.p.signalCode, null, `the hold ended: ${h.out()}`);
  sleepsOf(h.p.pid).forEach((s) => seen.add(s));
  return seen.size >= 2;
}, 20_000); // two 1-s checks
// The pids of the sleeps a process started: one per wait between its checks.
const sleepsOf = (pid) =>
  execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().split(/\s+/)).filter(([, ppid, a]) => Number(ppid) === pid && a === 'sleep').map(([p]) => p);

test('jobq-ci-hold.sh: held while its runner\'s Runner.Worker runs; it ends once that is gone, another runner\'s keeping nothing; none at the start: it ends at once', { skip: !LINUX && 'Linux: /proc', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const mine = path.join(w.dir, 'runner-a');
  const a = await fakeRunnerWorker(t, w, mine);
  await fakeRunnerWorker(t, w, path.join(w.dir, 'runner-b'));
  await fakeRunnerWorker(t, w, `${mine}-old`); // a folder whose name starts with this one's
  const h = holdScript(t, w, { JOBQ_CI_RUNNER_DIR: `${mine}/`, JOBQ_CI_HOLD_EVERY: 1 });
  await twoChecks(w, h);
  a.kill();
  const r = await h;
  assert.deepEqual([r.code, r.out], [0, `jobq-ci-hold: no Runner.Worker of ${mine} runs: the hold ends\n`]);
  const t0 = Date.now();
  const none = await holdScript(t, w, { JOBQ_CI_RUNNER_DIR: path.join(w.dir, 'runner-c'), JOBQ_CI_HOLD_EVERY: 30 });
  assert.equal(none.code, 0, none.out);
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`); // at once, not after its first 30-s wait
});

// A self-updated runner's bin is a link to bin.<version>, and its listener starts the worker by
// the resolved path; the worker's user cannot read the runner's home, so the name is all it has.
test('jobq-ci-hold.sh: a Runner.Worker started from its runner\'s bin.<version> holds too; one deeper, a relative one or another runner\'s does not', { skip: !LINUX && 'Linux: /proc', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const mine = path.join(w.dir, 'runner-a');
  const a = await fakeRunnerWorker(t, w, mine, 'bin.2.330.0');
  await fakeRunnerWorker(t, w, mine, 'bin.2.330.0/x');
  await fakeRunnerWorker(t, w, mine, 'x/bin.2.330.0');
  await fakeRunnerWorker(t, w, '', 'bin'); // relative: no runner's own
  await fakeRunnerWorker(t, w, path.join(w.dir, 'runner-b'), 'bin.2.330.0');
  const h = holdScript(t, w, { JOBQ_CI_RUNNER_DIR: mine, JOBQ_CI_HOLD_EVERY: 1 });
  await twoChecks(w, h);
  a.kill();
  const r = await h;
  assert.deepEqual([r.code, r.out], [0, `jobq-ci-hold: no Runner.Worker of ${mine} runs: the hold ends\n`]);
});

test('jobq-ci-hold.sh: a Runner.Worker started relatively, through the bin link, holds by its executable; another runner\'s does not', { skip: !LINUX && 'Linux: /proc', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const mine = path.join(w.dir, 'runner-a');
  const a = await realRunnerWorker(t, w, mine);
  await realRunnerWorker(t, w, path.join(w.dir, 'runner-b'));
  const h = holdScript(t, w, { JOBQ_CI_RUNNER_DIR: mine, JOBQ_CI_HOLD_EVERY: 1 });
  await twoChecks(w, h);
  a.kill();
  const r = await h;
  assert.deepEqual([r.code, r.out], [0, `jobq-ci-hold: no Runner.Worker of ${mine} runs: the hold ends\n`]);
});

// A process that ends between the scan's listing and its read is gone, not an error (#94): in a
// process table of its own, one pid whose cmdline is gone by the time it is read.
test('jobq-ci-hold.sh: a process that ends mid-scan is skipped without a word', { skip: !LINUX && 'Linux: /proc', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const proc = path.join(w.dir, 'proc');
  fs.mkdirSync(path.join(proc, '4242'), { recursive: true });
  fs.symlinkSync(path.join(proc, '4242', 'gone'), path.join(proc, '4242', 'cmdline'));
  const mine = path.join(w.dir, 'runner-a');
  const r = await holdScript(t, w, { JOBQ_CI_RUNNER_DIR: mine, JOBQ_PROC: proc });
  assert.deepEqual([r.code, r.out], [0, `jobq-ci-hold: no Runner.Worker of ${mine} runs: the hold ends\n`]);
});

// A process table that is not there (a wrong JOBQ_PROC) would end every hold at its first check, and
// CI would run unheld with no word: it fails, loudly (#107).
test('jobq-ci-hold.sh: no process table at JOBQ_PROC: it fails, loudly', { skip: !LINUX && 'Linux: /proc' }, async (t) => {
  const w = await world(t);
  const proc = path.join(w.dir, 'no-proc');
  const r = await holdScript(t, w, { JOBQ_CI_RUNNER_DIR: path.join(w.dir, 'runner-a'), JOBQ_PROC: proc });
  assert.deepEqual([r.code, r.out], [1, `jobq-ci-hold: no process table at ${proc}\n`]);
});

test('jobq-ci-hold.sh: no JOBQ_CI_RUNNER_DIR (no default): it fails, loudly', { skip: !LINUX && 'Linux: /proc' }, async (t) => {
  const w = await world(t);
  const r = await holdScript(t, w, {});
  assert.equal(r.code, 1);
  assert.match(r.out, /no JOBQ_CI_RUNNER_DIR \(set it in .*hold-env-/);
});

test('the hooks and the hold\'s process are bash with LF line ends (the tower runs them)', () => {
  for (const f of ['jobq-ci-start.sh', 'jobq-ci-done.sh', 'jobq-ci-hold.sh']) {
    const b = fs.readFileSync(hook(f), 'latin1');
    assert.ok(b.startsWith('#!/usr/bin/env bash\n'), f);
    if (f !== 'jobq-ci-hold.sh') assert.ok(b.startsWith('#!/usr/bin/env bash\nset +e +o pipefail'), f); // the runner starts the hooks with bash -e
    assert.equal(b.includes('\r'), false, f);
    assert.equal(spawnSync(BASH, ['-n', hook(f)]).status, 0, f);
  }
});
