// #353: a worker updates itself to the server's commit. The whole path with a real worker is in
// worker.test.mjs; here its parts: the safe moment, the updater's phases, the wire, the words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { restartable, updater, RETRY_MS } from '../update.mjs';
import { updatingText } from '../outcome.mjs';
import { view } from '../page.mjs';
import { world } from './world.mjs';
import { fake } from './fake-state.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-upd-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const tarOf = (files) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-tar-'));
  for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(d, f), v);
  const b = execFileSync('tar', ['-c', '-C', d, '.']);
  fs.rmSync(d, { recursive: true, force: true });
  return b;
};
const appAt = (t, version = A) => {
  const app = path.join(tmp(t), 'app');
  fs.mkdirSync(path.join(app, 'local'), { recursive: true });
  fs.writeFileSync(path.join(app, 'version.txt'), version + '\n');
  fs.writeFileSync(path.join(app, 'local', 'cfg.json'), '{}');
  return app;
};
const until = async (fn) => {
  for (const t0 = Date.now(); !fn(); await new Promise((r) => setTimeout(r, 10))) if (Date.now() - t0 > 10_000) throw new Error(`not true: ${fn}`);
};

test('restartable: only when every run is launched and none is launching; a run in its setup holds it (#353)', () => {
  assert.equal(restartable([], 0), true);
  assert.equal(restartable([{ launched: true }, { launched: true, ended: true }], 0), true);
  assert.equal(restartable([{ launched: true }, { launched: false }], 0), false); // in its setup: a restart loses it (#91)
  assert.equal(restartable([{ launched: false, ended: true }], 0), false); // ended before its launch, not reported yet
  assert.equal(restartable([{ launched: true }], 1), false);
});

test('updater: fetches the server\'s commit beside the app, keeps local/, holds claims only once ready, swaps; a checkout never updates (#353)', async (t) => {
  const app = appAt(t);
  const asked = [];
  const u = updater({ app, from: A, fetchTar: async (sha) => (asked.push(sha), tarOf({ 'version.txt': sha + '\n', 'worker.mjs': 'new' })) });
  assert.equal(u.archived, true);
  u.offer(A); // its own: nothing
  u.offer(undefined); // an older server names none
  assert.deepEqual([u.status(0), asked], [null, []]);
  u.offer(B);
  assert.deepEqual(u.status(0), { to: B, phase: 'fetching' });
  assert.equal(u.holdsClaims(), false, 'claims go on while it fetches');
  await until(() => u.status(0).phase === 'waiting');
  assert.deepEqual(u.status(2), { to: B, phase: 'waiting', setups: 2 });
  assert.equal(u.holdsClaims(), true);
  u.offer(B); // the next beats: no second fetch
  assert.deepEqual(asked, [B]);
  assert.equal(fs.readFileSync(path.join(`${app}.next-bbbbbbb`, 'local', 'cfg.json'), 'utf8'), '{}');
  assert.equal(u.swap(), true);
  assert.equal(fs.readFileSync(path.join(app, 'worker.mjs'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(app, 'local', 'cfg.json'), 'utf8'), '{}');
  assert.equal(fs.readFileSync(path.join(`${app}.prev-aaaaaaa`, 'version.txt'), 'utf8').trim(), A);
  assert.equal(fs.existsSync(`${app}.next-bbbbbbb`), false);

  // The server moved on while a fetch was under way: that fetch leaves nothing, the newer one goes on.
  const app2 = appAt(t);
  let first;
  const slow = new Promise((r) => (first = r));
  const v = updater({ app: app2, from: A, fetchTar: async (sha) => (sha === B ? (await slow, tarOf({ 'version.txt': B + '\n' })) : tarOf({ 'version.txt': sha + '\n' })) });
  const C = 'c'.repeat(40);
  v.offer(B);
  v.offer(C);
  await until(() => v.status(0).phase === 'waiting');
  first();
  await until(() => !fs.existsSync(`${app2}.next-bbbbbbb`));
  assert.deepEqual(v.status(0), { to: C, phase: 'waiting', setups: 0 });

  const checkout = appAt(t, '$Format:%H$');
  const c = updater({ app: checkout, from: A, fetchTar: async () => assert.fail('a checkout fetches nothing') });
  c.offer(B);
  assert.deepEqual([c.archived, c.status(0), c.swap()], [false, null, false]);
});

test('updater: a failed fetch or a wrong version.txt is said, holds no claim, and is tried again after RETRY_MS (#353)', async (t) => {
  const app = appAt(t);
  let T = 1_000_000;
  let give = async () => { throw new Error('the server answers 404: not this commit'); };
  const u = updater({ app, from: A, now: () => T, fetchTar: (sha) => give(sha) });
  u.offer(B);
  await until(() => u.status(0).phase === 'failed');
  assert.deepEqual(u.status(0), { to: B, phase: 'failed', error: 'the server answers 404: not this commit', retryAt: T + RETRY_MS });
  assert.deepEqual([u.holdsClaims(), u.swap()], [false, false]);
  assert.equal(fs.existsSync(`${app}.next-bbbbbbb`), false, 'nothing half made is left');
  give = async () => tarOf({ 'version.txt': A + '\n' }); // a tar of another commit
  u.offer(B);
  assert.equal(u.status(0).phase, 'failed', 'not before RETRY_MS');
  T += RETRY_MS;
  u.offer(B);
  await until(() => u.status(0).phase === 'failed' && u.status(0).retryAt === T + RETRY_MS);
  assert.equal(u.status(0).error, `its version.txt says ${A}, not bbbbbbb`);
  assert.equal(fs.readFileSync(path.join(app, 'version.txt'), 'utf8').trim(), A, 'the app is untouched');
});

test('the server says its commit in each beat\'s reply, gives a worker its own tar only, and keeps what the worker says of its update (#353)', async (t) => {
  const tars = [];
  const w = await world(t, { jobq: B, jobqTar: async (sha) => (tars.push(sha), Buffer.from('the tar')) });
  assert.equal((await w.beat('m1')).json.jobq, B);
  const got = await w.api('GET', `/api/jobq/${B}.tar`, undefined, 'm1');
  assert.deepEqual([got.status, got.text, got.headers.get('content-type'), tars], [200, 'the tar', 'application/x-tar', [B]]);
  const other = await w.api('GET', `/api/jobq/${A}.tar`, undefined, 'm1');
  assert.deepEqual([other.status, other.json.error], [404, 'this server runs jobq bbbbbbb, not aaaaaaa']);
  assert.equal((await w.api('GET', `/api/jobq/${B}.tar`)).status, 401);
  assert.equal((await w.api('GET', `/api/jobq/${B}.tar`, undefined, 'agents')).status, 403);
  assert.deepEqual(tars, [B]);
  const m1 = async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1');
  await w.beat('m1', [], { jobq: A, updating: { to: B, phase: 'waiting', setups: 1, extra: 'dropped' } });
  assert.deepEqual((await m1()).updating, { to: B, phase: 'waiting', setups: 1 });
  await w.beat('m1', [], { jobq: A, updating: { to: 'nope', phase: 'waiting' } });
  assert.equal((await m1()).updating, null, 'not a commit: dropped');
  await w.beat('m1', [], { jobq: A, updating: { to: B, phase: 'failed', error: 'x', retryAt: 5 } });
  await w.beat('m1', [], { jobq: B });
  assert.equal((await m1()).updating, null, 'on the server\'s commit: no update under way');
  const unknown = await world(t, { jobq: 'unknown' });
  assert.equal('jobq' in (await unknown.beat('m1')).json, false, 'a server that does not know its commit offers none');
});

test('the page and status say a worker\'s update with its phase: fetching, waiting for setups, restarting, failed (#353)', () => {
  const T = 1_000_000;
  assert.equal(updatingText(null, T), '');
  assert.equal(updatingText({ to: B, phase: 'fetching' }, T), 'updating to bbbbbbb: fetching it');
  assert.equal(updatingText({ to: B, phase: 'waiting', setups: 1 }, T), "updating to bbbbbbb: waits for 1 run's setup");
  assert.equal(updatingText({ to: B, phase: 'waiting', setups: 2 }, T), "updating to bbbbbbb: waits for 2 runs' setups");
  assert.equal(updatingText({ to: B, phase: 'waiting', setups: 0 }, T), 'updating to bbbbbbb: restarting');
  assert.equal(updatingText({ to: B, phase: 'failed', error: 'tar: bad', retryAt: T + 4 * 60_000 }, T), 'update to bbbbbbb failed: tar: bad; again in 4 min');
  const s = structuredClone(fake);
  s.jobq = B;
  Object.assign(s.machines[1], { jobq: A, jobqSince: s.now - 65 * 60_000, updating: { to: B, phase: 'waiting', setups: 1 } });
  const warns = view(s).machines.find((m) => m.name === s.machines[1].name).warns.map((x) => x.text);
  assert.ok(warns.includes("jobq aaaaaaa, not the server's, for 1.1 h, updating to bbbbbbb: waits for 1 run's setup"), JSON.stringify(warns));
});
