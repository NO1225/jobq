// #231: a submit must never wait on a fetch it does not need, nor on one that hangs; git never
// prompts; and what is slow says so in the server's log, with the time.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { world, sh, gateOrigin } from './world.mjs';
import { stallWatch } from '../server.mjs';
import { childEnv } from './profile.mjs';

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));

// A commit in origin under a ref that is no branch (as a script around submit may push an unpushed HEAD).
function offloadCommit(w, name) {
  fs.writeFileSync(path.join(w.work, `${name}.txt`), name);
  sh(w.work, 'add', '-A');
  sh(w.work, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', name);
  const sha = sh(w.work, 'rev-parse', 'HEAD');
  sh(w.work, 'push', '-q', w.origin, `HEAD:refs/offload/${name}`);
  return sha;
}
// Settles within ms, or says what it waited for.
const within = (p, ms, what) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`${what}: no answer in ${ms} ms`)), ms).unref())]);

test('a submit whose commit the mirror has is answered while another submit\'s fetch hangs (#231)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  assert.equal((await w.submit()).status, 201); // the mirror is cloned, with w.sha
  const gate = gateOrigin(w, 1);
  const other = w.submit({ sha: offloadCommit(w, 'other'), key: 'other' });
  await w.until(() => gate.started(1)); // its fetch hangs
  const known = await within(w.submit({ key: 'known' }), 10_000, 'the submit of a commit the mirror has');
  assert.equal(known.status, 201, known.text);
  gate.release();
  assert.equal((await other).status, 201);
});

test('a new commit is fetched by itself, after the answer; the heads come after it (#231, #240)', { timeout: 60_000 }, async (t) => {
  const lines = [];
  const w = await world(t, { log: (l) => lines.push(l), slowMs: 0 });
  assert.equal((await w.submit()).status, 201);
  const gate = gateOrigin(w, 2); // the first fetch goes through, the second waits
  const sha = offloadCommit(w, 'new');
  const r = await within(w.submit({ sha }), 10_000, 'a submit of a commit on no branch');
  assert.equal(r.status, 201, r.text);
  await w.until(async () => (await w.job(r.json.id)).fetching == null);
  assert.equal(sh(w.dir, '--git-dir', path.join(w.data, 'mirrors', 't__repo.git'), 'cat-file', '-t', sha), 'commit');
  // The heads still come, after it: they keep what the mirror fetched reachable there.
  sh(w.work, 'push', '-q', w.origin, 'HEAD:refs/heads/topic');
  await w.until(() => gate.started(2));
  gate.release();
  await w.until(() => lines.some((l) => /^mirror t\/repo: fetch of its heads took \d+\.\d s \(exit 0\)$/.test(l))); // its git has ended
  assert.equal(sh(w.dir, '--git-dir', path.join(w.data, 'mirrors', 't__repo.git'), 'for-each-ref', '--format=%(refname)', 'refs/heads/topic'), 'refs/heads/topic');
});

// The server's git never prompts: a credential it would ask for fails at once, saying why. Run in a
// child with a profile of its own and no system git config, so no real credential helper is reached.
test('the server\'s git never prompts: one that would ask for a login fails at once, with its reason (#231)', { timeout: 60_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'jobq-prompt-'));
  const srv = http.createServer((req, res) => res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => (srv.close(), fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })));
  const code = `import(${JSON.stringify(new URL('../server.mjs', import.meta.url).href)}).then(async ({ git }) => {
    const r = await git(['ls-remote', 'http://127.0.0.1:${srv.address().port}/x.git'], 20000);
    const e = await git(['-c', 'alias.e=!env', 'e']);
    console.log(JSON.stringify({ code: r.code, err: r.err, env: e.out }));
  })`;
  const p = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { env: { ...childEnv(dir), GIT_CONFIG_NOSYSTEM: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  const t0 = Date.now();
  await within(new Promise((r) => p.on('close', r)), 15_000, 'git asking for a login');
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.notEqual(r.code, 0, out);
  assert.match(r.err, /terminal prompts disabled/, out);
  assert.ok(Date.now() - t0 < 15_000);
  assert.match(r.env, /^GIT_TERMINAL_PROMPT=0$/m);
  assert.match(r.env, /^GCM_INTERACTIVE=never$/m);
  assert.match(r.env, /^GIT_ASKPASS=jobq-no-prompt$/m); // and no prompt window of its own (git's askpass)
});

// The measurement (#231): what took long says so in the log, with its time and how it ended.
test('a slow request and a slow mirror step are said, with their times; a stall names the requests under way (#231)', { timeout: 60_000 }, async (t) => {
  const lines = [];
  const w = await world(t, { log: (l) => lines.push(l), slowMs: 0, fetchMs: 500, fetchWaits: [50, 50] });
  assert.equal((await w.submit()).status, 201);
  assert.ok(lines.some((l) => /^mirror t\/repo: clone took \d+\.\d s \(exit 0\)$/.test(l)), lines.join('\n'));
  await w.until(() => lines.some((l) => /^slow request: POST \/api\/jobs → 201 in \d+\.\d s$/.test(l)));
  // A claim whose push to m1 is held is a request under way.
  await w.on('m1');
  const release = w.holdPush();
  const c = w.claim('m1');
  await w.until(() => w.q.inFlight().length > 0);
  assert.match(w.q.inFlight().join(', '), /^POST \/api\/claim \(\d+\.\d s\)$/);
  release();
  assert.equal((await c).status, 200);
  await w.until(() => lines.some((l) => /^slow request: POST \/api\/claim → 200 in \d+\.\d s$/.test(l)));
  // A fetch past its limit says so, with its time.
  gateOrigin(w, 1);
  assert.equal((await w.submit({ sha: offloadCommit(w, 'late') })).status, 201);
  await w.until(() => lines.some((l) => /^mirror t\/repo: fetch of [0-9a-f]{9} took \d+\.\d s \(timed out/.test(l)), 20_000);
});

test('a stall of the event loop is said once it ends: how long, and what was in flight (#231)', async () => {
  const lines = [];
  const stop = stallWatch({ over: 100, every: 20, log: (l) => lines.push(l), inFlight: () => ['POST /api/jobs (3.0 s)'] });
  try {
    await new Promise((r) => setTimeout(r, 60)); // a few quiet ticks first: no line for them
    assert.deepEqual(lines, []);
    for (const t0 = performance.now(); performance.now() - t0 < 400; ); // the stall
    for (let i = 0; !lines.length && i < 200; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(lines.length, 1, lines.join('\n'));
    const [, s] = lines[0].match(/^event loop stalled (\d+\.\d) s; in flight: POST \/api\/jobs \(3\.0 s\)$/) ?? [];
    assert.ok(Number(s) >= 0.3, lines[0]);
  } finally {
    stop();
  }
});

// ---- #240: a submit is queued at once; its commit is fetched after, and the job waits for it.
const state = (w, id) => w.job(id);
const nowFetched = async (w, id) => (await w.job(id)).fetching == null;

test('a submit whose fetch hangs is queued at once, waits unplaced with its reason, and runs once its commit comes (#240)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const first = (await w.submit()).json.id; // the clone
  await w.on('m1');
  assert.equal((await w.claim('m1')).json.id, first); // claimed, so the claims below are only for ours
  const gate = gateOrigin(w, 1);
  const r = await within(w.submit({ sha: offloadCommit(w, 'wait') }), 10_000, 'a submit whose fetch hangs');
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.fetching, true);
  await w.until(() => gate.started(1));
  const j = await state(w, r.json.id);
  assert.equal(j.state, 'queued');
  assert.match(j.place?.reason ?? '', /^waits for its commit from GitHub \(for \d+ s\)$/, JSON.stringify(j.place));
  assert.equal((await w.claim('m1')).status, 204, 'a job whose commit is not there is never claimed');
  const s = (await w.api('GET', '/api/state')).json;
  assert.match(s.queued.find((x) => x.id === r.json.id)?.held ?? '', /^waits for its commit from GitHub/);
  gate.release();
  await w.until(() => nowFetched(w, r.json.id));
  const c = await w.claim('m1');
  assert.equal(c.status, 200, c.text);
  assert.equal(c.json.id, r.json.id);
});

test('two submits of one commit make one fetch (#240)', { timeout: 60_000 }, async (t) => {
  const lines = [];
  const w = await world(t, { log: (l) => lines.push(l), slowMs: 0 });
  assert.equal((await w.submit()).status, 201);
  const gate = gateOrigin(w, 1);
  const sha = offloadCommit(w, 'twice');
  const a = await w.submit({ sha, key: 'a' });
  await w.until(() => gate.started(1));
  const b = await w.submit({ sha, key: 'b' });
  assert.equal(b.json.fetching, true);
  gate.release();
  await w.until(async () => (await nowFetched(w, a.json.id)) && (await nowFetched(w, b.json.id)));
  const fetches = lines.filter((l) => l.startsWith(`mirror t/repo: fetch of ${sha.slice(0, 9)} `));
  assert.equal(fetches.length, 1, `one fetch for both:\n${lines.join('\n')}`);
});

test('a commit origin does not have: the job ends no-commit with the push-first reason, exit 75 (#240)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  assert.equal((await w.submit()).status, 201);
  const r = await w.submit({ sha: '0123456789abcdef0123456789abcdef01234567' });
  assert.equal(r.status, 201, r.text);
  await w.until(async () => (await state(w, r.json.id)).state !== 'queued');
  const j = await state(w, r.json.id);
  assert.deepEqual([j.state, j.exit], ['no-commit', 75]);
  assert.match(j.reason, /^012345678 is not on origin: push first \(a WIP commit is fine\)$/);
});

test('a fetch that fails at once ends the job no-commit with git\'s reason (#240)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  assert.equal((await w.submit()).status, 201);
  const sha = offloadCommit(w, 'gone');
  sh(w.dir, '--git-dir', path.join(w.data, 'mirrors', 't__repo.git'), 'remote', 'set-url', 'origin', path.join(w.dir, 'no-such-origin.git'));
  const r = await w.submit({ sha });
  await w.until(async () => (await state(w, r.json.id)).state !== 'queued');
  const j = await state(w, r.json.id);
  assert.deepEqual([j.state, j.exit], ['no-commit', 75]);
  assert.match(j.reason, /^the mirror could not fetch [0-9a-f]{9} from origin: fatal: '.*no-such-origin\.git' does not appear to be a git repository$/);
});

test('a fetch past its limit on every try ends the job no-commit, saying its tries (#240)', { timeout: 60_000 }, async (t) => {
  const w = await world(t, { fetchMs: 300, fetchWaits: [50, 50] });
  assert.equal((await w.submit()).status, 201);
  const gate = gateOrigin(w, 1);
  const r = await w.submit({ sha: offloadCommit(w, 'slow') });
  await w.until(async () => (await state(w, r.json.id)).state !== 'queued', 20_000);
  const j = await state(w, r.json.id);
  assert.deepEqual([j.state, j.exit], ['no-commit', 75]);
  assert.match(j.reason, /^the mirror could not fetch [0-9a-f]{9} from origin in 3 tries of 0\.3 s: submit again$/);
  assert.equal(gate.count(), 3);
});

test('a restart while a commit is fetched fetches it again, and the job runs (#240)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const first = (await w.submit()).json.id; // the clone
  await w.on('m1');
  assert.equal((await w.claim('m1')).json.id, first);
  const gate = gateOrigin(w, 1);
  const r = await w.submit({ sha: offloadCommit(w, 'restart') });
  await w.until(() => gate.started(1));
  await w.stop();
  gate.stopped();
  await w.start();
  await w.until(() => gate.started(2)); // fetched again at start
  gate.release();
  await w.until(() => nowFetched(w, r.json.id));
  await w.beat('m1');
  const c = await w.claim('m1');
  assert.equal(c.status, 200, c.text);
  assert.equal(c.json.id, r.json.id);
});

test('a follower of a first whose commit never comes is cancelled; no-commit is refused as a first (#240)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  assert.equal((await w.submit()).status, 201);
  const gate = gateOrigin(w, 1);
  const first = await w.submit({ sha: '0123456789abcdef0123456789abcdef01234567', key: 'first' });
  await w.until(() => gate.started(1));
  const follower = await w.submit({ key: 'follower', after: first.json.id });
  assert.equal(follower.status, 201, follower.text);
  gate.release();
  await w.until(async () => (await state(w, follower.json.id)).state !== 'queued');
  assert.equal((await state(w, first.json.id)).state, 'no-commit');
  const f = await state(w, follower.json.id);
  assert.equal(f.state, 'cancelled');
  assert.match(f.reason, /^#\d+'s commit never came from GitHub \(012345678 is not on origin: push first/);
  const late = await w.submit({ key: 'late', after: first.json.id });
  assert.equal(late.status, 400, late.text);
  assert.match(late.json.error, /^after: #\d+'s commit never came from GitHub/);
});

// #265: a slow claim says how long its plan and its push took, by the server's clock. The push to m1
// is held (holdPush); once the job is preparing its plan has ended, and the hand clock moves 7 s.
test('a slow claim says how long its plan and its push took; a quick one says nothing (#265)', { timeout: 60_000 }, async (t) => {
  const lines = [];
  const w = await world(t, { log: (l) => lines.push(l) });
  await w.on('m1');
  const quick = (await w.submit({ key: 'quick' })).json.id;
  assert.equal((await w.claim('m1')).json.id, quick);
  assert.deepEqual(lines.filter((l) => /^claim /.test(l)), []);
  const release = w.holdPush();
  w.ends.push(async () => release());
  const slow = (await w.submit({ key: 'slow' })).json.id;
  const c = w.claim('m1');
  await w.until(async () => (await w.job(slow)).state === 'preparing');
  w.T += 7_000;
  release();
  assert.equal((await c).json.id, slow);
  assert.deepEqual(lines.filter((l) => /^claim /.test(l)), [`claim #${slow} on m1: plan 0.0 s, push 7.0 s (exit 0)`]);
});

// #266: a server's close stops the git it runs in the background (a commit's fetch, its heads) and
// waits for it, so nothing of it holds the mirror after: on Windows a world's folder was refused
// (EPERM) while such a git still ran. The job still waits for its commit, fetched by the next start.
test('a close stops the server\'s own fetch and waits for it: nothing holds the mirror after; the next start fetches again (#266)', { timeout: 60_000 }, async (t) => {
  const lines = [];
  const w = await world(t, { log: (l) => lines.push(l) });
  const first = (await w.submit()).json.id; // the clone
  await w.on('m1');
  assert.equal((await w.claim('m1')).json.id, first);
  const gate = gateOrigin(w, 1);
  const sha = offloadCommit(w, 'closed');
  const r = await w.submit({ sha });
  await w.until(() => gate.started(1));
  await w.stop();
  // The close waited for its fetch: the stopped git's line is in when it returns.
  assert.ok(lines.some((l) => l.startsWith(`mirror t/repo: fetch of ${sha.slice(0, 9)} took `)), lines.join('\n'));
  gate.stopped();
  const mirrors = path.join(w.data, 'mirrors');
  if (process.platform !== 'win32') assert.deepEqual(execFileSync('ps', ['-A', '-o', 'args='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(mirrors)), []);
  fs.renameSync(mirrors, `${mirrors}-moved`); // no retries: Windows refuses while a process has a file there open
  fs.renameSync(`${mirrors}-moved`, mirrors);
  await w.start();
  await w.until(() => gate.started(2));
  gate.release();
  await w.until(() => nowFetched(w, r.json.id));
  assert.equal((await w.job(r.json.id)).state, 'queued'); // not no-commit: the closed server wrote nothing
});
