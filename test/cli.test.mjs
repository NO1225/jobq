// The CLI as agents run it: a child process against the server on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { world, sh, gateOrigin, TOK, MIN } from './world.mjs';
import { commandOf, repoOf, describe } from '../jobq.mjs';

const CLI = fileURLToPath(new URL('../jobq.mjs', import.meta.url));

function cli(w, args, { url, tokenFile, env = {} } = {}) {
  if (tokenFile === undefined) {
    tokenFile = path.join(w.dir, 'agents-token');
    fs.writeFileSync(tokenFile, TOK.agents + '\n');
  }
  const p = spawn(process.execPath, ['--no-warnings', CLI, ...args], {
    cwd: w.work,
    env: { ...process.env, JOBQ_URL: url ?? w.base, JOBQ_TOKEN_FILE: tokenFile, JOBQ_POLL_MS: '50', JOBQ_LANE: '', JOBQ_SESSION: '', T3CODE_THREAD_ID: '', CLAUDE_CODE_SESSION_ID: '', JOBQ_SUBMIT_RETRY_MS: '0', ...env },
  });
  let out = '';
  let err = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (err += d));
  // A CLI that never ends fails its test (code null) instead of keeping the test file alive.
  const timer = setTimeout(() => p.kill(), 60_000);
  const done = new Promise((resolve) => p.on('close', (code) => (clearTimeout(timer), resolve({ code, out, err }))));
  done.out = () => out; // what it printed so far
  done.err = () => err;
  return done;
}
const submitArgs = (...more) => ['submit', '--lane', 'bugs', '--kind', 'unit', '--repo', 't/repo', '--cores', '4', '--minutes', '5', ...more];

test('commandOf: one argument as it is, several quoted', () => {
  assert.equal(commandOf(['npx vp test && echo ok']), 'npx vp test && echo ok');
  assert.equal(commandOf(['npx', 'playwright', 'test', '-g', 'promo code', "it's"]), `npx playwright test -g 'promo code' 'it'\\''s'`);
});

test('repoOf: GitHub remotes', () => {
  assert.equal(repoOf('https://github.com/example/app.git'), 'example/app');
  assert.equal(repoOf('git@github.com:example/jobq'), 'example/jobq');
  assert.equal(repoOf('E:/somewhere/origin.git'), null);
});

test('describe: the turn, the place and its reason', () => {
  const now = 1_800_000_000_000;
  const place = { machine: 'tower', start: now + 12 * MIN, shownEnd: now + 24 * MIN, ms: 12 * MIN, source: 'history, recorded', runs: 15 };
  const text = describe({ id: 412, ahead: 2, superseded: [400], place }, { kind: 'spec', lane: 'bugs' }, now);
  assert.match(text, /job 412 queued: spec for lane bugs, normal priority; your 3rd waiting job \(lanes take turns: 2 of yours go first\)/);
  assert.match(text, /replaces #400 \(same key\)/);
  assert.match(text, /in 12 min\) on the tower, done ~\d\d:\d\d \(12 min, from 15 runs like it\)/);
  assert.match(describe({ id: 1, ahead: 0, place: { reason: 'no room' } }, { kind: 'unit', lane: 'x' }), /your only waiting job[\s\S]*not planned yet: no room/);
  // A stated estimate at the machine's pace says so (#316).
  assert.match(describe({ id: 2, ahead: 0, place: { ...place, source: 'estimate × tower pace 0.65', runs: 0 } }, { kind: 'unit', lane: 'x' }, now), /\(12 min, your --minutes estimate × tower pace 0\.65\)/);
});

test('help says lanes take turns and to combine jobs', async (t) => {
  const w = await world(t);
  const r = await cli(w, ['help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /Lanes take turns/);
  assert.match(r.out, /combine them/);
});

test('submit: prints the place; the commit defaults to HEAD', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const r = await cli(w, submitArgs('--', 'npx', 'vp', 'test'));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /job 1 queued: unit for lane bugs/);
  assert.match(r.out, /on the m1/);
  const j = await w.job(1);
  assert.deepEqual([j.sha, j.cmd], [w.sha, 'npx vp test']);
});

// #321: --wip runs the working tree as it is: a throwaway commit (tracked changes, staged or not, and
// new files git does not ignore) on HEAD, pushed to a ref of its own on origin and submitted; the ref
// is deleted once the queue has the commit. The branch, the index and the files are left as they were.
test('submit --wip: the working tree as a throwaway commit on origin, its ref there until the queue has it; branch and index untouched (#321)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  sh(w.work, 'remote', 'add', 'origin', w.origin);
  const refs = () => sh(w.origin, 'for-each-ref', '--format=%(refname)', 'refs/jobq');
  // A clean tree runs HEAD itself.
  assert.equal((await cli(w, submitArgs('--wip', '--', 'x'))).code, 0);
  assert.equal((await w.job(1)).sha, w.sha);
  assert.equal(refs(), '');
  // Changes, staged or not, and new files git does not ignore.
  fs.writeFileSync(path.join(w.work, 'a.txt'), 'a, changed\n');
  fs.writeFileSync(path.join(w.work, 'b.txt'), 'b, staged\n');
  sh(w.work, 'add', 'b.txt');
  fs.writeFileSync(path.join(w.work, 'c.txt'), 'c, new\n');
  fs.writeFileSync(path.join(w.work, '.gitignore'), 'd.log\n');
  fs.writeFileSync(path.join(w.work, 'd.log'), 'ignored\n');
  const before = [sh(w.work, 'rev-parse', 'HEAD'), sh(w.work, 'status', '--porcelain'), sh(w.work, 'diff', '--cached', '--name-only')];
  // While the queue's mirror fetches the commit, its ref stays on origin, and the CLI waits.
  const gate = gateOrigin(w, 1);
  const child = cli(w, submitArgs('--wip', '--', 'x'));
  await w.until(() => gate.started(1), 20_000);
  assert.match(refs(), /^refs\/jobq\/wip\/[0-9a-f]{12}-[0-9a-f]{6}$/);
  assert.notEqual((await w.job(2)).fetching, null);
  gate.release();
  const r = await child;
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /job 2 queued/);
  const j = await w.job(2);
  assert.equal(j.fetching, null, 'the queue has the commit');
  assert.notEqual(j.sha, w.sha);
  assert.equal(sh(w.origin, 'rev-parse', `${j.sha}^`), w.sha, 'on HEAD');
  assert.deepEqual(sh(w.origin, 'ls-tree', '-r', '--name-only', j.sha).split('\n'), ['.gitignore', 'a.txt', 'b.txt', 'c.txt']);
  assert.equal(sh(w.origin, 'show', `${j.sha}:a.txt`), 'a, changed');
  assert.equal(refs(), '', 'its ref is gone from origin');
  assert.deepEqual([sh(w.work, 'rev-parse', 'HEAD'), sh(w.work, 'status', '--porcelain'), sh(w.work, 'diff', '--cached', '--name-only')], before);
  // It makes its own commit.
  const both = await cli(w, submitArgs('--wip', '--sha', w.sha, '--', 'x'));
  assert.equal(both.code, 2);
  assert.match(both.err, /--wip makes its own commit: not with --sha/);
});

// A new file goes to origin with --wip: it says which, and refuses those that look like secrets
// (an .env, a key, credentials) unless --wip-all, before anything is pushed.
test('submit --wip names the new files it sends, and refuses ones that look like secrets unless --wip-all (#321)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  sh(w.work, 'remote', 'add', 'origin', w.origin);
  const refs = () => sh(w.origin, 'for-each-ref', '--format=%(refname)', 'refs/jobq');
  fs.writeFileSync(path.join(w.work, 'c.txt'), 'c, new\n');
  // What git ignores is not sent, so not refused either.
  fs.writeFileSync(path.join(w.work, '.gitignore'), 'private/\n');
  fs.mkdirSync(path.join(w.work, 'private'));
  fs.writeFileSync(path.join(w.work, 'private', '.env'), 'secret\n');
  const ok = await cli(w, submitArgs('--wip', '--', 'x'));
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.err, /--wip: new files it sends to origin: \.gitignore, c\.txt\n/);
  assert.ok(!sh(w.origin, 'ls-tree', '-r', '--name-only', (await w.job(1)).sha).split('\n').includes('private/.env'));
  const secrets = ['.env', 'cfg/.env.local', 'tls/server.pem', 'tls/server.key', 'ssh/id_ed25519', 'aws/credentials.json'];
  for (const f of secrets) {
    fs.mkdirSync(path.dirname(path.join(w.work, f)), { recursive: true });
    fs.writeFileSync(path.join(w.work, f), 'secret\n');
  }
  const no = await cli(w, submitArgs('--wip', '--', 'x'));
  assert.equal(no.code, 2, no.err);
  assert.match(no.err, /--wip: these new files look like secrets, and would go to origin: (.+)\. Add them to \.gitignore, or send them with --wip-all/);
  assert.deepEqual(no.err.match(/would go to origin: (.+)\. Add/)[1].split(', ').sort(), [...secrets].sort());
  assert.equal(refs(), '', 'nothing pushed');
  assert.equal((await w.api('GET', '/api/jobs/2')).status, 404, 'nothing queued');
  // Tracked ones are the user's own commits: not new, not refused.
  sh(w.work, 'add', '.env');
  sh(w.work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'env');
  sh(w.work, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const tracked = await cli(w, submitArgs('--wip', '--', 'x'));
  assert.equal(tracked.code, 2);
  assert.deepEqual(tracked.err.match(/would go to origin: (.+)\. Add/)[1].split(', ').sort(), secrets.filter((f) => f !== '.env').sort());
  const all = await cli(w, submitArgs('--wip-all', '--', 'x'));
  assert.equal(all.code, 0, all.err);
  const j = await w.job(2);
  assert.ok(sh(w.origin, 'ls-tree', '-r', '--name-only', j.sha).split('\n').includes('ssh/id_ed25519'));
  assert.equal(refs(), '');
});

test('submit: wrong lines exit 2, refusals and a queue that does not answer exit 75', async (t) => {
  const w = await world(t);
  assert.equal((await cli(w, ['submit', '--kind', 'unit', '--', 'x'])).code, 2);
  assert.equal((await cli(w, submitArgs())).code, 2);
  const refused = await cli(w, submitArgs('--exclusive', '--', 'x'));
  assert.equal(refused.code, 75);
  assert.match(refused.err, /exclusive: give it --max/);
  // A commit origin lacks is queued (#240); waited on, it ends no-commit, and that exits 75 too.
  const never = await cli(w, submitArgs('--sha', 'f'.repeat(40), '--wait', '--', 'x'));
  assert.equal(never.code, 75, never.err);
  assert.match(never.err, /no-commit, exit 75 \(f{9} is not on origin: push first/);
  // A command over the cap is refused here, before any call: the queue below does not answer (#57).
  const long = await cli(w, submitArgs('--', 'echo', 'x'.repeat(8000)), { url: 'http://127.0.0.1:9' });
  assert.equal(long.code, 2);
  assert.match(long.err, /cmd: 8005 characters, the cap is 8000: put a long script in a file in the commit and run it by path/);
  const down = await cli(w, submitArgs('--', 'x'), { url: 'http://127.0.0.1:9' });
  assert.equal(down.code, 75);
  assert.match(down.err, /does not answer/);
});

// #362: a deploy restarts the queue's server for seconds, often just as a gate ends and the next is
// submitted. A submit tries again for its window, saying so once: always when the connection was
// refused (it never got there); after a reset only with a key (a copy that got there is replaced).
test('submit: a queue that comes up late queues the job; past its window, or reset without a key, it exits 75 (#362)', async (t) => {
  const w = await world(t);
  // A port nothing listens on (not 9: fetch refuses blocked ports before any connection).
  const closedPort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const port = await closedPort();
  const late = cli(w, submitArgs('--', 'x'), { url: `http://127.0.0.1:${port}`, env: { JOBQ_SUBMIT_RETRY_MS: '30000' } });
  let ended = false;
  late.then(() => (ended = true));
  await w.until(() => ended || /trying the submit again/.test(late.err()));
  // Up now: a proxy on that port to the queue.
  const up = net.createServer((c) => {
    const q = net.connect(new URL(w.base).port, '127.0.0.1');
    for (const x of [c, q]) x.on('error', () => x.destroy());
    c.pipe(q).pipe(c);
  }).listen(port, '127.0.0.1');
  t.after(() => up.close());
  const r = await late;
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^job \d+ queued/m);
  assert.equal(r.err.match(/did not answer \(ECONNREFUSED\); trying the submit again for up to 30 s/g)?.length, 1, r.err);
  // Never up in its window: 75, and how long it tried.
  const gone = await cli(w, submitArgs('--', 'x'), { url: `http://127.0.0.1:${await closedPort()}`, env: { JOBQ_SUBMIT_RETRY_MS: '600' } });
  assert.equal(gone.code, 75);
  assert.match(gone.err, /does not answer \(ECONNREFUSED\).*tried for 0\.6 s/s);
  // A reset: without a key, at once; with one, again until its window ends.
  const reset = http.createServer((req) => req.socket.destroy()).listen(0, '127.0.0.1');
  await new Promise((r) => reset.on('listening', r));
  t.after(() => reset.close());
  const url = `http://127.0.0.1:${reset.address().port}`;
  const bare = await cli(w, submitArgs('--', 'x'), { url, env: { JOBQ_SUBMIT_RETRY_MS: '30000' } });
  assert.equal(bare.code, 75);
  assert.doesNotMatch(bare.err, /trying the submit again/);
  const keyed = await cli(w, submitArgs('--key', 'bugs:k', '--', 'x'), { url, env: { JOBQ_SUBMIT_RETRY_MS: '600' } });
  assert.equal(keyed.code, 75);
  assert.match(keyed.err, /trying the submit again for up to 0\.6 s[\s\S]*tried for 0\.6 s/);
});

test('submit --wait: follows the log and exits with the job\'s code (a gate\'s 3 passes through)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const child = cli(w, submitArgs('--wait', '--', 'tools/gate/land.sh 1'));
  let c;
  while (!(c = (await w.claim('m1')).json)) await new Promise((r) => setTimeout(r, 50));
  await w.beat('m1', [{ id: c.id, attempt: 1, log: { offset: 0, b64: Buffer.from('step one\n').toString('base64') } }]);
  w.T += MIN;
  await w.done('m1', c.id, 1, { exit: 3 });
  const r = await child;
  assert.equal(r.code, 3);
  assert.match(r.out, /step one/);
  assert.match(r.err, /job 1 failed on the m1, 1 min, exit 3/);
});

test('wait: a cancelled job exits 143; the log follows a new attempt', async (t) => {
  const w = await world(t);
  await w.on('m1');
  await cli(w, submitArgs('--', 'npx vp test'));
  const c1 = (await w.claim('m1')).json;
  await w.beat('m1', [{ id: 1, attempt: 1, log: { offset: 0, b64: Buffer.from('first try\n').toString('base64') } }]);
  const child = cli(w, ['wait', '1']);
  const ended = child.then((r) => assert.fail(`jobq wait ended early: ${JSON.stringify(r)}`));
  await Promise.race([w.until(() => /first try/.test(child.out())), ended]);
  await w.done('m1', 1, c1.attempt, { lost: true }); // requeued
  const c2 = (await w.claim('m1')).json;
  await w.beat('m1', [{ id: 1, attempt: c2.attempt, log: { offset: 0, b64: Buffer.from('second try\n').toString('base64') } }]);
  await Promise.race([w.until(() => /second try/.test(child.out())), ended]);
  await w.api('POST', '/api/jobs/1/cancel', undefined, 'agents');
  await w.done('m1', 1, c2.attempt, { exit: 143 });
  const r = await child;
  assert.equal(r.code, 143);
  assert.match(r.out, /first try[\s\S]*second try/);
  assert.match(r.err, /runs again \(attempt 2/);
});

test('cancel, log, status, machine on and off', async (t) => {
  const w = await world(t);
  await cli(w, submitArgs('--', 'npx vp test'));
  assert.match((await cli(w, ['cancel', '1'])).out, /job 1: cancelled/);
  assert.match((await cli(w, ['files', 'keep', '1'])).err, /job 1 has no kept files/);
  w.q.db.exec('UPDATE jobs SET files = 1 WHERE id = 1');
  assert.match((await cli(w, ['files', 'keep', '1'])).out, /job 1: its kept files stay/);
  assert.equal(w.q.db.prepare('SELECT files FROM jobs WHERE id = 1').get().files, 2);
  assert.match((await cli(w, ['files', 'let-go', '1'])).out, /job 1: its kept files go when their time is over/);
  assert.match((await cli(w, ['files', '1'])).err, /jobq files keep\|let-go <id>/);
  assert.match((await cli(w, ['machine', 'on', 'm2'])).out, /m2: on/);
  const m2off = (await cli(w, ['machine', 'off', 'm2', '--now'])).out;
  assert.match(m2off, /goes back in the queue/);
  assert.doesNotMatch(m2off, /classic/);
  assert.equal((await cli(w, ['machine', 'off', 'm1'])).out, 'm1: off (what runs there finishes)\n'); // #32: nothing of a classic lane
  await w.on('m1');
  await cli(w, submitArgs('--', 'echo hi'));
  const c = (await w.claim('m1')).json;
  await w.beat('m1', [{ id: c.id, attempt: 1, log: { offset: 0, b64: Buffer.from('hi\n').toString('base64') } }]);
  assert.equal((await cli(w, ['log', String(c.id)])).out, 'hi\n');
  const s = await cli(w, ['status']);
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, /m1\s+on\s+online/);
  assert.match(s.out, new RegExp(`#${c.id} running`));
  assert.match(s.out, /#1 cancelled/);
});

// #431: a worker's loop over loosely matched job numbers stopped another lane's landing.
const send = async (w, lane, kind, env) => {
  const r = await cli(w, ['submit', '--lane', lane, '--kind', kind, '--repo', 't/repo', '--cores', '1', '--minutes', '5', '--', `echo ${lane}`], { env });
  assert.equal(r.code, 0, r.err);
  return r.out.match(/job (\d+) queued/)[1];
};
const stateOf = async (w, id) => (await w.job(id)).state;

test("cancel: another lane's job is refused, with whose it is and the flag; the flag stops it", async (t) => {
  const w = await world(t);
  const env = { JOBQ_LANE: 'mobile-app' };
  const theirs = await send(w, 'bugs', 'unit');
  const no = await cli(w, ['cancel', theirs], { env });
  assert.notEqual(no.code, 0);
  assert.match(no.err, new RegExp(`not cancelled: #${theirs} is lane bugs's job \\(unit\\), and you are lane mobile-app\\. On purpose: jobq cancel ${theirs} --lane bugs`));
  assert.notEqual((await cli(w, ['cancel', theirs, '--lane', 'net'], { env })).code, 0); // not its lane either
  assert.equal(await stateOf(w, theirs), 'queued');
  assert.equal((await cli(w, ['cancel', theirs, '--lane', 'bugs'], { env })).code, 0);
  assert.equal(await stateOf(w, theirs), 'cancelled');
  const own = await send(w, 'mobile-app', 'unit');
  assert.equal((await cli(w, ['cancel', own], { env })).code, 0);
  assert.equal(await stateOf(w, own), 'cancelled');
});

test('cancel: a landing is refused to every lane but its own, with the flag too', async (t) => {
  const w = await world(t);
  const land = await send(w, 'release', 'gate');
  for (const more of [[], ['--lane', 'release']]) {
    const no = await cli(w, ['cancel', land, ...more], { env: { JOBQ_LANE: 'mobile-app' } });
    assert.notEqual(no.code, 0);
    assert.match(no.err, new RegExp(`#${land} is lane release's landing, and you are lane mobile-app\\. Only lane release stops its landing: ask it`));
  }
  assert.equal(await stateOf(w, land), 'queued');
  assert.equal((await cli(w, ['cancel', land], { env: { JOBQ_LANE: 'release' } })).code, 0);
  assert.equal(await stateOf(w, land), 'cancelled');
});

test('cancel: with no lane set, a session is the lanes it sent jobs for', async (t) => {
  const w = await world(t);
  const [worker, boss] = [{ T3CODE_THREAD_ID: 'worker' }, { CLAUDE_CODE_SESSION_ID: 'boss' }];
  const own = await send(w, 'mobile-app', 'spec', worker);
  const theirs = await send(w, 'bugs', 'unit');
  const land = await send(w, 'release', 'gate', boss);
  // The cancel of 26 December: no JOBQ_LANE.
  for (const id of [theirs, land]) {
    const no = await cli(w, ['cancel', id], { env: worker });
    assert.notEqual(no.code, 0);
    assert.match(no.err, /and you are lane mobile-app/);
    assert.equal(await stateOf(w, id), 'queued');
  }
  assert.equal((await cli(w, ['cancel', own], { env: worker })).code, 0);
  // Who sends the landings is asked nothing.
  assert.equal((await cli(w, ['cancel', theirs], { env: boss })).code, 0);
  assert.equal((await cli(w, ['cancel', land], { env: boss })).code, 0);
  // The open state says nothing of a session.
  assert.equal(JSON.stringify((await w.api('GET', '/api/state')).json).includes('session'), false);
});

test('cancel: nobody known (a person at a shell, a session that sent nothing) is asked nothing', async (t) => {
  const w = await world(t);
  for (const env of [{}, { T3CODE_THREAD_ID: 'new' }]) {
    const land = await send(w, 'release', 'gate');
    assert.equal((await cli(w, ['cancel', land], { env })).code, 0);
    assert.equal(await stateOf(w, land), 'cancelled');
  }
});

// A stand-in server: handler(req, res, n) where n counts the calls to that path kind so far.
async function fake(t, handler) {
  const n = {};
  const srv = http.createServer((req, res) => {
    const kind = req.url.replace(/\?.*/, '').replace(/\d+/g, 'N');
    n[kind] = (n[kind] ?? 0) + 1;
    handler(req, res, n[kind], kind);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }));
  return `http://127.0.0.1:${srv.address().port}`;
}
const fakeCli = (base, args, { cwd = process.cwd(), tokenFile = '' } = {}) => cli({ dir: cwd, work: cwd, base }, args, { url: base, tokenFile });

// #14: under load a new attempt can start between wait's first log page and its next call. The text
// it printed is from the attempt of that page: it must follow that one, not read the new attempt's
// log at the old one's offset (it printed "first try\n\n" and never "second try").
test('wait: a new attempt that starts right after the first page is followed from its start', async (t) => {
  const logs = { 1: 'first try\n', 2: 'second try\n' };
  let current = 1;
  let jobCalls = 0;
  const base = await fake(t, (req, res, n, kind) => {
    const q = new URL(req.url, 'http://x').searchParams;
    if (kind === '/api/jobs/N/log') {
      const a = q.has('attempt') ? Number(q.get('attempt')) : current;
      const from = Number(q.get('from'));
      const body = logs[a].slice(from);
      if (n === 1) current = 2; // attempt 2 starts right after the first page
      return res.writeHead(200, { 'x-jobq-size': String(from + body.length), 'x-jobq-state': jobCalls >= 1 ? 'cancelled' : 'running', 'x-jobq-attempt': String(a) }).end(body);
    }
    if (kind === '/api/jobs/N') {
      jobCalls += 1;
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 1, attempt: current, state: jobCalls >= 2 ? 'cancelled' : 'running', machine: 'm1', reason: 'its worker lost it' }));
    }
    res.writeHead(404).end();
  });
  const r = await fakeCli(base, ['wait', '1']);
  assert.equal(r.code, 143, r.err);
  assert.equal(r.out, 'first try\nsecond try\n');
  assert.match(r.err, /runs again \(attempt 2, after: its worker lost it\)/);
});

test('wait retries every call through a dropped connection; an error reply is not log text', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-wait-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'kept.txt'), 'kept\n');
  execFileSync('tar', ['-czf', 'files.tar.gz', 'kept.txt'], { cwd: dir });
  const tgz = fs.readFileSync(path.join(dir, 'files.tar.gz'));
  const base = await fake(t, (req, res, n, kind) => {
    if (kind === '/api/jobs/N/log') {
      if (n === 1) return res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"boom"}');
      const from = Number(new URL(req.url, 'http://x').searchParams.get('from'));
      const body = from === 0 ? 'real\n' : '';
      return res.writeHead(200, { 'x-jobq-size': String(from + body.length), 'x-jobq-state': n >= 3 ? 'done' : 'running', 'x-jobq-attempt': '1' }).end(body);
    }
    if (n === 1) return req.socket.destroy(); // the server is away for this one call
    if (kind === '/api/jobs/N') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 1, attempt: 1, state: 'done', exit: 0, files: true, machine: 'm1' }));
    if (kind === '/api/jobs/N/files') return res.writeHead(200).end(tgz);
    res.writeHead(404).end();
  });
  const out = path.join(dir, 'out');
  const r = await fakeCli(base, ['wait', '1', '--out', out]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, 'real\n');
  assert.equal(fs.readFileSync(path.join(out, 'kept.txt'), 'utf8'), 'kept\n');
  assert.deepEqual(fs.readdirSync(out), ['kept.txt']); // the packed copy is gone
});

test('kept files that do not unpack stay packed: a pack cut short, though some of it came out', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-wait-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'first\n');
  fs.writeFileSync(path.join(dir, 'b.bin'), randomBytes(200_000));
  execFileSync('tar', ['-czf', 'files.tar.gz', 'a.txt', 'b.bin'], { cwd: dir });
  const tgz = fs.readFileSync(path.join(dir, 'files.tar.gz')).subarray(0, 100_000);
  const base = await fake(t, (req, res, n, kind) => {
    if (kind === '/api/jobs/N/files') return res.writeHead(200).end(tgz);
    if (kind === '/api/jobs/N/log') return res.writeHead(200, { 'x-jobq-size': '0', 'x-jobq-state': 'done', 'x-jobq-attempt': '1' }).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 1, attempt: 1, state: 'done', exit: 0, files: true, machine: 'm1' }));
  });
  const out = path.join(dir, 'out');
  const r = await fakeCli(base, ['wait', '1', '--out', out]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /could not unpack them/);
  assert.ok(fs.readFileSync(path.join(out, 'job-1.tar.gz')).equals(tgz));
});

test('an unknown option exits 2', async (t) => {
  const w = await world(t);
  const r = await cli(w, submitArgs('--prio', 'high', '--', 'x'));
  assert.equal(r.code, 2);
  assert.match(r.err, /--prio/);
  assert.equal((await w.api('GET', '/api/jobs/1')).status, 404); // not queued
  assert.equal((await cli(w, ['wait', '1', '--outt', 'x'])).code, 2);
  await cli(w, submitArgs('--', 'x'));
  assert.equal((await cli(w, ['cancel', '1', '--bogus'])).code, 2);
  assert.equal((await w.job(1)).state, 'queued'); // not cancelled
  assert.equal((await cli(w, ['status', '--bogus'])).code, 2);
});

test('jobq log pages to the end of a log over 4 MB', async (t) => {
  const big = 6 << 20;
  const base = await fake(t, (req, res) => {
    const from = Number(new URL(req.url, 'http://x').searchParams.get('from')) || 0;
    const n = Math.min(big - from, 4 << 20);
    res.writeHead(200, { 'x-jobq-size': String(from + n), 'x-jobq-state': 'done', 'x-jobq-attempt': '1' }).end(Buffer.alloc(n, 'a'));
  });
  const r = await fakeCli(base, ['log', '1']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.length, big);
});

test('off --now names what finishes there: gates, CI holds, mobile builds, pinned jobs', async (t) => {
  const w = await world(t);
  assert.match((await cli(w, ['machine', 'off', 'm2', '--now'])).out, /gates, CI holds, mobile builds and pinned jobs finish/);
});

test('submit --wait passes a gate\'s exit codes 3, 4 and 5 through', async (t) => {
  const w = await world(t);
  await w.on('m1');
  for (const code of [3, 4, 5]) {
    const child = cli(w, submitArgs('--wait', '--', `exit ${code}`));
    let c;
    while (!(c = (await w.claim('m1')).json)) await new Promise((r) => setTimeout(r, 50));
    await w.done('m1', c.id, c.attempt, { exit: code });
    assert.equal((await child).code, code);
  }
});

test('help: no cap, push first, and which exit codes are the job\'s', async (t) => {
  const w = await world(t);
  const r = await cli(w, ['help']);
  assert.match(r.out, /there is no cap/);
  assert.match(r.out, /Push first/);
  // #87 PR C: one way in, from any folder of any repo; no lane, nothing runs in the caller's folder.
  assert.match(r.out, /From any folder of any repo: push, then jobq submit\. The repo is this folder's origin, the commit its HEAD\.\n.*nothing runs in this folder, and there is no lane command/);
  assert.match(r.out, /once the job is queued, --wait exits only with the job's own code/i);
});

test('the token travels only in the header; it is never printed', async (t) => {
  const seen = [];
  const base = await fake(t, (req, res) => {
    seen.push({ url: req.url, tok: req.headers['x-jobq-token'] ?? null });
    res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'token missing or wrong' }));
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-tok-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'tok');
  fs.writeFileSync(tokenFile, 'secret-token-value-xyz');
  const rs = [
    await fakeCli(base, ['submit', '--lane', 'b', '--kind', 'unit', '--repo', 'a/b', '--sha', 'f'.repeat(40), '--cores', '2', '--minutes', '5', '--', 'x'], { cwd: dir, tokenFile }),
    await fakeCli(base, ['cancel', '1'], { cwd: dir, tokenFile }),
  ];
  for (const r of rs) {
    assert.notEqual(r.code, 0);
    assert.ok(!(r.out + r.err).includes('secret-token-value-xyz'));
  }
  assert.deepEqual(seen.map((s) => [s.url.includes('secret'), s.tok]), [[false, 'secret-token-value-xyz'], [false, 'secret-token-value-xyz']]);
});

test('a queue that is down: status exits 75; wait keeps waiting and then follows the job', async (t) => {
  assert.equal((await fakeCli('http://127.0.0.1:9', ['status'])).code, 75);
  const base = await fake(t, (req, res, n, kind) => {
    if (kind === '/api/jobs/N/log' && n <= 2) return req.socket.destroy();
    if (kind === '/api/jobs/N/log') return res.writeHead(200, { 'x-jobq-size': '0', 'x-jobq-state': 'done', 'x-jobq-attempt': '1' }).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 1, attempt: 1, state: 'done', exit: 7 }));
  });
  const r = await fakeCli(base, ['wait', '1']);
  assert.equal(r.code, 7, r.err);
  // #359: said once, not on every try, and as a wait: the job runs on whatever the server does.
  assert.equal(r.err.match(/did not answer \(\w+\); still waiting for job 1, which runs on regardless: asking again every 0\.25 s/g)?.length, 1, r.err);
  assert.doesNotMatch(r.err, /is its server running/);
});

test('submit: --keep, --needs and --out', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const out = path.join(w.dir, 'out');
  const child = cli(w, submitArgs('--needs', 'browser,gh-push', '--keep', 'a/**', '--keep=b.txt', '--wait', '--out', out, '--', 'x'));
  let c;
  while (!(c = (await w.claim('m1')).json)) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([c.needs, c.keep], [['browser', 'gh-push'], ['a/**', 'b.txt']]);
  const src = path.join(w.dir, 'src');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'b.txt'), 'b\n');
  execFileSync('tar', ['-czf', '../f.tgz', 'b.txt'], { cwd: src });
  const up = await fetch(`${w.base}/api/jobs/${c.id}/files?machine=m1&attempt=${c.attempt}`, { method: 'PUT', headers: { 'x-jobq-token': TOK.m1 }, body: fs.readFileSync(path.join(w.dir, 'f.tgz')) });
  assert.equal(up.status, 200);
  await w.done('m1', c.id, c.attempt, { exit: 0 });
  const r = await child;
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.readFileSync(path.join(out, 'b.txt'), 'utf8'), 'b\n', r.err);
});

test('status: a lost job says since when its machine is silent and how long it ran, not a clock that keeps growing (#65)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit({ kind: 'gate', cmd: 'tools/gate/land.sh 1' })).json.id;
  assert.equal((await w.claim('m1')).json.id, id);
  w.T += 20 * 60_000;
  await w.beat('m1', [{ id, attempt: 1 }]); // last heard from 20 min in
  const heard = w.T;
  w.T += 4 * 3_600_000; // then silent for 4 h
  w.q.tick();
  const j = (await w.api('GET', '/api/state')).json.running.find((x) => x.id === id);
  assert.deepEqual([j.state, j.silentSince], ['lost', heard]);
  const s = await cli(w, ['status']);
  const line = s.out.split('\n').find((l) => l.includes(`#${id} `));
  assert.match(line, /lost .* on m1, silent since \d\d:\d\d \(ran 20 min of ~\d+ (h \d+ )?min\)/);
  assert.doesNotMatch(line, /\d h \d+ min of ~/);
});

test('submit: --cores and --minutes are required, the submitter\'s own estimate (exit 2, nothing sent) (#66)', async (t) => {
  for (const args of [['--minutes', '5'], ['--cores', '2'], []]) {
    const r = await fakeCli('http://127.0.0.1:9', ['submit', '--lane', 'bugs', '--kind', 'unit', '--repo', 'o/r', '--sha', 'a'.repeat(40), ...args, '--', 'true']);
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /--cores and --minutes are required: your own estimate of the job's peak cores and its minutes/);
  }
});

test('jobq status says a machine is short of memory and until when, and why a job waits for it (#446)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  await w.submit({ cores: 2 });
  await w.beat('m1', [], { vitals: { memStall: 0.1 } });
  const { out } = await cli(w, ['status']);
  assert.match(out, /m1 .*  short of memory: takes no new job, until \d\d:\d\d at the earliest/);
  assert.match(out, /not now: the m1 is short of memory: it takes no new job until ~\d\d:\d\d at the earliest/);
});

test('jobq status says a machine has other run settings than the others (#449)', async (t) => {
  const w = await world(t, { m3: true });
  for (const [m, sha] of [['m1', 'aaaaaaaa'], ['m2', 'bbbbbbbb'], ['m3', 'bbbbbbbb']]) await w.beat(m, [], { settings: { file: 'job-env.sh', sha } });
  const { out } = await cli(w, ['status']);
  assert.deepEqual(out.split('\n').filter((l) => l.includes('other run settings')).length, 1);
  assert.match(out, /^ +m1 .*  other run settings than m2, m3 \(job-env\.sh\)/m);
});

test('jobq status says a short disk and a big browser folder, only then (#444)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const row = async (vitals) => { await w.beat('m1', [], { vitals }); return (await cli(w, ['status'])).out.split('\n').find((l) => /^ +m1 /.test(l)); };
  assert.doesNotMatch(await row({ diskFreeGB: 20, browsersGB: 6 }), /disk|browsers/);
  assert.match(await row({ diskFreeGB: 19, browsersGB: 6.3 }), /  disk low: 19 GB free  browsers take 6\.3 GB/);
});

test('status shows a machine whose pushes keep failing', async (t) => {
  const w = await world(t, { m1Push: 'jobq-no-such-transport://' });
  await w.on('m1');
  for (let i = 0; i < 3; i++) {
    await w.submit({ lane: `l${i}` });
    await w.claim('m1');
  }
  assert.match((await cli(w, ['status'])).out, /m1\s+on\s+online.*pushes failing/);
});

test('jobq status: an address of the server that is not there, in one line (#418)', async (t) => {
  const w = await world(t);
  const row = /\n  not on 10\.0\.0\.1:8800 since \d\d:\d\d: machines and people who come by it are cut off/;
  w.q.tick(['10.0.0.1:8800']);
  assert.match((await cli(w, ['status'])).out, row);
  w.q.tick([]);
  assert.doesNotMatch((await cli(w, ['status'])).out, row);
});

test('status says what the config takes away from a machine, with its reason (#401)', async (t) => {
  const w = await world(t);
  Object.assign(w.config.machines[0], { never: ['gpu', 'xcode'], neverWhy: { gpu: 'slow driver' } });
  await w.on('m1');
  const { out } = await cli(w, ['status']);
  assert.match(out, /\n +no gpu: slow driver\n/);
  assert.doesNotMatch(out, /no xcode/); // no reason given: the tile alone says it
  assert.doesNotMatch(out, /no browser/);
  // The config names a chip its browsers draw on: until its worker saw one draw there, it has none, said.
  w.config.machines[0].drawsOn = { chip: 'AMD', why: 'x' };
  assert.match((await cli(w, ['status'])).out, /\n +no browser: no browser seen to draw on AMD yet \(its worker looks\)\n/);
  await w.beat('m1', [], { drawn: 'AMD' });
  assert.doesNotMatch((await cli(w, ['status'])).out, /no browser/);
});

test('a missing job: jobq log and wait exit at once (no unread body keeps node alive)', async (t) => {
  // A body too big to arrive with the headers: left unread, it holds the socket open for ~6 s.
  const base = await fake(t, (req, res) => res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'no such job', pad: 'x'.repeat(100_000) })));
  for (const args of [['log', '99'], ['wait', '99'], ['log', '99', '-f']]) {
    const t0 = Date.now();
    const r = await fakeCli(base, args);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /no job 99/);
    assert.ok(Date.now() - t0 < 2000, `${args.join(' ')} took ${Date.now() - t0} ms`);
  }
});

test('wait: a job seen while still queued, then run, is not said to run again', async (t) => {
  const base = await fake(t, (req, res, n, kind) => {
    if (kind === '/api/jobs/N/log') return res.writeHead(200, { 'x-jobq-size': '0', 'x-jobq-state': n >= 4 ? 'done' : 'queued', 'x-jobq-attempt': '0' }).end();
    const j = n <= 2 ? { id: 1, attempt: 0, state: 'queued' } : { id: 1, attempt: 1, state: n >= 4 ? 'done' : 'running', exit: 0 };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(j));
  });
  const r = await fakeCli(base, ['wait', '1']);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /runs again/);
});

test('machine off --now prints what the server says it keeps (the words are the server\'s)', async (t) => {
  const base = await fake(t, (req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name: 'm1', on: false, keeps: 'lanterns and kites' })));
  const r = await fakeCli(base, ['machine', 'off', 'm1', '--now']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /m1: off \(what ran there goes back in the queue; lanterns and kites finish\)/);
});

test('submit --after, --same-machine and --id-file: a pair from two calls, the first followed with --wait in the background (#47)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const idFile = path.join(w.dir, 'first.id');
  const first = cli(w, submitArgs('--wait', '--id-file', idFile, '--', 'tools/build.sh'));
  await w.until(() => fs.existsSync(idFile));
  const a = Number(fs.readFileSync(idFile, 'utf8'));
  assert.equal(fs.readFileSync(idFile, 'utf8'), `${a}\n`);
  const f = await cli(w, submitArgs('--after', String(a), '--same-machine', String(a), '--', 'npx playwright test'));
  assert.equal(f.code, 0, f.err);
  assert.match(f.out, new RegExp(`starts once #${a} is done, on the machine #${a} runs on`));
  const j = await w.job(a + 1);
  assert.deepEqual([j.after, j.same], [a, a]);
  const s = await cli(w, ['status']);
  assert.match(s.out, new RegExp(`#${a + 1} .* after #${a}, with #${a}`));
  assert.equal((await cli(w, submitArgs('--after', 'x', '--', 'y'))).code, 2);
  const e = await cli(w, submitArgs('--after-end', String(a), '--', 'tools/gate/land.sh')); // #393
  assert.match(e.out, new RegExp(`starts once #${a} has ended, whatever its result`));
  assert.match((await cli(w, ['status'])).out, new RegExp(`#${a + 2} .* after #${a} ends, whatever its result`));
  await w.api('POST', `/api/jobs/${a + 2}/cancel`, {}, 'agents');
  const c = (await w.claim('m1')).json;
  await w.done('m1', c.id, 1);
  assert.equal((await first).code, 0);
});

test('submit: --machine is refused with the rule: needs and limits, never a machine (exit 2, nothing sent) (#68)', async (t) => {
  const r = await fakeCli('http://127.0.0.1:9', ['submit', '--lane', 'bugs', '--kind', 'unit', '--repo', 'o/r', '--sha', 'a'.repeat(40), '--cores', '2', '--minutes', '5', '--machine', 'm1', '--', 'true']);
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /--machine is gone \(#68\): a job states what it needs \(--needs\) and its limits \(--cores, --minutes, --max\), never a machine; a red on one machine only is a bug to fix, not to dodge/);
  assert.match(r.err, /see jobq help/);
});

test('machine probe: a setup proof runs on the machine it names, and only there; not paired, not exclusive (#68)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  await w.on('m2');
  const probe = (...more) => cli(w, ['machine', 'probe', ...more]);
  const r = await probe('m2', '--lane', 'bugs', '--repo', 't/repo', '--cores', '1', '--minutes', '1', '--', 'ffmpeg -version');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /job 1 queued: check for lane bugs/);
  assert.equal((await w.job(1)).pin, 'm2');
  assert.equal((await w.claim('m1')).status, 204);
  assert.equal((await w.claim('m2')).json.id, 1);
  const unknown = await probe('m9', '--lane', 'bugs', '--repo', 't/repo', '--cores', '1', '--minutes', '1', '--', 'true');
  assert.equal(unknown.code, 75);
  assert.match(unknown.err, /no machine named m9/);
  for (const more of [['--same-machine', '1'], ['--exclusive', '--max', '5']]) {
    const x = await probe('m1', '--lane', 'bugs', '--repo', 't/repo', '--cores', '1', '--minutes', '1', ...more, '--', 'true');
    assert.equal(x.code, 2, x.err);
    assert.match(x.err, /machine probe: its machine is named: not with --same-machine or --exclusive/);
  }
  assert.equal((await probe('m1', '--lane', 'bugs', '--', 'true')).code, 2); // sizes required here too
});

test('help: the rules travel with the tool: needs and limits, --os, pairs, exclusive, gpu, probe, how to estimate (#68)', async (t) => {
  const r = await fakeCli('http://127.0.0.1:9', ['help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /A job states what it needs and its limits, never a machine/);
  assert.match(r.out, /a red on one machine only is a bug to fix, not to dodge/i);
  assert.match(r.out, /--os <os>.*only for a case about that OS itself/s);
  assert.match(r.out, /--needs <a,b>\s+browser, webkit, dotnet, xcode, android-sdk, gpu,/);
  assert.match(r.out, /jobq machine probe <name>/);
  assert.match(r.out, /only to prove a machine's setup/);
  assert.match(r.out, /Estimating:/);
  assert.match(r.out, /--cores: the most threads it keeps busy at its peak/);
  assert.match(r.out, /--minutes: a clean run on a reference machine/);
  assert.doesNotMatch(r.out, /--machine <name>/);
});

test('status: a running job near idle past its window says "no CPU for N min" (#156)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit({ cmd: 'npx vp test idle', cores: 2, minutes: 120 })).json.id;
  assert.equal((await w.claim('m1')).json.id, id);
  for (let i = 0; i <= 24; i++, w.T += 30_000) await w.beat('m1', [{ id, attempt: 1, cpu: 0 }]);
  w.T -= 30_000; // the clock on the last beat: 12 min after the first
  const line = (await cli(w, ['status'])).out.split('\n').find((l) => l.includes(`#${id} `));
  assert.match(line, /on m1, 12 min of ~2 h 0 min · no CPU for 12 min /);
});

// #48: `jobq status` says a run's slot as the page does, running and ended.
test('status: a run\'s slot, reused with the commit it last ran or fresh, as the page says it (#48)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = (await w.submit({ cmd: 'npx vp test a', cores: 1, minutes: 5 })).json.id;
  const b = (await w.submit({ cmd: 'npx vp test b', cores: 1, minutes: 5, lane: 'other' })).json.id;
  for (const id of [a, b]) assert.equal((await w.claim('m1')).json.id, id);
  await w.beat('m1', [{ id: a, attempt: 1, slot: 's1', slotLast: w.sha }, { id: b, attempt: 1, slot: 's2', slotLast: null }]);
  await w.done('m1', b, 1, { exit: 0 });
  const out = (await cli(w, ['status'])).out.split('\n');
  assert.match(out.find((l) => l.includes(`#${a} `)), new RegExp(`on m1, slot s1 reused \\(last ran ${w.sha.slice(0, 9)}\\), `));
  assert.match(out.find((l) => l.includes(`#${b} `)), / m1 \(fresh slot\) /);
});

// #202: `jobq status` says what the page's history says (outcome.mjs): the exit decides (#83: a run that
// exits 0 and prints failures, a mutant run it expected red, has passed); one stopped at its max says so first.
test('status: a run that ended says what the page says, how it was stopped first (#202)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit({ cmd: 'npx vp test some', cores: 1, minutes: 5 })).json.id;
  assert.equal((await w.claim('m1')).json.id, id);
  await w.done('m1', id, 1, { exit: 0, counts: { passed: 1, failed: 3 } });
  const line = (await cli(w, ['status'])).out.split('\n').find((l) => l.includes(`#${id} `));
  assert.match(line, new RegExp(`#${id} exit 0 `));
});

test('status says a machine whose worker runs another jobq than the server, and for how long (#297)', async (t) => {
  const w = await world(t, { jobq: 'd'.repeat(40) });
  await w.beat('m1', [], { jobq: '3'.repeat(40) });
  await w.beat('m2', [], { jobq: 'd'.repeat(40) });
  w.T += 65 * MIN;
  await w.beat('m1', [], { jobq: '3'.repeat(40) }); // still on it, and online
  await w.beat('m2', [], { jobq: 'd'.repeat(40) });
  const s = (await cli(w, ['status'])).out;
  assert.match(s, /m1\s+off\s+online.*  runs jobq 3333333, not the server's ddddddd, for 1 h 5 min/);
  assert.doesNotMatch(s.split('\n').find((l) => /^\s+m2 /.test(l)), /runs jobq/);
});

// #339: --prefers gpu with its pages; the plan's words for the GPU on the submit's expected line.
test('submit --prefers gpu --gpu-pages: sent as stated; without its pages the queue refuses it (#339)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const r = await cli(w, submitArgs('--needs', 'browser', '--prefers', 'gpu', '--gpu-pages', '3', '--', 'x'));
  assert.equal(r.code, 0, r.err);
  const j = await w.job(1);
  assert.deepEqual([j.prefers, j.gpuPages], [['gpu'], 3]);
  // m1 offers no GPU here: it starts without, and says why.
  assert.match(r.out, /expected: starts ~\d\d:\d\d \([^)]*\) on the m1, without the GPU: no machine that could start it now has one, done ~/);
  const no = await cli(w, submitArgs('--prefers', 'gpu', '--', 'x'));
  assert.equal(no.code, 75);
  assert.match(no.err, /gpuPages: required with needs gpu or prefers gpu/);
  const bad = await cli(w, submitArgs('--gpu-pages', 'two', '--prefers', 'gpu', '--', 'x'));
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--gpu-pages needs a number/);
});

// #370: status says on a running row the machine it beat, by that one's end, as the page does.
test('status: a running row says the machine it beat (#370)', async (t) => {
  const now = Date.UTC(2026, 11, 17, 20, 30);
  const end = now + 13 * 60_000;
  const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 5);
  const row = (beat) => ({ id: 5, state: 'running', kind: 'unit', lane: 'x', machine: 'laptop', started: now - 60_000, est_ms: 5 * 60_000, cmd: 'npx vp test', beat });
  let beat = { machine: 'pad', start: now, end, onEnds: now + 4 * 60_000 };
  const base = await fake(t, (req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ now, machines: [], running: [row(beat)], queued: [], recent: [] })));
  assert.match((await fakeCli(base, ['status'])).out, new RegExp(`#5 running .* · beat pad ~${hhmm(end)}  npx vp test`));
  beat = { ...beat, sooner: 'gpu', slack: 2 };
  assert.match((await fakeCli(base, ['status'])).out, new RegExp(`· pad ~${hhmm(end)} was sooner \\(GPU here, within 2×\\)`));
  beat = { ...beat, slack: undefined }; // #377: a row from before the bound says only what is true
  assert.match((await fakeCli(base, ['status'])).out, new RegExp(`· pad ~${hhmm(end)} was sooner \\(GPU here\\)`));
});

// #416: a time that is the submitter's, as nothing says which tests a Playwright run is, says so.
test('status: a job priced by its --minutes as its Playwright filters are unread says so (#416)', async (t) => {
  const now = Date.UTC(2026, 11, 24, 18);
  const source = 'estimate × mac pace 0.8, its Playwright filters unread';
  const j = { kind: 'spec', lane: 'x', cmd: 'npx playwright test $S', priority: 'normal' };
  const base = await fake(t, (req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ now, machines: [], recent: [],
    running: [{ ...j, id: 5, state: 'running', machine: 'mac', started: now, est_ms: 60_000, time_source: source }],
    queued: [{ ...j, id: 6, state: 'queued', place: { machine: 'mac', start: now, shownEnd: now + 60_000, source } }, { ...j, id: 7, state: 'queued', place: { machine: 'mac', start: now, shownEnd: now + 60_000, source: 'estimate' } }] })));
  const out = (await fakeCli(base, ['status'])).out;
  assert.deepEqual(out.match(/#\d.*time: its --minutes, its Playwright filters unread {2}npx/g)?.map((l) => l.slice(0, 2)), ['#5', '#6']);
});

// #379: a waiting row says which job is planned first on its machine, and why, in short.
test('status: a waiting row says the job planned ahead of it (#379)', async (t) => {
  const now = Date.UTC(2026, 11, 18, 6, 25);
  const place = { machine: 'mac', start: now + 9 * 60_000, shownEnd: now + 24 * 60_000, why: [{ machine: 'mac', kind: 'ahead', ids: [2235], from: now + 60_000, to: now + 9 * 60_000, by: 'turn', lane: 'bugs', n: 1, other: 'shop', otherN: 0 }] };
  const q = { id: 2227, state: 'queued', priority: 'normal', kind: 'measure', lane: 'bugs', cmd: 'dotnet build', place };
  const base = await fake(t, (req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ now, machines: [], running: [], queued: [q], recent: [] })));
  assert.match((await fakeCli(base, ['status'])).out, /#2227 normal +measure bugs +mac ~\d\d:\d\d–\d\d:\d\d  behind #2235 \(lane turns\)  dotnet build/);
  // Its machine's limit, and a machine that would end it sooner but was turned down: named, with its reason.
  place.why = [{ machine: 'mac', kind: 'browser', running: 1, max: 1, until: now + 9 * 60_000 },
    { machine: 'laptop', kind: 'later', starts: now + 60_000, ends: now + 12 * 60_000, on: 'mac', onEnds: now + 24 * 60_000, holdsBack: 1000 },
    { machine: 'pc', kind: 'later', starts: now + 60_000, ends: now + 40 * 60_000, on: 'mac', onEnds: now + 24 * 60_000 }];
  assert.match((await fakeCli(base, ['status'])).out, /  not now: the mac's browser limit \(1 of 1 running\) until ~\d\d:\d\d; the laptop would start ~\d\d:\d\d and end ~\d\d:\d\d, before the mac's ~\d\d:\d\d, but that would hold back later jobs only the laptop can run  dotnet build/);
});
