// The server end to end on 127.0.0.1, with fake workers (plain HTTP calls) and a hand clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { world, sh, TOK, SEC, MIN } from './world.mjs';
import { loadConfig } from '../server.mjs';

test('submit: tokens, roles, fields, push first', async (t) => {
  const w = await world(t);
  assert.equal((await w.api('POST', '/api/jobs', {})).status, 401);
  assert.equal((await w.api('POST', '/api/jobs', { lane: 'x' }, 'm1')).status, 403); // a worker token cannot submit
  assert.equal((await w.api('POST', '/api/jobs', { lane: 'x' }, 'ci1')).status, 403);
  assert.match((await w.submit({ kind: 'nope' })).json.error, /kind/);
  assert.match((await w.submit({ kind: 'ci' })).json.error, /kind/); // CI holds come only from the hook
  assert.match((await w.submit({ sha: 'abc' })).json.error, /sha/);
  assert.match((await w.submit({ repo: '../y' })).json.error, /^repo: owner\/name/); // any repo, by a name that stays in its folders (#87)
  assert.match((await w.submit({ keep: ['../up'] })).json.error, /keep/);
  // The command: what is wrong with it, and for a long one the cap and its size (#57).
  assert.equal((await w.submit({ cmd: undefined })).json.error, 'cmd: missing');
  assert.equal((await w.submit({ cmd: '' })).json.error, 'cmd: missing');
  assert.equal((await w.submit({ cmd: 'a\0b' })).json.error, 'cmd: it has a NUL byte');
  assert.equal((await w.submit({ cmd: 'x'.repeat(8001) })).json.error, 'cmd: 8001 characters, the cap is 8000: put a long script in a file in the commit and run it by path');
  assert.equal((await w.submit({ cmd: 'x'.repeat(8000) })).status, 201); // the cap itself is allowed
  assert.match((await w.submit({ exclusive: true })).json.error, /exclusive: give it --max/); // nothing may wait on it forever
  assert.match((await w.submit({ exclusive: true, max: 0 })).json.error, /exclusive: give it --max/);
  // A commit the mirror lacks is queued, and fetched after (#240).
  const missing = await w.submit({ sha: 'f'.repeat(40) });
  assert.deepEqual([missing.status, missing.json.fetching], [201, true]);
  const r = await w.submit();
  assert.equal(r.status, 201);
  assert.equal(r.json.state, 'queued');
  assert.equal(r.json.place.reason, 'no machine that is on can run it');
  await w.on('m1');
  assert.equal((await w.job(r.json.id)).place.machine, 'm1');
});

test('claim, port blocks, the push, logs by offset, done, history', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = (await w.submit({ cores: 2 })).json.id;
  const b = (await w.submit({ lane: 'other', cores: 2 })).json.id;
  const c1 = (await w.claim('m1')).json;
  assert.deepEqual([c1.id, c1.attempt, c1.port, c1.ref], [a, 1, 20000, `refs/jobq/${a}-1`]);
  assert.deepEqual([c1.cost, 'env' in c1], [2, false]); // the worker names them (#32)
  assert.equal(sh(w.dir, '-C', w.m1repo, 'rev-parse', c1.ref), w.sha);
  assert.equal(c1.cap, 2); // its estimate, never raised to the kind's cost (#66)
  const c2 = (await w.claim('m1')).json;
  assert.deepEqual([c2.id, c2.port], [b, 20100]);
  assert.equal((await w.claim('m1')).status, 204);
  // Logs: an offset that matches is appended once; a resend is not.
  const chunk = { offset: 0, b64: Buffer.from('hello\n').toString('base64') };
  let r = await w.beat('m1', [{ id: a, attempt: 1, cpu: 1.5, log: chunk }, { id: b, attempt: 1 }]);
  assert.deepEqual(r.json.acked, { [`${a}:1`]: 6, [`${b}:1`]: 0 });
  r = await w.beat('m1', [{ id: a, attempt: 1, log: chunk }, { id: b, attempt: 1 }]);
  assert.equal(r.json.acked[`${a}:1`], 6);
  const log = await w.api('GET', `/api/jobs/${a}/log?from=0`);
  assert.equal(log.text, 'hello\n');
  assert.equal(log.headers.get('x-jobq-size'), '6');
  w.T += 3 * MIN;
  assert.deepEqual((await w.done('m1', a, 1, { peak: 1.5, counts: { passed: 2 } })).json, { id: a, state: 'done' });
  assert.equal((await w.done('m1', a, 1)).json.already, true);
  const j = await w.job(a);
  assert.deepEqual([j.state, j.exit, j.counts.passed], ['done', 0, 2]);
  // The freed block is handed out again; history now prices the shape.
  const d = (await w.submit({ lane: 'third' })).json;
  assert.deepEqual([d.place.source, d.place.ms], ['history, recorded', 3 * MIN]);
  assert.equal((await w.claim('m1')).json.port, 20000);
});

test('a machine that is off, or another machine\'s token, gets nothing', async (t) => {
  const w = await world(t);
  await w.submit();
  assert.equal((await w.claim('m1')).status, 204); // off by default
  assert.equal((await w.api('POST', '/api/beat', { machine: 'm1', jobs: [] }, 'm2')).status, 403);
  assert.equal((await w.api('POST', '/api/claim', { machine: 'm1' }, 'agents')).status, 403);
});

test('an off machine still runs CI holds (a CI job there waits on its hold), and nothing else', async (t) => {
  const w = await world(t);
  await w.beat('m1'); // online, but off
  const job = (await w.submit({ lane: 'x' })).json.id;
  const hold = (await w.api('POST', '/api/ci/hold', { runner: 'tower', repo: 'site', job: 'build' }, 'ci1')).json.id;
  assert.equal((await w.claim('m1')).json?.id, hold);
  assert.equal((await w.claim('m1')).status, 204);
  assert.equal((await w.job(job)).state, 'queued');
});

test('lanes take turns, also on one slot', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = [];
  for (let i = 0; i < 3; i++) { a.push((await w.submit({ lane: 'a', cores: 8 })).json.id); w.T += SEC; }
  const b = (await w.submit({ lane: 'b', cores: 8 })).json.id;
  const got = [];
  for (let i = 0; i < 4; i++) {
    const c = (await w.claim('m1')).json;
    got.push(c.id);
    w.T += MIN;
    await w.done('m1', c.id, c.attempt);
  }
  assert.deepEqual(got, [a[0], b, a[1], a[2]]);
});

test('supersede: a newer job with the key stops the running one', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const first = (await w.submit({ key: 'my-branch' })).json.id;
  const c = (await w.claim('m1')).json;
  const queuedOld = (await w.submit({ key: 'other', lane: 'q' })).json.id;
  const second = await w.submit({ key: 'my-branch' });
  assert.deepEqual(second.json.superseded, [first]);
  assert.equal((await w.job(first)).state, 'stopping');
  const r = await w.beat('m1', [{ id: first, attempt: c.attempt }]);
  assert.deepEqual(r.json.stop, [{ id: first, attempt: 1, why: 'cancel' }]);
  await w.done('m1', first, 1, { exit: 143 });
  const j = await w.job(first);
  assert.deepEqual([j.state, j.reason], ['cancelled', `superseded by #${second.json.id}`]);
  assert.equal((await w.job(queuedOld)).state, 'queued');
});

test('cancel: a waiting job at once, a running one through its worker', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const run = (await w.submit()).json.id;
  await w.claim('m1');
  const wait = (await w.submit({ lane: 'x', cores: 8 })).json.id;
  assert.equal((await w.api('POST', `/api/jobs/${wait}/cancel`, undefined, 'agents')).json.state, 'cancelled');
  assert.equal((await w.api('POST', `/api/jobs/${run}/cancel`, undefined, 'agents')).json.state, 'stopping');
  assert.equal((await w.api('POST', `/api/jobs/${run}/cancel`, undefined, 'm1')).status, 403);
});

test('off --now requeues what runs, but never a gate or a CI hold; the next run is attempt 2', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const u = (await w.submit({ cores: 2 })).json.id;
  const g = (await w.submit({ lane: 'release', kind: 'gate', priority: 'top', cores: 4, needs: ['gh-push'], cmd: 'tools/gate/land.sh 1' })).json.id;
  const cg = (await w.claim('m1')).json;
  const cu = (await w.claim('m1')).json;
  assert.deepEqual([cg.id, cu.id], [g, u]);
  await w.api('POST', '/api/machines/m1/off?now=1');
  assert.equal((await w.job(g)).state, 'running');
  const r = await w.beat('m1', [{ id: g, attempt: 1 }, { id: u, attempt: 1 }]);
  assert.deepEqual(r.json.stop, [{ id: u, attempt: 1, why: 'requeue' }]);
  await w.done('m1', u, 1, { exit: 143 });
  const j = await w.job(u);
  assert.deepEqual([j.state, j.losses, j.machine], ['queued', 0, null]);
  assert.equal((await w.claim('m1')).status, 204); // off
  await w.on('m2');
  const again = (await w.claim('m2')).json;
  assert.deepEqual([again.id, again.attempt, again.ref, again.mirror?.endsWith('t__repo.git')], [u, 2, null, true]);
});

test('a silent machine: its job is requeued; the worker coming back with it restores it', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  await w.claim('m1');
  w.T += 91 * SEC;
  w.q.tick();
  let j = await w.job(id);
  assert.deepEqual([j.state, j.losses, j.machine], ['queued', 1, null]);
  // Not claimed again yet: m1's beat with attempt 1 means it still runs: the original goes on.
  await w.beat('m1', [{ id, attempt: 1 }]);
  j = await w.job(id);
  assert.deepEqual([j.state, j.machine, j.losses], ['running', 'm1', 0]);
});

// The address the machines come by can be missing for minutes after a restart of the server's PC.
test('a machine the server cannot hear yet is not silent: its 90 s start when every address is there (#418)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  await w.claim('m1');
  for (let i = 0; i < 4; i++) {
    w.T += 60 * SEC;
    w.q.tick(['10.0.0.1:8800']);
  }
  // jobq status says it, since the first tick that found it so.
  assert.deepEqual((await w.api('GET', '/api/state')).json.notThere, { addresses: ['10.0.0.1:8800'], since: w.T - 180 * SEC });
  assert.equal((await w.job(id)).state, 'running');
  w.T += 80 * SEC;
  w.q.tick([]);
  assert.equal((await w.job(id)).state, 'running');
  assert.equal((await w.api('GET', '/api/state')).json.notThere, null);
  w.T += 11 * SEC;
  w.q.tick([]);
  assert.deepEqual([(await w.job(id)).state, (await w.job(id)).losses], ['queued', 1]);
});

// The server itself can stand still (a busy drive, a sleeping computer). Its next tick comes before the
// beats that waited meanwhile: it may not take its own silence for the machines'.
test('the server stood still for 91 s: a running job keeps its attempt, and a machine is silent only 90 s after that', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  await w.claim('m1');
  w.T += 91 * SEC;
  w.q.tick([], 86 * SEC);
  let j = await w.job(id);
  assert.deepEqual([j.state, j.machine, j.attempt, j.losses], ['running', 'm1', 1, 0]);
  w.T += 89 * SEC;
  w.q.tick([], 0);
  assert.equal((await w.job(id)).state, 'running');
  w.T += 2 * SEC;
  w.q.tick([], 0); // the machine really is gone
  j = await w.job(id);
  assert.deepEqual([j.state, j.losses], ['queued', 1]);
});

test('each tick says how long the server stood still before it', async (t) => {
  const { ticker } = await import('../server.mjs');
  const at = [0, 20, 90_040, 90_060]; // what the clock says at the start and at each tick
  const said = [];
  const timer = ticker((gone, away) => said.push([gone, away]), { every: 20, now: () => at.shift() ?? 0, missing: () => ['a:1'] });
  t.after(() => clearInterval(timer));
  for (const end = Date.now() + 10_000; said.length < 3 && Date.now() < end;) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(said.slice(0, 3), [[['a:1'], 0], [['a:1'], 90_000], [['a:1'], 0]]);
});

test('an address that goes while the server listens on it is missing too (#418)', async () => {
  const { missing } = await import('../server.mjs');
  const nets = { lo: [{ address: '127.0.0.1' }], ts: [{ address: '100.64.0.1' }] };
  const s = (host, listening = true) => ({ host, port: '8800', server: { listening } });
  assert.deepEqual(missing([s('127.0.0.1'), s('100.64.0.1')], nets), []);
  assert.deepEqual(missing([s('127.0.0.1'), s('100.64.0.1')], { lo: nets.lo }), ['100.64.0.1:8800']);
  assert.deepEqual(missing([s('127.0.0.1'), s('100.64.0.1', false)], nets), ['100.64.0.1:8800']);
  assert.deepEqual(missing([s('0.0.0.0'), s('localhost')], nets), []); // no address of an interface
});

test('an address that is not there is tried again until it is; any other error is thrown (#418)', async (t) => {
  const { listenOn, httpServer } = await import('../server.mjs');
  const said = [];
  const s = httpServer((_, r) => r.end('here'));
  t.after(() => s.close());
  const { listen } = s;
  const fails = (code) => () => process.nextTick(() => s.emit('error', Object.assign(new Error(code), { code })));
  let tries = 0;
  s.listen = (...a) => (++tries < 4 ? fails('EADDRNOTAVAIL')() : listen.apply(s, a));
  const up = new Promise((r) => s.once('listening', r)); // not events.once: it rejects on the first error
  listenOn(s, 0, '127.0.0.1', { retryMs: 5, say: (l) => said.push(l) });
  await up;
  assert.equal(await (await fetch(`http://127.0.0.1:${s.address().port}`)).text(), 'here');
  assert.deepEqual([tries, said.length], [4, 2], said.join('\n')); // not there (once), then listening
  assert.throws(() => s.emit('error', Object.assign(new Error('taken'), { code: 'EADDRINUSE' })), /taken/);
});

test('a silent machine: a first lost /done confirms the loss already counted by tick (#124)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const { attempt } = (await w.claim('m1')).json;
  await w.beat('m1', [{ id, attempt }]);
  w.T += 200 * SEC;
  w.q.tick();
  const before = await w.job(id);
  assert.deepEqual([before.state, before.machine, before.losses], ['queued', null, 1]);

  // Its report reaches the server before another heartbeat.
  const lost = () => w.done('m1', id, attempt, { lost: true });
  const reply = await lost();
  const j = await w.job(id);
  assert.deepEqual([j.state, j.machine, j.losses, j.reason], ['queued', null, 1, before.reason]);
  assert.deepEqual(reply.json, { id, state: 'queued' });
  assert.deepEqual({ ...w.q.db.prepare('SELECT alive, reported FROM runs WHERE job = ? AND attempt = ?').get(id, attempt) },
    { alive: 0, reported: 1 });
  assert.deepEqual((await lost()).json, { id, state: 'queued', stale: false, already: true });
});

test('a silent machine: once another machine runs the job, the old copy is told to stop; two losses fail it', async (t) => {
  const w = await world(t);
  await w.on('m1', 'm2');
  const id = (await w.submit({ cores: 8 })).json.id;
  const first = (await w.claim('m1')).json;
  w.T += 91 * SEC;
  await w.beat('m2');
  w.q.tick();
  const second = (await w.claim('m2')).json;
  assert.deepEqual([second.id, second.attempt], [id, 2]);
  const r = await w.beat('m1', [{ id, attempt: first.attempt }]);
  assert.deepEqual(r.json.stop, [{ id, attempt: 1, why: 'stale' }]);
  // m1's old run still holds its port block until m1 says it is dead.
  assert.equal(w.q.db.prepare('SELECT alive FROM runs WHERE job = ? AND attempt = 1').get(id).alive, 1);
  await w.done('m1', id, 1, { exit: 143 });
  assert.equal((await w.job(id)).state, 'running'); // a stale result changes nothing
  w.T += 91 * SEC;
  await w.beat('m1');
  w.q.tick();
  const j = await w.job(id);
  assert.deepEqual([j.state, j.reason], ['failed', 'machine lost twice']);
});

test('a gate never runs twice: lost, then failed when its worker comes back without it', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const g = (await w.submit({ lane: 'release', kind: 'gate', priority: 'top', needs: ['gh-push'], cmd: 'tools/gate/land.sh 1' })).json.id;
  await w.claim('m1');
  w.T += 91 * SEC;
  w.q.tick();
  assert.equal((await w.job(g)).state, 'lost');
  await w.beat('m1', []);
  const j = await w.job(g);
  assert.deepEqual([j.state, j.reason], ['failed', 'its worker no longer runs it']);
});

test('a lost gate whose worker still runs it goes on', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const g = (await w.submit({ lane: 'release', kind: 'gate', priority: 'top', needs: ['gh-push'], cmd: 'tools/gate/land.sh 1' })).json.id;
  await w.claim('m1');
  w.T += 91 * SEC;
  w.q.tick();
  await w.beat('m1', [{ id: g, attempt: 1 }]);
  assert.equal((await w.job(g)).state, 'running');
});

test('a gate shares its machine: a spec that fits starts beside it, and after it ends (#125)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const g = (await w.submit({ lane: 'release', kind: 'gate', priority: 'top', cores: 4, needs: ['gh-push'], cmd: 'tools/gate/land.sh 1' })).json.id;
  assert.equal((await w.claim('m1')).json.id, g);
  const spec = (await w.submit({ kind: 'spec', needs: ['browser'], cores: 2, cmd: 'npx playwright test a.spec.ts' })).json;
  assert.deepEqual([spec.place.machine, spec.place.start], ['m1', w.T]);
  assert.equal((await w.claim('m1')).json.id, spec.id);
  await w.done('m1', spec.id, 1); // its browser place: m1 has one
  await w.done('m1', g, 1);
  const next = (await w.submit({ kind: 'spec', needs: ['browser'], cores: 2, cmd: 'npx playwright test b.spec.ts', key: 'b' })).json;
  assert.equal(next.place.start, w.T, 'no hold after a gate ends');
});

test('CI holds: built by the server, pinned, 6 cores, one per runner, cancelled only by their own token', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const h1 = await w.api('POST', '/api/ci/hold', { runner: 'tower', repo: 'site', job: 'build' }, 'ci1');
  assert.equal(h1.status, 201);
  let j = await w.job(h1.json.id);
  assert.deepEqual([j.kind, j.pin, j.priority, j.cmd, j.repo], ['ci', 'm1', 'top', '/usr/local/bin/ci-job-hold site build', null]);
  assert.equal((await w.api('POST', '/api/ci/hold', { runner: 'x; rm -rf /' }, 'ci1')).status, 400);
  const ci = w.config.ci;
  w.config.ci = undefined; // no ci.cmd: jobq's own hold process, where the installer puts it
  const own = (await w.api('POST', '/api/ci/hold', { runner: 'other', repo: 'r', job: 'j' }, 'ci1')).json.id;
  assert.equal((await w.job(own)).cmd, '/usr/local/libexec/jobq/jobq-ci-hold.sh r j');
  await w.api('POST', `/api/jobs/${own}/cancel`, {}, 'ci1');
  w.config.ci = ci;
  const h2 = await w.api('POST', '/api/ci/hold', { runner: 'tower', repo: 'site', job: 'test' }, 'ci1');
  assert.deepEqual(h2.json.superseded, [h1.json.id]);
  const c = (await w.claim('m1')).json;
  assert.deepEqual([c.id, c.cost, c.cap, c.repo], [h2.json.id, 6, 6, null]);
  // off --now leaves a CI hold alone.
  await w.api('POST', '/api/machines/m1/off?now=1');
  assert.equal((await w.job(h2.json.id)).state, 'running');
  const other = (await w.submit({ lane: 'x' })).json.id;
  assert.equal((await w.api('POST', `/api/jobs/${other}/cancel`, undefined, 'ci1')).status, 403);
  assert.equal((await w.api('POST', `/api/jobs/${h2.json.id}/cancel`, undefined, 'ci1')).json.state, 'stopping');
  // Its machine going silent while it stops: cancelled, never requeued.
  w.T += 91 * SEC;
  w.q.tick();
  j = await w.job(h2.json.id);
  assert.equal(j.state, 'cancelled');
});

test('a server restart mid-job loses nothing: the silence clock starts again', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  await w.claim('m1');
  await w.stop();
  w.T += 5 * MIN; // the server's machine was down for 5 minutes
  await w.start();
  w.q.tick();
  assert.equal((await w.job(id)).state, 'running');
  await w.beat('m1', [{ id, attempt: 1 }]);
  assert.equal((await w.done('m1', id, 1)).json.state, 'done');
});

test('each machine in the state says its limits: cores held of its budget, browser places taken of browserMax (#125)', async (t) => {
  const w = await world(t);
  await w.on('m1', 'm2');
  const limits = async () => Object.fromEntries((await w.api('GET', '/api/state')).json.machines.map((m) => [m.name, [m.cores, m.budget, m.browsers, m.browserMax]]));
  assert.deepEqual(await limits(), { m1: [0, 8, 0, 1], m2: [0, 8, 0, 1] });
  const spec = (await w.submit({ kind: 'spec', needs: ['browser'], cores: 2, cmd: 'npx playwright test a.spec.ts' })).json.id;
  assert.equal((await w.claim('m1')).json.id, spec);
  const unit = (await w.submit({ lane: 'u', cores: 6, cmd: 'npx vp test' })).json.id;
  assert.equal((await w.claim('m1')).json.id, unit);
  assert.deepEqual(await limits(), { m1: [8, 8, 1, 1], m2: [0, 8, 0, 1] });
  await w.done('m1', spec, 1);
  assert.deepEqual((await limits()).m1, [6, 8, 0, 1]);
  // 5 min on, the 5-minute rule: what the planner holds is its recent peak + 2, ceil(1.4) + 2 = 4.
  for (let i = 0; i < 7; i++) {
    await w.beat('m1', [{ id: unit, attempt: 1, cpu: 1.4 }]);
    w.T += 46 * SEC;
  }
  await w.beat('m1', [{ id: unit, attempt: 1, cpu: 1.4 }]);
  assert.deepEqual((await limits()).m1, [4, 8, 0, 1]);
});

test('a database from before #125 loses its gate_ended column, and its jobs carry over', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  await w.claim('m1');
  await w.stop();
  const { DatabaseSync } = await import('node:sqlite');
  const cols = () => {
    const db = new DatabaseSync(path.join(w.data, 'jobq.db'));
    try { return db.prepare("SELECT name FROM pragma_table_info('machines')").all().map((c) => c.name); } finally { db.close(); }
  };
  const db = new DatabaseSync(path.join(w.data, 'jobq.db'));
  db.exec('ALTER TABLE machines ADD COLUMN gate_ended INTEGER');
  db.prepare('UPDATE machines SET gate_ended = ?').run(w.T);
  db.close();
  assert.ok(cols().includes('gate_ended'));
  await w.start();
  assert.ok(!cols().includes('gate_ended'));
  assert.equal((await w.job(id)).state, 'running');
});

// #285: a history row from before #282 whose job the overbook started (its cores_source) is marked
// overbooked at start, once: a row already decided, another job's and one with no job stay as they are.
test('a database from before #282 marks its overbooked runs\' history rows, once (#285)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const ob = (await w.submit({ key: 'a' })).json.id;
  const plain = (await w.submit({ key: 'b' })).json.id;
  await w.stop();
  const { DatabaseSync } = await import('node:sqlite');
  const marks = () => {
    const db = new DatabaseSync(path.join(w.data, 'jobq.db'));
    try { return db.prepare('SELECT job, overbooked FROM history ORDER BY rowid').all().map((r) => [r.job, r.overbooked]); } finally { db.close(); }
  };
  const db = new DatabaseSync(path.join(w.data, 'jobq.db'));
  db.prepare("UPDATE jobs SET cores_source = 'overbook' WHERE id = ?").run(ob);
  db.prepare("UPDATE jobs SET cores_source = 'estimate' WHERE id = ?").run(plain);
  const add = db.prepare('INSERT INTO history (shape, kind, machine, ms, peak, at, job, overbooked) VALUES (?,?,?,?,?,?,?,?)');
  for (const [job, o] of [[ob, null], [plain, null], [null, null], [ob, 0]]) add.run('s', 'unit', 'm1', MIN, 4, w.T, job, o);
  db.close();
  await w.start();
  const want = [[ob, 1], [plain, null], [null, null], [ob, 0]];
  assert.deepEqual(marks(), want);
  await w.stop();
  await w.start();
  assert.deepEqual(marks(), want);
});

test('a job past its max time is stopped and fails', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit({ max: 1 })).json.id;
  await w.claim('m1');
  w.T += 61 * SEC;
  await w.beat('m1', [{ id, attempt: 1 }]);
  w.q.tick();
  const r = await w.beat('m1', [{ id, attempt: 1 }]);
  assert.deepEqual(r.json.stop, [{ id, attempt: 1, why: 'max' }]);
  await w.done('m1', id, 1, { exit: 143 });
  const j = await w.job(id);
  assert.deepEqual([j.state, j.reason], ['failed', 'past its max of 1 min']);
});

// #224: a job with no max is stopped at 12 h, and says that this is the default. The run's own lead
// keeps that limit 5 min later (720 + 5) when no worker is left. A job with its own max keeps that.
test('a job with no max is stopped at 12 h, and its reason says it is the default; one with a longer max is not (#224)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const h = (await w.submit({ cores: 1, max: 780, cmd: 'echo long' })).json.id;
  assert.equal((await w.claim('m1')).json?.id, h);
  const id = (await w.submit({ cores: 1 })).json.id;
  const c = await w.claim('m1');
  assert.equal(c.json?.id, id, `${c.status} ${c.text}`);
  const runs = [{ id, attempt: 1 }, { id: h, attempt: 1 }];
  w.T += 12 * 60 * MIN - SEC;
  await w.beat('m1', runs);
  w.q.tick();
  assert.deepEqual((await w.beat('m1', runs)).json.stop, [], 'not before 12 h');
  w.T += 2 * SEC;
  await w.beat('m1', runs);
  w.q.tick();
  assert.deepEqual((await w.beat('m1', runs)).json.stop, [{ id, attempt: 1, why: 'max' }], 'the job with no max, not the one with 13 h');
  await w.done('m1', id, 1, { exit: 143 });
  const j = await w.job(id);
  assert.deepEqual([j.state, j.reason], ['failed', 'past its max: 12 h default (no --max)']);
  assert.equal((await w.job(h)).state, 'running');
});

test('a restarted worker reports its run lost: requeued', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  await w.claim('m1');
  assert.equal((await w.done('m1', id, 1, { lost: true })).json.state, 'queued');
  assert.equal((await w.job(id)).losses, 1);
});

test('a push that fails puts the job back', async (t) => {
  const w = await world(t, { m1Push: 'jobq-no-such-transport://' });
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const r = await w.claim('m1');
  assert.equal(r.status, 503);
  assert.match(r.json.error, /could not push/);
  assert.equal((await w.job(id)).state, 'queued');
});

test('kept files: uploaded by the current run, downloaded by anyone', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  await w.claim('m1');
  const put = (attempt, token) => fetch(`${w.base}/api/jobs/${id}/files?machine=m1&attempt=${attempt}`, { method: 'PUT', headers: { 'x-jobq-token': TOK[token] }, body: Buffer.from('tgz') });
  assert.equal((await put(1, 'm2')).status, 403);
  assert.equal((await put(2, 'm1')).status, 409);
  assert.equal((await put(1, 'm1')).status, 200);
  assert.equal(await (await fetch(`${w.base}/api/jobs/${id}/files`)).text(), 'tgz');
});

// An ended job with kept files, as the sweep finds it: its row and its file.
const keptJob = async (w, days, repo = 't/repo') => {
  const id = (await w.submit()).json.id;
  w.q.db.prepare("UPDATE jobs SET state = 'done', attempt = 1, exit = 0, files = 1, ended = ?, repo = ? WHERE id = ?").run(w.T - days * 86_400_000, repo, id);
  fs.writeFileSync(path.join(w.data, 'files', `${id}.tar.gz`), 'tgz');
  fs.writeFileSync(path.join(w.data, 'logs', `${id}-1.log`), 'its log');
  return id;
};
const keptNow = async (w, ids) => Promise.all(ids.map(async (id) => [(await w.job(id)).files, (await fetch(`${w.base}/api/jobs/${id}/files`)).status]));

test('config.keptFiles: the files of jobs that ended longer ago go once a day; job, log, a marked one and other repos stay', async (t) => {
  const said = [];
  const w = await world(t, { log: (l) => said.push(l) });
  const swept = () => said.filter((l) => /^kept files: /.test(l));
  const ids = [await keptJob(w, 15), await keptJob(w, 13), await keptJob(w, 15), await keptJob(w, 15, 'else/where')];
  const all = [[true, 200], [true, 200], [true, 200], [true, 200]];
  // Nothing set: nothing goes.
  w.q.tick();
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual([await keptNow(w, ids), swept()], [all, []]);
  assert.equal((await w.api('POST', `/api/jobs/${ids[2]}/files`, { keep: true })).status, 401);
  assert.deepEqual((await w.api('POST', `/api/jobs/${ids[2]}/files`, { keep: true }, 'agents')).json, { id: ids[2], keep: true });
  w.config.keptFiles = { days: 14, repos: ['t/repo'] };
  w.q.tick();
  await w.until(() => swept().length === 1);
  assert.deepEqual(await keptNow(w, ids), [[false, 404], ...all.slice(1)]);
  assert.match(swept()[0], /^kept files: 1 went, 0\.00 GB \(their jobs ended over 14 days ago\)$/);
  assert.equal((await w.job(ids[0])).state, 'done');
  assert.equal(await (await fetch(`${w.base}/api/jobs/${ids[0]}/log`)).text(), 'its log');
  assert.equal((await w.api('POST', `/api/jobs/${ids[0]}/files`, { keep: true }, 'agents')).status, 409); // gone is gone
  // The same day: no second turn. The mark off, two days later: it goes, and the one that is old by then.
  w.q.tick();
  await w.api('POST', `/api/jobs/${ids[2]}/files`, { keep: false }, 'agents');
  w.T += 2 * 86_400_000;
  w.q.tick();
  await w.until(() => swept().length === 2);
  assert.deepEqual(await keptNow(w, ids), [[false, 404], [false, 404], [false, 404], [true, 200]]);
  // One that cannot be taken away (a folder stands there) holds up no other.
  const [stuck, next] = [await keptJob(w, 16), await keptJob(w, 15)];
  const f = path.join(w.data, 'files', `${stuck}.tar.gz`);
  fs.rmSync(f);
  fs.mkdirSync(f);
  w.T += 86_400_000;
  w.q.tick();
  await w.until(() => swept().length === 3);
  assert.deepEqual([(await w.job(stuck)).files, (await w.job(next)).files], [true, false]);
  assert.ok(said.some((l) => l.startsWith(`kept files of job ${stuck} did not go`)), said.join('\n'));
});

// A file that comes in pieces: one lost on the way is sent again, never the ones before it.
test('kept files in pieces: the server says how much it has, and is given the rest only', async (t) => {
  const w = await world(t);
  await w.on('m1');
  let id = (await w.submit()).json.id;
  await w.claim('m1');
  let attempt = 1;
  const put = async (at, of, body) => {
    const r = await fetch(`${w.base}/api/jobs/${id}/files?machine=m1&attempt=${attempt}&at=${at}&of=${of}`, { method: 'PUT', headers: { 'x-jobq-token': TOK.m1 }, body: Buffer.from(body) });
    return [r.status, (await r.json()).have];
  };
  assert.deepEqual(await put(0, 9, 'abc'), [200, 3]);
  assert.equal((await w.job(id)).files, false); // not whole yet
  assert.deepEqual(await put(3, 9, 'def'), [200, 6]);
  assert.deepEqual(await put(3, 9, 'def'), [200, 6]); // its answer was lost, so it comes again: not taken twice
  assert.deepEqual(await put(8, 9, 'i'), [200, 6]); // a gap is not taken either
  assert.deepEqual(await put(6, 9, 'ghi'), [200, 9]);
  assert.deepEqual(await put(6, 9, 'ghi'), [200, 9]); // the last one's answer was lost: all is here, nothing starts again
  assert.equal(await (await fetch(`${w.base}/api/jobs/${id}/files`)).text(), 'abcdefghi');
  assert.equal((await put(-1, 9, 'x'))[0], 400);
  assert.equal((await put(0, 2 ** 31, 'x'))[0], 413);
  const here = () => fs.readdirSync(path.join(w.data, 'files'));
  assert.deepEqual(here(), [`${id}.tar.gz`]);
  // Its next attempt brings files of its own.
  await w.done('m1', id, 1, { lost: true });
  await w.claim('m1');
  attempt = 2;
  assert.equal((await w.job(id)).files, false);
  assert.deepEqual(await put(0, 6, 'uvw'), [200, 3]);
  assert.deepEqual(await put(3, 6, 'xyz'), [200, 6]);
  assert.equal(await (await fetch(`${w.base}/api/jobs/${id}/files`)).text(), 'uvwxyz');
  await w.done('m1', id, 2);
  // One its worker gave up on goes with its report.
  const whole = id;
  id = (await w.submit()).json.id;
  await w.claim('m1');
  attempt = 1;
  await put(0, 9, 'abc');
  assert.deepEqual(here(), [`${whole}.tar.gz`, `${id}-1.part`]);
  await w.done('m1', id, 1);
  assert.deepEqual(here(), [`${whole}.tar.gz`]);
});

// 50 callers wait for their jobs, as 50 `jobq submit --wait` do. The queue is planned once for all.
test('however many ask for a place, the queue is planned once until it changes', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push((await w.submit({ key: `k${i}`, cores: 8 })).json.id); // one at a time
  // Each plan reads when every lane last started: counted at the database.
  let plans = 0;
  const { db } = w.q;
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => (/^SELECT priority, lane, MAX\(started\)/.test(sql) && plans++, prepare(sql));
  const ask = () => Promise.all(Array.from({ length: 50 }, (_, i) => w.job(ids[i % ids.length])));
  const first = await ask();
  assert.ok(first.every((j) => j.place), JSON.stringify(first[0]));
  await w.api('GET', '/api/state'); // the page reads the same one
  assert.ok(plans <= 1, `${plans} plans for 50 askers and the page`);
  // A beat with nothing new changes no plan; a change of the queue is in the very next answer.
  plans = 0;
  await w.beat('m1');
  await ask();
  assert.equal(plans, 0);
  await w.api('POST', `/api/jobs/${ids.at(-1)}/front`, {});
  const [last, was] = [await w.job(ids.at(-1)), await w.job(ids[0])];
  assert.ok(last.place.start < was.place.start, `${last.place.start} ${was.place.start}`);
  assert.equal(plans, 1);
  // A new job has its place in its own answer, though somebody asked just before.
  const late = (await w.submit({ key: 'late', cores: 8 })).json;
  assert.ok(late.place?.start > was.place.start, JSON.stringify(late.place));
  await ask();
  plans = 0;
  // Nothing changed, but time went on.
  w.T += 3 * SEC;
  await ask();
  assert.equal(plans, 1);
});

// Its command has ended, its kept files are still on their way: it holds nothing any more.
test('an ended run gives its cores, its CPUs and its browser place back at once, not when its files are up', async (t) => {
  const w = await world(t); // m1: 8 cores, one browser place
  await w.on('m1');
  const a = (await w.submit({ kind: 'spec', needs: ['browser'], cores: 8, max: 5 })).json.id;
  const b = (await w.submit({ lane: 'other', kind: 'spec', needs: ['browser'], cores: 8 })).json.id;
  assert.equal((await w.claim('m1')).json.id, a);
  await w.beat('m1', [{ id: a, attempt: 1, cpus: '0-7' }]);
  assert.equal((await w.claim('m1')).status, 204); // no room
  w.T += 2 * MIN;
  await w.beat('m1', [{ id: a, attempt: 1, over: true }]);
  const s = (await w.api('GET', '/api/state')).json;
  const m1 = s.machines.find((m) => m.name === 'm1');
  assert.deepEqual([m1.cores, m1.browsers, m1.setsOverlap, s.running[0].cpus], [0, 0, false, null]);
  assert.equal((await w.claim('m1')).json.id, b);
  await w.beat('m1', [{ id: a, attempt: 1, over: true }, { id: b, attempt: 1, cpus: '0-7' }]);
  assert.equal((await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').setsOverlap, false);
  // A slow upload is not its command's time: past --max nothing stops it, and its history has 2 min.
  w.T += 10 * MIN;
  await w.beat('m1', [{ id: a, attempt: 1, over: true }, { id: b, attempt: 1, cpus: '0-7' }]);
  w.q.tick();
  assert.equal((await w.job(a)).state, 'running');
  assert.equal((await w.done('m1', a, 1)).json.state, 'done');
  assert.equal(w.q.db.prepare('SELECT ms FROM history WHERE job = ?').get(a).ms, 2 * MIN);
});

test('state: machines, running, queued with places, recent', async (t) => {
  const w = await world(t);
  await w.on('m1');
  await w.submit({ cores: 8 });
  await w.claim('m1');
  await w.submit({ lane: 'x', cores: 8 });
  const s = (await w.api('GET', '/api/state')).json;
  assert.deepEqual(s.machines.map((m) => [m.name, m.on, m.online]), [['m1', true, true], ['m2', false, false]]);
  assert.equal(s.running.length, 1);
  assert.equal(s.queued[0].place.machine, 'm1');
  assert.ok(!JSON.stringify(s).includes(TOK.m1));
});

test('a cancel during the push: the claim gives nothing, the job is cancelled, its run is dead', async (t) => {
  const w = await world(t);
  // m1's repo holds every push until the test lets it go.
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  w.m1bare();
  fs.writeFileSync(path.join(w.m1repo, 'hooks', 'pre-receive'), `#!/bin/sh\nwhile [ ! -e "${go}" ]; do sleep 0.1; done\n`, { mode: 0o755 });
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const claiming = w.claim('m1');
  while ((await w.job(id)).state !== 'preparing') await new Promise((r) => setTimeout(r, 50));
  assert.equal((await w.api('POST', `/api/jobs/${id}/cancel`, undefined, 'agents')).json.state, 'stopping');
  fs.writeFileSync(go, '');
  assert.equal((await claiming).status, 204);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.reason], ['cancelled', 'cancelled']);
  assert.equal(w.q.db.prepare('SELECT alive FROM runs WHERE job = ?').get(id).alive, 0);
});

// ---- the review of #2

test('a push longer than 90 s: the job is not lost meanwhile, and runs once it is pushed', async (t) => {
  const w = await world(t);
  const release = w.holdPush();
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const claiming = w.claim('m1');
  await w.until(async () => (await w.job(id)).state === 'preparing');
  w.T += 91 * SEC;
  w.q.tick();
  assert.equal((await w.job(id)).state, 'preparing');
  release();
  assert.equal((await claiming).json.id, id);
  assert.equal((await w.job(id)).state, 'running');
});

test('a slow push and a beat without it: the preparing run keeps its port block', async (t) => {
  const w = await world(t);
  const release = w.holdPush();
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const claiming = w.claim('m1');
  await w.until(async () => (await w.job(id)).state === 'preparing');
  w.T += 31 * SEC;
  await w.beat('m1', []);
  assert.equal(w.q.db.prepare('SELECT alive FROM runs WHERE job = ?').get(id).alive, 1);
  release();
  assert.equal((await claiming).json.port, 20000);
  assert.equal((await w.job(id)).state, 'running');
});

test('back-to-back claims count the cores claimed since the last busy reading', async (t) => {
  const w = await world(t);
  await w.on('m1');
  await w.beat('m1', [], { busy: 6 }); // 6 of m1's 8 threads busy outside the queue; loadMax 8
  await w.submit({ cores: 2 });
  await w.submit({ lane: 'b', cores: 2 });
  assert.equal((await w.claim('m1')).status, 200);
  assert.equal((await w.claim('m1')).status, 204); // 6 busy + 2 claimed since the reading + 2 > 8
  // A reading taken after the claim already holds it: 6 + 2 fits again once the machine quiets.
  w.T += 5 * SEC;
  const first = w.q.db.prepare("SELECT id FROM jobs WHERE state = 'running'").get().id;
  await w.beat('m1', [{ id: first, attempt: 1 }], { busy: 4 });
  assert.equal((await w.claim('m1')).status, 200); // 4 + 2 <= 8 (the claimed job is in the 4)
});

// #449: a beat's settings file: its name and fingerprint, while the machine is there; anything else is none.
test("a machine's settings file is what its last beat says, and nothing once it is silent or sends none (#449)", async (t) => {
  const w = await world(t);
  await w.on('m1');
  const has = async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').settings;
  const good = { file: 'job-env.sh', sha: '62c027e7' };
  assert.equal(await has(), null); // a worker before #449
  await w.beat('m1', [], { settings: { ...good, text: 'export A=1' } });
  assert.deepEqual(await has(), good);
  w.T += 10 * MIN;
  assert.equal(await has(), null);
  for (const settings of [undefined, null, 'x', {}, { file: '<b>', sha: good.sha }, { file: 'a', sha: 'x' }]) {
    await w.beat('m1', [], { settings: good });
    assert.deepEqual(await has(), good);
    assert.equal((await w.beat('m1', [], { settings })).status, 200);
    assert.equal(await has(), null);
  }
});

// #446: a Mac's own word on 29 December 2026, minute by minute (its log: critical at each of these).
const CRITICAL = [37, 38, 39, 41, 43, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74]; // 19:37 to 20:14
test('a machine that says it is short of memory gets no new job until five minutes without that word; what runs stays (#446)', async (t) => {
  const said = [];
  const w = await world(t, { log: (x) => said.push(x) });
  await w.on('m1');
  const running = (await w.submit({ cores: 2 })).json.id;
  const c = (await w.claim('m1')).json;
  const jobs = [{ id: running, attempt: c.attempt }];
  const waits = (await w.submit({ lane: 'b', cores: 2 })).json.id;
  // Between two critical looks a Mac said 2 (warning): that opens nothing.
  const start = w.T;
  const refused = [];
  for (let m = 30; m < 79; m++) {
    w.T = start + m * MIN;
    const b = await w.beat('m1', jobs, { vitals: { memPressure: CRITICAL.includes(m) ? 4 : 2 } });
    assert.deepEqual(b.json.stop, []); // its running job goes on
    if (m < 37) continue; // before: it takes jobs (the claim below would)
    assert.equal((await w.claim('m1')).status, 204, `19:${m}`);
    refused.push(m);
  }
  assert.equal(refused.length, 42); // 19:37 to 20:18
  const { place, state } = await w.job(waits);
  assert.deepEqual([state, place.why[0].kind, place.start], ['queued', 'memory', start + 79 * MIN]);
  const m1 = (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1');
  assert.equal(m1.shortUntil, start + 79 * MIN);
  // A restarted server knows it too, before any beat.
  await w.stop();
  await w.start();
  assert.equal((await w.claim('m1')).status, 204);
  w.T = start + 79 * MIN; // 20:19
  await w.beat('m1', jobs, { vitals: { memPressure: 2 } });
  assert.equal((await w.claim('m1')).json.id, waits);
  assert.equal((await w.job(running)).state, 'running');
  const lines = said.filter((x) => /memory/.test(x));
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[0], /^\d{4}-\d\d-\d\d \d\d:\d\d m1 is short of memory: takes no new job$/);
  assert.match(lines[1], /^\d{4}-\d\d-\d\d \d\d:\d\d m1 has memory again after 42 min: takes jobs$/);
});

test('a machine whose worker cannot run jobs is left out of the plan, its waiting jobs say why, and its next beat without it puts it back (#180)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const why = 'no csc.exe in C:\\W\\Microsoft.NET (.NET Framework 4): plain Windows runs need it to build winjob';
  await w.beat('m1', [], { cannot: why });
  const id = (await w.submit({ cores: 2 })).json.id;
  assert.equal((await w.api('POST', '/api/claim', { machine: 'm1', cannot: why }, 'm1')).status, 204); // its claims say it too, as a beat would
  const m1 = async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1');
  assert.deepEqual([(await m1()).cannot, (await m1()).pushFailing], [why, false]); // its own reason, not a push's
  w.q.tick();
  const place = (await w.job(id)).place;
  assert.equal(place.why.find((x) => x.machine === 'm1')?.state, `cannot run jobs: ${why}`, JSON.stringify(place)); // a waiting row names it
  await w.beat('m1', [], { cannot: 'x'.repeat(500) });
  assert.equal((await m1()).cannot.length, 200); // a reason, not a log
  await w.beat('m1');
  assert.equal((await m1()).cannot, null);
  assert.equal((await w.claim('m1')).json.id, id);
});

// #197: a machine heard from no more says nothing now; its last reason is not its state.
test('an offline machine has no cannot in the state: its last beat\'s reason is not what it says now (#197)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  await w.beat('m1', [], { cannot: 'no csc' });
  const m1 = async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1');
  assert.deepEqual([(await m1()).online, (await m1()).cannot], [true, 'no csc']);
  w.T += 31_000; // silent past ONLINE
  assert.deepEqual([(await m1()).online, (await m1()).cannot], [false, null]);
  await w.beat('m1', [], { cannot: 'no csc' }); // back, still unable: said again
  assert.equal((await m1()).cannot, 'no csc');
});

// #180 review: the server may not have heard the reason yet (it restarted, or the last beat was from a
// worker that could run jobs): a claim carries it too, and a claim that says it gets no job, a repeat
// of an earlier request included.
test('a claim that says its worker cannot run jobs gets none, a repeat of a granted one included; the reason is the machine\'s at once (#180)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  await w.beat('m1');
  const id = (await w.submit({ cores: 2 })).json.id;
  const claim = (request, cannot) => w.api('POST', '/api/claim', { machine: 'm1', request, repos: w.m1repos.replace(/\\/g, '/'), ...(cannot ? { cannot } : {}) }, 'm1');
  assert.equal((await claim('req-cannot-0001', 'no csc')).status, 204);
  assert.equal((await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').cannot, 'no csc');
  assert.equal((await w.job(id)).state, 'queued');
  assert.equal((await claim('req-cannot-0002')).json.id, id); // a claim without it puts the machine back
  assert.equal((await claim('req-cannot-0002', 'no csc')).status, 204); // its reply lost, asked again by a worker that cannot
});

test('a machine whose pushes keep failing is left out for 5 minutes; the job goes elsewhere', async (t) => {
  const w = await world(t, { m1Push: 'jobq-no-such-transport://' });
  await w.on('m1', 'm2');
  const id = (await w.submit({ cores: 2 })).json.id;
  for (let i = 0; i < 3; i++) assert.equal((await w.claim('m1')).status, 503);
  assert.equal((await w.claim('m1')).status, 204);
  assert.equal((await w.claim('m2')).json.id, id);
  assert.ok((await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').pushFailing);
  w.T += 5 * MIN + SEC;
  await w.beat('m1');
  assert.ok(!(await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').pushFailing);
});

test('off --now never stops a mobile build or a pinned job either', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const mob = (await w.submit({ lane: 'apps', kind: 'mobile', cores: 2 })).json.id;
  const pin = (await w.probe('m1', { kind: 'unit', lane: 'p', cores: 2 })).json.id;
  const free = (await w.submit({ lane: 'f', cores: 2 })).json.id;
  for (let i = 0; i < 3; i++) await w.claim('m1');
  await w.api('POST', '/api/machines/m1/off?now=1');
  assert.deepEqual([(await w.job(mob)).state, (await w.job(pin)).state, (await w.job(free)).state], ['running', 'running', 'stopping']);
});

test('mobile and pinned jobs are never requeued when their machine goes silent', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const mob = (await w.submit({ lane: 'apps', kind: 'mobile', cores: 2 })).json.id;
  const pin = (await w.probe('m1', { kind: 'unit', lane: 'p', cores: 2 })).json.id;
  await w.claim('m1');
  await w.claim('m1');
  w.T += 91 * SEC;
  w.q.tick();
  assert.deepEqual([(await w.job(mob)).state, (await w.job(pin)).state], ['lost', 'lost']);
});

test('off --now during a push: requeued once the push ends', async (t) => {
  const w = await world(t);
  const release = w.holdPush();
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const claiming = w.claim('m1');
  await w.until(async () => (await w.job(id)).state === 'preparing');
  await w.api('POST', '/api/machines/m1/off?now=1');
  release();
  assert.equal((await claiming).status, 204);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.machine], ['queued', null]);
});

test('history skips CI holds; an exclusive job\'s cap is the whole budget', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const h = (await w.api('POST', '/api/ci/hold', { runner: 'tower' }, 'ci1')).json.id;
  await w.claim('m1');
  await w.done('m1', h, 1);
  assert.equal(w.q.db.prepare('SELECT COUNT(*) n FROM history').get().n, 0);
  await w.submit({ kind: 'measure', exclusive: true, max: 30 });
  const c = (await w.claim('m1')).json;
  assert.deepEqual([c.exclusive, c.cost, c.cap], [true, 8, 8]);
});

test('history: recover repeated Playwright steps from the recorded command (#110)', async (t) => {
  const w = await world(t);
  const step = 'npx playwright test a.spec.ts';
  const cmd = step + ' && ' + step;
  // The old exact key and fallback both discarded the second invocation.
  w.q.db.prepare('INSERT INTO history (shape, fallback, kind, machine, ms, at, cmd, sha, exit) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('playwright a.spec.ts', 'playwright files=1', 'spec', 'm1', 8 * MIN, w.T - MIN, cmd, w.sha, 0);
  await w.on('m1');
  const twice = (await w.submit({ kind: 'spec', cmd })).json.place;
  assert.deepEqual([twice.source, twice.ms], ['history, recorded', 8 * MIN]);
  const single = (await w.submit({ kind: 'spec', cmd: step, minutes: 4 })).json.place;
  assert.deepEqual([single.source, single.ms], ['estimate', 4 * MIN]);
});

test('history: a family with no runs of its own is priced from its steps\' times in other runs (#139)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const check = 'npx vp check';
  const unit = 'npx vp test src/a';
  // Three runs of check then unit, each step timed by the run's trace: 2 min and 1 min, inside 10 min runs.
  for (let i = 0; i < 3; i++) {
    const id = (await w.submit({ cmd: `${check} && ${unit}` })).json.id;
    await w.claim('m1');
    w.T += 10 * MIN;
    const list = [{ key: check, start: 0, ms: 2 * MIN, exit: 0, n: 1 }, { key: unit, start: 2 * MIN, ms: MIN, exit: 0, n: 1 }];
    await w.done('m1', id, 1, { peak: 1, steps: { v: 1, truncated: false, list } });
  }
  const place = (await w.submit({ cmd: `${unit} && ${check}`, minutes: 30 })).json.place;
  // Its steps' 3 min, and the machine's start-up once (#251): the 7 min of each run outside its steps.
  assert.deepEqual([place.source, place.ms], ['steps, recorded', 10 * MIN]);
});

test('history keeps every finished run: its job, command, commit and exit; only a run that passed prices its shape (#69)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = (await w.submit({ cmd: 'npx vp test src/a' })).json.id;
  await w.claim('m1');
  // A row from before #69, with no job, command, commit or exit: a run that passed, so it still counts.
  const { shape } = w.q.db.prepare('SELECT shape FROM jobs WHERE id = ?').get(a);
  w.q.db.prepare('INSERT INTO history (shape, kind, machine, ms, peak, at) VALUES (?,?,?,?,?,?)').run(shape, 'unit', 'm1', 3 * MIN, 1, w.T - 9 * MIN);
  w.T += 3 * MIN;
  await w.done('m1', a, 1, { peak: 1, cpuS: 90.5, waits: { io: 0.25, memory: 7, gpu: 40, gpu_max: 99, loop: 0.3, loop_max: -1, other: 1 } });
  const b = (await w.submit({ cmd: 'npx vp test src/a' })).json.id;
  await w.claim('m1');
  w.T += 30 * MIN;
  assert.equal((await w.done('m1', b, 1, { exit: 1, peak: 2, cpuS: 'many' })).json.state, 'failed');
  const rows = w.q.db.prepare('SELECT job, cmd, sha, exit, ms, peak, cpu_s, waits FROM history ORDER BY rowid').all().map((x) => ({ ...x }));
  assert.deepEqual(rows, [
    { job: null, cmd: null, sha: null, exit: null, ms: 3 * MIN, peak: 1, cpu_s: null, waits: null },
    { job: a, cmd: 'npx vp test src/a', sha: w.sha, exit: 0, ms: 3 * MIN, peak: 1, cpu_s: 90.5, waits: '{"io":0.25,"gpu":40,"gpu_max":99,"loop":0.3}' }, // #401: a share past 1, a level below 0 and a name it does not know are not kept
    { job: b, cmd: 'npx vp test src/a', sha: w.sha, exit: 1, ms: 30 * MIN, peak: 2, cpu_s: null, waits: null }, // not a number: not kept
  ]);
  // The failed run is kept, but does not price the shape: it may have stopped early or hung.
  const d = (await w.submit({ cmd: 'npx vp test src/a' })).json;
  assert.deepEqual([d.place.source, d.place.ms, d.place.runs], ['history, old', 3 * MIN, 2]); // one old row, one recorded: too few recorded
});

test('a ci token cannot cancel another runner\'s hold; worker tokens act only as their machine', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const h = (await w.api('POST', '/api/ci/hold', { runner: 'tower' }, 'ci1')).json.id;
  assert.equal((await w.api('POST', `/api/jobs/${h}/cancel`, undefined, 'ci2')).status, 403);
  await w.claim('m1');
  assert.equal((await w.api('POST', '/api/claim', { machine: 'm1' }, 'm2')).status, 403);
  assert.equal((await w.api('POST', `/api/jobs/${h}/done`, { machine: 'm1', attempt: 1, exit: 0 }, 'm2')).status, 403);
});

test('agent keys may not start with ci-', async (t) => {
  const w = await world(t);
  assert.match((await w.submit({ key: 'ci-tower' })).json.error, /key/);
});

test('the open switches want a JSON request (no plain form posts)', async (t) => {
  const w = await world(t);
  const r = await fetch(`${w.base}/api/machines/m1/on`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'x=1' });
  assert.equal(r.status, 415);
  assert.equal((await w.api('GET', '/api/state')).json.machines[0].on, false);
});

test('a repeated claim gets the same claim: while its push runs, after it, after a server restart', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = (await w.submit()).json.id;
  const b = (await w.submit({ lane: 'other' })).json.id;
  assert.equal((await w.claim('m1', 'short')).status, 400);
  const release = w.holdPush();
  const first = w.claim('m1', 'req-0000001');
  await w.until(async () => (await w.job(a)).state === 'preparing');
  const again = w.claim('m1', 'req-0000001'); // the reply was slow: the worker tries again
  release();
  const [r1, r2] = await Promise.all([first, again]);
  assert.deepEqual([r1.status, r2.status], [200, 200]);
  assert.deepEqual(r2.json, r1.json);
  assert.deepEqual([r1.json.id, r1.json.attempt], [a, 1]);
  assert.equal((await w.job(b)).state, 'queued'); // one claim, not two
  assert.deepEqual((await w.claim('m1', 'req-0000001')).json, r1.json);
  await w.stop();
  await w.start();
  assert.deepEqual((await w.claim('m1', 'req-0000001')).json, r1.json);
  assert.equal((await w.claim('m1', 'req-0000002')).json.id, b);
  // Once the run is over, the old request has no claim to give back.
  await w.api('POST', `/api/jobs/${a}/cancel`, {}, 'agents');
  await w.done('m1', a, 1, { exit: 143 });
  assert.equal((await w.claim('m1', 'req-0000001')).status, 204);
});

test('a server stopped during a push: the job goes back to the queue, its run is dead', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit({ kind: 'gate' })).json.id; // even a never-twice job: it never started
  assert.equal((await w.claim('m1')).json.attempt, 1);
  await w.stop();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(w.data, 'jobq.db'));
  db.prepare("UPDATE jobs SET state = 'preparing' WHERE id = ?").run(id); // as it was mid-push
  db.close();
  await w.start();
  const j = await w.job(id);
  assert.deepEqual([j.state, j.machine], ['queued', null]);
  assert.equal((await w.claim('m1')).json.attempt, 2);
  const dead = (await w.beat('m1', [{ id, attempt: 1 }])).json.stop;
  assert.deepEqual(dead.map((s) => s.attempt), [1]);
});

test('git(): a timed-out push returns even when its ssh outlives git; ssh gets connect and alive timeouts', { timeout: 30_000 }, async (t) => {
  const { git } = await import('../server.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-ssh-'));
  const args = path.join(dir, 'args').replace(/\\/g, '/');
  // A hung ssh: it holds git's stderr and is not killed with git (Windows kills no children).
  fs.writeFileSync(path.join(dir, 'ssh'), `#!/bin/sh\necho "$@" > "${args}"\nsleep 8\n`, { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = dir + path.delimiter + PATH;
  t.after(() => {
    process.env.PATH = PATH;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  });
  const started = Date.now();
  const r = await git(['-C', dir, 'ls-remote', 'fakehost:repo.git'], 1500);
  assert.notEqual(r.code, 0);
  assert.ok(Date.now() - started < 6000, `returned after ${Date.now() - started} ms`);
  const ssh = fs.readFileSync(args, 'utf8');
  for (const o of ['BatchMode=yes', 'ConnectTimeout=10', 'ServerAliveInterval=15', 'ServerAliveCountMax=4']) assert.match(ssh, new RegExp(`-o ${o}\\b`));
});

// ---- #87 PR C: lane is gone; one way in, jobq submit
test('no lane holds (#87): /api/holds is gone, a config with a hold token or kinds is refused, a hold left waiting is cancelled at the start and never claimed', async (t) => {
  const w = await world(t);
  await w.on('m1');
  assert.equal((await w.api('POST', '/api/holds', { cls: 'spec', cmd: 'x', pid: 4242, start: '1' }, 'agents')).status, 404);
  assert.equal((await w.api('DELETE', '/api/holds/1', undefined, 'agents')).status, 404);
  // The config: a hold token or a kinds list (lane holds' kinds) says what to remove.
  const cfg = (o) => {
    const f = path.join(w.dir, `c${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(f, JSON.stringify({ machines: [{ name: 'm1', os: 'linux', budget: 4 }], tokens: [{ name: 'agents', role: 'submit' }], ...o }));
    return f;
  };
  assert.equal(loadConfig(cfg({})).tokens.length, 1);
  assert.throws(() => loadConfig(cfg({ tokens: [{ name: 'h1', role: 'hold', machine: 'm1' }] })), /^Error: token h1: role hold: lane is gone \(#87\): remove the token, and its value in tokens\.json$/);
  assert.deepEqual(loadConfig(cfg({ keptFiles: { days: 14, repos: ['o/r'] } })).keptFiles, { days: 14, repos: ['o/r'] });
  for (const keptFiles of [null, {}, { days: 0 }, { days: '14' }, { days: 14, repos: [] }, { days: 14, repos: ['r'] }, { days: 14, repo: ['o/r'] }]) assert.throws(() => loadConfig(cfg({ keptFiles })), /^Error: keptFiles: /);
  assert.throws(() => loadConfig(cfg({ kinds: [] })), /^Error: kinds: lane is gone \(#87\), and these were its holds' kinds: remove it$/);
  // Holds a server before PR C took: a waiting one is cancelled at the next start, and never claimed;
  // one that ended stays as it was.
  const waiting = (await w.submit({ cmd: 'echo waiting' })).json.id;
  const ended = (await w.submit({ cmd: 'echo ended' })).json.id;
  const mark = w.q.db.prepare("UPDATE jobs SET hold = 1, lane_pid = 4242, lane_start = '1', pin = 'm1' WHERE id = ?");
  mark.run(waiting);
  mark.run(ended);
  w.q.db.prepare("UPDATE jobs SET state = 'done', exit = 0, ended = ? WHERE id = ?").run(w.T, ended);
  await w.stop();
  await w.start();
  await w.beat('m1');
  const j = await w.job(waiting);
  assert.deepEqual([j.state, j.reason], ['cancelled', 'a lane hold: lane is gone (#87): jobq submit runs work now']);
  assert.equal((await w.job(ended)).state, 'done');
  assert.equal((await w.claim('m1')).status, 204);
});

test('every machine holds a run 5 min old at what it used + 2 (#32: no holdUsed); the beat names no cores', async (t) => {
  const w = await world(t);
  await w.on('m2');
  const big = (await w.submit({ cores: 8 })).json.id;
  const next = (await w.submit({ cores: 4 })).json.id;
  assert.equal((await w.claim('m2')).json.id, big);
  let b;
  for (let i = 0; i < 6; i++) {
    b = (await w.beat('m2', [{ id: big, attempt: 1, cpu: 1.4 }])).json;
    w.T += 46 * SEC;
  }
  assert.equal('cores' in b, false); // no lane entries to write (#32)
  assert.equal((await w.claim('m2')).status, 204); // 4 min 36 s: still its cost, 8
  w.T += 30 * SEC;
  await w.beat('m2', [{ id: big, attempt: 1, cpu: 1.4 }]); // ceil(1.4) + 2 = 4
  assert.equal((await w.claim('m2')).json.id, next); // 4 + 4 <= 8
});

test('exclusive: no overbook beside a running exclusive job: the server tells the planner which runs are (#46)', async (t) => {
  const w = await world(t);
  w.config.machines[0].overbook = { after: 180, cores: 6 };
  await w.on('m1');
  const vitals = { threads: 32 };
  const ex = (await w.submit({ kind: 'measure', exclusive: true, max: 30 })).json.id;
  await w.beat('m1', [], { vitals });
  assert.equal((await w.claim('m1')).json.id, ex);
  await w.submit({ kind: 'build', cores: 8 });
  for (let i = 0; i < 5; i++) (w.T += 46 * SEC), await w.beat('m1', [{ id: ex, attempt: 1 }], { vitals }); // 230 s waited
  assert.equal((await w.claim('m1')).status, 204); // the same wait overbooks beside any other job (below)
});

test('exclusive: the drain\'s bound is kept from its first plan, over later plans and a restart; a run that fills it says so (#385)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const old = (await w.submit({ cores: 4, minutes: 20 })).json.id;
  assert.equal((await w.claim('m1')).json.id, old);
  const T0 = w.T;
  const ex = (await w.submit({ lane: 'perf', kind: 'measure', exclusive: true, max: 30, minutes: 10 })).json.id;
  assert.equal((await w.claim('m1')).status, 204); // the drain begins: its bound is old's planned end
  const row = async (id) => { const s = (await w.api('GET', '/api/state')).json; return [...s.running, ...s.queued].find((j) => j.id === id); };
  const until = T0 + 20 * MIN;
  assert.deepEqual((await row(ex)).drains, { m1: { since: T0, until } });
  w.T += 5 * MIN;
  const fill = (await w.submit({ lane: 'x', cores: 2, minutes: 15 })).json.id;
  await w.beat('m1', [{ id: old, attempt: 1 }]);
  assert.equal((await w.claim('m1')).json.id, fill);
  assert.deepEqual((await row(fill)).fills, { id: ex, by: until, end: until });
  assert.deepEqual((await row(ex)).place.why.find((x) => x.kind === 'drain'), { machine: 'm1', kind: 'drain', by: until, ids: [fill] });
  await w.stop();
  await w.start();
  // Both run on past the bound: the exclusive job's start moves out, the bound does not.
  for (const m of [14, 7]) {
    w.T += m * MIN;
    await w.beat('m1', [{ id: old, attempt: 1 }, { id: fill, attempt: 1 }]);
  }
  await w.submit({ lane: 'y', cores: 1, minutes: 0.5 });
  assert.ok((await row(ex)).place.start > w.T + 30 * SEC, 'it would fit before the start as planned now');
  assert.equal((await w.claim('m1')).status, 204);
  assert.deepEqual((await row(ex)).drains, { m1: { since: T0, until } });
  await w.done('m1', old, 1);
  await w.done('m1', fill, 1);
  await w.beat('m1', []);
  assert.equal((await w.claim('m1')).json.id, ex);
});

test('overbook: a job started over the budget is capped at the cores it got, as lane caps it (#13 N5)', async (t) => {
  const w = await world(t);
  w.config.machines[0].overbook = { after: 180, cores: 6 };
  await w.on('m1');
  const vitals = { threads: 32 };
  const first = (await w.submit({ cores: 8 })).json.id;
  await w.beat('m1', [], { vitals });
  assert.equal((await w.claim('m1')).json.id, first);
  const big = (await w.submit({ kind: 'build', cores: 8 })).json.id;
  await w.beat('m1', [{ id: first, attempt: 1 }], { vitals });
  assert.equal((await w.claim('m1')).status, 204); // m1's 8 cores are taken
  for (let i = 0; i < 4; i++) (w.T += 46 * SEC), await w.beat('m1', [{ id: first, attempt: 1 }], { vitals }); // 184 s waited
  const c = (await w.claim('m1')).json;
  // 8 + 6 - 8 = 6 free: it starts on 6, capped at 6 (not a build's 8).
  assert.deepEqual([c.id, c.cost, c.cap], [big, 6, 6]);
  // #282: its history row says it was overbooked (its peak is its cap's, not its need); the other's not.
  await w.done('m1', first, 1, { peak: 8 });
  await w.done('m1', big, 1, { peak: 6 });
  const row = (id) => w.q.db.prepare('SELECT overbooked FROM history WHERE job = ?').get(id).overbooked;
  assert.deepEqual([row(first), row(big)], [null, 1]);
});

// #282: the estimator reads a history row's overbooked: five runs of a command that the overbook cut
// price no cores, and the next one takes its submitter's estimate.
test('runs the overbook cut price no cores: the next of their command takes its own estimate (#282)', async (t) => {
  const w = await world(t);
  const cmd = 'npx vp test cut';
  const add = w.q.db.prepare('INSERT INTO history (shape, kind, machine, ms, peak, at, job, cmd, sha, exit, overbooked) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  for (let i = 0; i < 5; i++) add.run('vp test cut', 'unit', 'm1', MIN, 2, w.T - MIN + i, 900 + i, cmd, w.sha, 0, 1);
  await w.on('m1');
  const id = (await w.submit({ kind: 'unit', cmd, cores: 3 })).json.id;
  assert.equal((await w.claim('m1')).json.id, id);
  assert.equal((await w.job(id)).cores_source, 'estimate');
});


// #268: a machine whose runs have CPU sets says in its beat how they are cut; the overbook then takes
// no CPU another set holds, counted from each run's set as its beats give it (10 CPUs here, more than
// its cap: a run from before). 10 of m1's 12 are held: no overbook on the 2 left (it would share 4).
// With 18 there are 8 free: it overbooks on its 6 (#282: under sets only at its full cost).
test('CPU sets: the overbook never takes CPUs another run\'s set holds; the beat says how sets are cut (#268)', async (t) => {
  const w = await world(t);
  w.config.machines[0].overbook = { after: 180, cores: 6 };
  await w.on('m1');
  const vitals = { threads: 32, setCpus: 12 };
  const first = (await w.submit({ cores: 8 })).json.id;
  await w.beat('m1', [], { vitals });
  assert.equal((await w.claim('m1')).json.id, first);
  const big = (await w.submit({ kind: 'build', cores: 6 })).json.id;
  const run = [{ id: first, attempt: 1, cpus: '0-9' }];
  for (let i = 0; i < 5; i++) (w.T += 46 * SEC), await w.beat('m1', run, { vitals }); // 230 s waited
  assert.equal((await w.claim('m1')).status, 204);
  const why = (await w.api('GET', '/api/state')).json.queued.find((j) => j.id === big).place.why;
  assert.deepEqual(why.find((x) => x.kind === 'cpus'), { machine: 'm1', cores: 6, kind: 'cpus', needs: 6, free: 2, until: why.find((x) => x.kind === 'cores').until }, JSON.stringify(why));
  await w.beat('m1', run, { vitals: { ...vitals, setCpus: 18 } });
  const c = (await w.claim('m1')).json;
  assert.deepEqual([c.id, c.cost, c.cap], [big, 6, 6]);
  // #282: at its full cost nothing was cut: sized as usual, and its history row is not overbooked.
  assert.equal((await w.job(big)).cores_source, 'estimate');
  await w.done('m1', big, 1, { peak: 6 });
  assert.equal(w.q.db.prepare('SELECT overbooked FROM history WHERE job = ?').get(big).overbooked, null);
});

// #268: a running CI hold has no set (it runs outside jobq's processes): it takes no CPUs.
test('CPU sets: a running CI hold takes no CPUs: a job after it gets the free ones (#268)', async (t) => {
  const w = await world(t, { m1Budget: 16 });
  await w.on('m1');
  const vitals = { threads: 4, setCpus: 4 };
  await w.beat('m1', [], { vitals });
  const hold = (await w.api('POST', '/api/ci/hold', { runner: 'tower', repo: 'site', job: 'build' }, 'ci1')).json.id;
  assert.equal((await w.claim('m1')).json.id, hold);
  await w.beat('m1', [{ id: hold, attempt: 1 }], { vitals });
  const id = (await w.submit({ cores: 2 })).json.id; // the load's room: 6 + 2 of 8
  const c = await w.claim('m1');
  assert.equal(c.json?.id, id, JSON.stringify((await w.api('GET', '/api/state')).json.queued.find((j) => j.id === id)?.place));
});

// #268: a job's cap is what it reserved. #396: that is never more than its ask, whatever other jobs of
// its kind (7 here) or its own runs on more cores (big, 7 of 8) peaked at.
test('sizes: a job never reserves more than it asked for, and its cap is its reservation (#268, #396)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const runs = async (cmd, n, peak) => {
    for (let i = 0; i < n; i++) {
      const id = (await w.submit({ kind: 'build', cmd, cores: 8 })).json.id;
      assert.equal((await w.claim('m1')).json.id, id);
      await w.done('m1', id, 1, { peak });
    }
  };
  await runs('npx playwright test e2e/big.spec.ts', 5, 7);
  await runs('npx playwright test e2e/small.spec.ts', 5, 2);
  for (const [spec, want, from] of [['small', 2, 'history, recorded'], ['big', 4, 'estimate, asked 4, used all 4 in 5 of 5 runs']]) {
    const id = (await w.submit({ kind: 'build', cmd: `npx playwright test e2e/${spec}.spec.ts`, cores: 4 })).json.id;
    const c = (await w.claim('m1')).json;
    const j = await w.job(id);
    assert.deepEqual([c.id, c.cost, c.cap, j.reserved, j.cores_source], [id, want, want, want, from]);
    await w.done('m1', id, 1, { peak: want });
  }
});


// ---- sizes (#66): the submitter's estimate is required; history, once there, replaces it
test('sizes: a submit without --cores or --minutes is refused, saying both are the submitter\'s estimate (#66)', async (t) => {
  const w = await world(t);
  const msg = 'cores and minutes: both are required, your own estimate of the job\'s peak cores and its minutes';
  assert.deepEqual([(await w.submit({ cores: undefined })).status, (await w.submit({ cores: undefined })).json.error], [400, msg]);
  assert.equal((await w.submit({ minutes: undefined })).json.error, msg);
  assert.equal((await w.submit({ cores: 0, minutes: 5 })).json.error, msg);
  assert.equal((await w.submit({ cores: 2, minutes: 5 })).status, 201);
});

test('sizes: with no history the estimate is used, never the kind cost; with history the estimate is kept but not used (#66)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const spec = 'npx playwright test e2e/a.spec.ts --workers=1';
  const one = (await w.submit({ kind: 'spec', cmd: spec, cores: 2, minutes: 3 })).json.id;
  const c = (await w.claim('m1')).json;
  assert.deepEqual([c.id, c.cost, c.cap], [one, 2, 2]); // not the spec cost, nor a cap raised to it
  let j = await w.job(one);
  assert.deepEqual([j.cores, j.minutes, j.reserved, j.est_ms, j.cores_source, j.time_source], [2, 3, 2, 3 * MIN, 'estimate', 'estimate']);
  // It ends: the actual peak and run time stay beside the estimate and what was used.
  w.T += 4 * MIN;
  await w.done('m1', one, 1, { peak: 1.5 });
  j = await w.job(one);
  assert.deepEqual([j.state, j.peak, j.ended - j.started], ['done', 1.5, 4 * MIN]);
  // Five runs of one shape: its history replaces the next one's estimate, which is still kept.
  const cmd = 'npx vp test src/a';
  for (let i = 0; i < 5; i++) {
    const id = (await w.submit({ cmd, cores: 4, minutes: 5 })).json.id;
    assert.equal((await w.claim('m1')).json.id, id);
    w.T += 2 * MIN;
    await w.done('m1', id, 1, { peak: 1 });
  }
  const h = (await w.submit({ cmd, cores: 8, minutes: 60 })).json.id;
  assert.equal((await w.claim('m1')).json.cost, 1);
  j = await w.job(h);
  assert.deepEqual([j.cores, j.minutes, j.reserved, j.est_ms, j.cores_source, j.time_source], [8, 60, 1, 2 * MIN, 'history, recorded', 'history, recorded']);
});

// ---- job pairs (#47)
test('pairs: refused at submit: no such job, a hold, a first that already failed, a probe beside --same-machine, a machine that cannot run it', async (t) => {
  const w = await world(t);
  await w.on('m1', 'm2');
  assert.equal((await w.submit({ after: 999 })).json.error, 'after: no job #999');
  assert.equal((await w.submit({ same: 'x' })).json.error, 'same-machine: a job id');
  const bad = (await w.probe('m2', { kind: 'unit', cmd: 'false' })).json.id; // a first may be pinned
  assert.equal((await w.claim('m2')).json.id, bad);
  await w.done('m2', bad, 1, { exit: 2 });
  assert.equal((await w.submit({ after: bad })).json.error, `after: #${bad} failed (exit 2)`);
  assert.equal((await w.submit({ same: bad })).json.error, `same-machine: #${bad} failed (exit 2)`);
  const good = (await w.probe('m2', { kind: 'unit', cmd: 'build' })).json.id;
  assert.equal((await w.claim('m2')).json.id, good);
  await w.done('m2', good, 1);
  assert.equal((await w.probe('m1', { kind: 'unit', same: good })).json.error, 'machine probe: its machine is named: not with --same-machine or --exclusive');
  assert.equal((await w.submit({ same: good, needs: ['gh-push'] })).json.error, `same-machine: #${good} ran on the m2, which has no gh-push (not logged in to GitHub)`);
  assert.equal((await w.submit({ same: good, os: 'mac' })).json.error, `same-machine: #${good} ran on the m2, which is not mac`);
  const ci = (await w.api('POST', '/api/ci/hold', { runner: 'tower' }, 'ci1')).json.id;
  assert.equal((await w.submit({ after: ci })).json.error, `after: #${ci} is a CI hold: its machine is its caller's`);
  // Its own key would replace the job it follows: refused, not a pair that cancels itself.
  const keyed = (await w.submit({ cmd: 'build', key: 'bugs:main' })).json.id;
  assert.equal((await w.submit({ after: keyed, key: 'bugs:main' })).json.error, `key: #${keyed} has it too: this job would replace the one it follows; give it a key of its own`);
  assert.equal((await w.submit({ same: keyed, key: 'bugs:main' })).status, 400);
  assert.equal((await w.submit({ after: keyed, key: 'bugs:main:test' })).status, 201);
  const fine = await w.submit({ same: good, after: good });
  assert.equal(fine.status, 201, fine.text);
  const j = await w.job(fine.json.id);
  assert.deepEqual([j.after, j.same], [good, good]);
});

test('pairs: the follower waits for its first, then runs on its machine; the claim names the pair, the beat keeps it while one waits', async (t) => {
  const w = await world(t);
  await w.on('m1', 'm2');
  const a = (await w.probe('m2', { kind: 'unit', cmd: 'build' })).json.id;
  const c = (await w.claim('m2')).json;
  assert.deepEqual([c.id, c.pair], [a, a]); // every run gets its pair folder: a follower may come later
  const f = (await w.submit({ cmd: 'test', after: a, same: a })).json;
  assert.equal(f.place.reason, undefined);
  assert.equal(f.place.machine, 'm2');
  assert.ok(f.place.start > w.T);
  assert.equal((await w.claim('m1')).status, 204); // m1 is free, but it is m2's
  assert.equal((await w.claim('m2')).status, 204); // not before its first ends
  assert.deepEqual((await w.beat('m2', [{ id: a, attempt: 1 }])).json.pairs, [a]);
  assert.deepEqual((await w.beat('m1')).json.pairs, []);
  await w.done('m2', a, 1);
  const c2 = (await w.claim('m2')).json;
  assert.deepEqual([c2.id, c2.pair], [f.id, a]);
  assert.deepEqual((await w.beat('m2', [{ id: f.id, attempt: 1 }])).json.pairs, [a]);
  await w.done('m2', f.id, 1);
  assert.deepEqual((await w.beat('m2')).json.pairs, []);
});

test('pairs: a first superseded while it runs takes its followers with it once it stops (#61)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = (await w.submit({ cmd: 'build', key: 'bugs:main' })).json.id;
  assert.equal((await w.claim('m1')).json.id, a);
  const f = (await w.submit({ cmd: 'test', after: a, same: a, key: 'bugs:main:test' })).json.id;
  const b = (await w.submit({ cmd: 'build', key: 'bugs:main' })).json.id;
  const beat = await w.beat('m1', [{ id: a, attempt: 1 }]);
  assert.deepEqual(beat.json.stop.map((s) => s.id), [a]);
  assert.equal((await w.job(f)).state, 'queued'); // its first still runs
  await w.done('m1', a, 1, { exit: 143 });
  w.q.tick();
  assert.deepEqual([(await w.job(f)).state, (await w.job(f)).reason], ['cancelled', `#${a} was superseded by #${b}`]);
});

test('pairs: --after and --same-machine naming two jobs: it runs on the one\'s machine once the other is done, and either failing cancels it (#61)', async (t) => {
  const w = await world(t);
  await w.on('m1', 'm2');
  const x = (await w.probe('m1', { kind: 'unit', cmd: 'build x' })).json.id;
  const y = (await w.probe('m2', { kind: 'unit', cmd: 'build y' })).json.id;
  const f = (await w.submit({ cmd: 'test', after: x, same: y })).json.id;
  assert.equal((await w.claim('m2')).json.id, y);
  await w.done('m2', y, 1);
  assert.equal((await w.claim('m2')).status, 204); // its machine, but x is not done
  assert.equal((await w.claim('m1')).json.id, x);
  assert.equal((await w.claim('m1')).status, 204); // x's machine is not its machine
  await w.done('m1', x, 1);
  assert.equal((await w.claim('m2')).json.id, f);
  // Either first failing cancels it.
  const p = (await w.probe('m1', { kind: 'unit', cmd: 'build p' })).json.id;
  const q = (await w.probe('m2', { kind: 'unit', cmd: 'build q' })).json.id;
  const g = (await w.submit({ cmd: 'test', after: p, same: q })).json.id;
  assert.equal((await w.claim('m2')).json.id, q);
  await w.done('m2', q, 1, { exit: 1 });
  w.q.tick();
  assert.deepEqual([(await w.job(g)).state, (await w.job(g)).reason], ['cancelled', `#${q} failed (exit 1)`]);
});

test('pairs: a follower whose key a job up its chain has is refused, not only its direct first\'s (#61)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = (await w.submit({ cmd: 'build', key: 'bugs:main' })).json.id;
  const b = (await w.submit({ cmd: 'test', after: a, same: a, key: 'bugs:main:test' })).json.id;
  const c = await w.submit({ cmd: 'report', after: b, key: 'bugs:main' });
  assert.equal(c.json.error, `key: #${a} has it too: this job would replace the one it follows; give it a key of its own`);
  const d = await w.submit({ cmd: 'report', same: b, key: 'bugs:main' });
  assert.equal(d.status, 400);
  assert.equal((await w.submit({ cmd: 'report', after: b, key: 'bugs:main:report' })).status, 201);
  // Once that job is done, its key replaces nothing.
  assert.equal((await w.claim('m1')).json.id, a);
  await w.done('m1', a, 1);
  assert.equal((await w.submit({ cmd: 'report', after: b, key: 'bugs:main' })).status, 201);
});

test('pairs: a first that fails, is cancelled or superseded cancels what waits on it, down a chain', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = (await w.submit({ cmd: 'build' })).json.id;
  const b = (await w.submit({ cmd: 'test one', after: a })).json.id;
  const c = (await w.submit({ cmd: 'test two', same: b })).json.id;
  assert.equal((await w.claim('m1')).json.id, a);
  await w.done('m1', a, 1, { exit: 1 });
  w.q.tick();
  assert.deepEqual([(await w.job(b)).state, (await w.job(b)).reason], ['cancelled', `#${a} failed (exit 1)`]);
  assert.deepEqual([(await w.job(c)).state, (await w.job(c)).reason], ['cancelled', `#${b} was cancelled`]);
  const k = (await w.submit({ cmd: 'build', key: 'k' })).json.id;
  const kf = (await w.submit({ cmd: 'test', after: k })).json.id;
  const k2 = (await w.submit({ cmd: 'build', key: 'k' })).json.id;
  w.q.tick();
  assert.deepEqual([(await w.job(kf)).state, (await w.job(kf)).reason], ['cancelled', `#${k} was superseded by #${k2}`]);
  const p = (await w.submit({ cmd: 'build' })).json.id;
  const pf = (await w.submit({ cmd: 'test', same: p })).json.id;
  await w.api('POST', `/api/jobs/${p}/cancel`, {}, 'agents');
  assert.equal((await w.claim('m1')).json?.id, k2); // not pf: a claim settles the cascade first
  assert.deepEqual([(await w.job(pf)).state, (await w.job(pf)).reason], ['cancelled', `#${p} was cancelled`]);
});

test('pairs: --after-end starts once its first has ended, red, cancelled or green, before a normal job that waits for the same cores (#393)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const gate = (o) => w.submit({ kind: 'gate', cmd: 'tools/gate/land.sh', priority: 'high', cores: 4, ...o });
  for (const how of ['red', 'cancelled', 'green']) {
    const a = (await gate({})).json.id;
    assert.equal((await w.claim('m1')).json.id, a);
    const other = (await w.submit({ cmd: 'npx playwright test', cores: 8 })).json.id;
    const f = (await gate({ afterEnd: a })).json;
    assert.equal(f.place.machine, 'm1');
    assert.ok(f.place.start > w.T); // planned from the first's end, not now
    assert.equal((await w.claim('m1')).status, 204); // cores are free beside its first, and it waits
    if (how === 'cancelled') await w.api('POST', `/api/jobs/${a}/cancel`, {}, 'agents');
    await w.done('m1', a, 1, { exit: { red: 1, cancelled: 143, green: 0 }[how] });
    w.q.tick();
    assert.equal((await w.job(a)).state, { red: 'failed', cancelled: 'cancelled', green: 'done' }[how]);
    assert.equal((await w.claim('m1')).json?.id, f.id, how);
    await w.done('m1', f.id, 1);
    assert.equal((await w.claim('m1')).json?.id, other);
    await w.done('m1', other, 1);
  }
});

test('pairs: --after-end may name a job that already failed, even with its key; not with --after, nor its --same-machine job (#393)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = (await w.submit({ cmd: 'gate', key: 'land' })).json.id;
  assert.equal((await w.submit({ cmd: 'gate', key: 'land', afterEnd: a })).status, 400); // it would replace the one it waits for
  assert.equal((await w.claim('m1')).json.id, a);
  await w.done('m1', a, 1, { exit: 1 });
  assert.equal((await w.submit({ afterEnd: a, after: a })).json.error, 'after-end: not with --after: one job to follow');
  assert.match((await w.submit({ afterEnd: a, same: a })).json.error, /^after-end: not the --same-machine job/);
  assert.equal((await w.submit({ afterEnd: 999 })).json.error, 'after-end: no job #999');
  const f = await w.submit({ cmd: 'gate', key: 'land', afterEnd: a });
  assert.equal(f.status, 201, f.text);
  assert.equal((await w.claim('m1')).json?.id, f.json.id);
});

test('pairs: --after-end gates in a row never run two at once: one replaced by its key is followed by its replacement, one that never ran by what it waited for (#393)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const gate = async (key, afterEnd) => (await w.submit({ kind: 'gate', cmd: `land.sh ${key}`, priority: 'high', cores: 2, key, afterEnd })).json.id;
  const a = await gate('a');
  assert.equal((await w.claim('m1')).json.id, a);
  const b = await gate('b', a);
  const c = await gate('c', b);
  const b2 = await gate('b', a); // b again, with a longer list
  assert.equal((await w.job(b)).state, 'cancelled');
  assert.equal((await w.job(c)).after, b2);
  const late = await gate('late', b); // names the replaced one
  assert.equal((await w.job(late)).after, b2);
  // The replacement may not follow its own follower, by either's id.
  assert.equal((await w.submit({ key: 'b', afterEnd: c })).status, 400);
  await w.api('POST', `/api/jobs/${late}/cancel`, {}, 'agents');
  // In the plan: a, then b2, then c.
  const place = async (id) => (await w.api('GET', '/api/state')).json.queued.find((j) => j.id === id).place;
  assert.ok((await place(b2)).start > w.T && (await place(c)).start >= (await place(b2)).start + 1);
  assert.equal((await w.claim('m1')).status, 204); // cores are free beside a: neither starts
  await w.done('m1', a, 1);
  assert.equal((await w.claim('m1')).json?.id, b2);
  assert.equal((await w.claim('m1')).status, 204); // c waits for b2
  // b2 replaced while it runs: c follows the new one.
  const b3 = await gate('b', a);
  assert.equal((await w.job(c)).after, b3);
  await w.beat('m1', [{ id: b2, attempt: 1 }]);
  await w.done('m1', b2, 1, { exit: 143 });
  assert.equal((await w.claim('m1')).json?.id, b3);
  assert.equal((await w.claim('m1')).status, 204);
  // d waits for c, which is cancelled before it starts: d waits for b3.
  const d = await gate('d', c);
  await w.api('POST', `/api/jobs/${c}/cancel`, {}, 'agents');
  assert.equal((await w.claim('m1')).status, 204);
  assert.equal((await w.job(d)).after, b3);
  await w.done('m1', b3, 1, { exit: 1 });
  assert.equal((await w.claim('m1')).json?.id, d);
});

test('pairs: a follower whose machine is away waits, saying for how long; it never moves and is never cancelled for it', async (t) => {
  const w = await world(t);
  await w.on('m1', 'm2');
  const a = (await w.probe('m2', { kind: 'unit', cmd: 'build' })).json.id;
  assert.equal((await w.claim('m2')).json.id, a);
  await w.done('m2', a, 1);
  const f = (await w.submit({ cmd: 'test', after: a, same: a })).json.id;
  w.T += 2 * 60 * MIN; // m2 silent since
  await w.beat('m1');
  w.q.tick();
  assert.equal((await w.job(f)).place.reason, 'waits for the m2 (offline 2 h)');
  assert.equal((await w.claim('m1')).status, 204);
  await w.api('POST', '/api/machines/m2/off');
  await w.beat('m2');
  assert.equal((await w.job(f)).place.reason, 'waits for the m2 (off)');
  assert.equal((await w.job(f)).state, 'queued');
  const s = (await w.api('GET', '/api/state')).json;
  assert.equal(s.queued.find((j) => j.id === f).place.reason, 'waits for the m2 (off)');
  assert.deepEqual(s.queued.find((j) => j.id === f).place.why, [{ machine: 'm2', kind: 'away', state: 'off' }]); // the page's words (#123)
});

test('pairs: a follower waiting for a machine the server cannot push to, or one no longer in the config, says so, not "offline" (#61)', async (t) => {
  const w = await world(t);
  await w.on('m1', 'm2');
  const a = (await w.probe('m1', { kind: 'unit', cmd: 'build' })).json.id;
  assert.equal((await w.claim('m1')).json.id, a);
  await w.done('m1', a, 1);
  const f = (await w.submit({ cmd: 'test', after: a, same: a })).json.id;
  w.config.machines.find((m) => m.name === 'm1').push = 'jobq-no-such-transport://';
  for (let i = 0; i < 3; i++) assert.equal((await w.claim('m1')).status, 503);
  await w.beat('m1');
  w.q.tick();
  assert.equal((await w.job(f)).place.reason, 'waits for the m1 (pushes to it fail: tried again in 5 min)');
  // m2 ran a first, then left the config.
  const b = (await w.probe('m2', { kind: 'unit', cmd: 'build' })).json.id;
  assert.equal((await w.claim('m2')).json.id, b);
  await w.done('m2', b, 1);
  const g = (await w.submit({ cmd: 'test', after: b, same: b })).json.id;
  await w.stop();
  w.config.machines = w.config.machines.filter((m) => m.name !== 'm2');
  await w.start();
  assert.equal((await w.job(g)).place.reason, 'waits for the m2 (not in the config)');
});

test('submit: a body naming a machine is refused (400): needs and limits only; a probe names one (#68)', async (t) => {
  const w = await world(t);
  const r = await w.submit({ machine: 'm1' });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /machine: a job names no machine \(#68\)/);
  const p = await w.probe('m1');
  assert.equal(p.status, 201, p.text);
  assert.equal((await w.job(p.json.id)).pin, 'm1');
  assert.equal((await w.probe('m9')).status, 404);
  assert.match((await w.probe('m1', { machine: 'm2' })).json.error, /machine: a job names no machine/);
});

test('a retried lost /done counts one loss and changes nothing, even after a new claim (#124)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const { attempt } = (await w.claim('m1')).json;
  const lost = () => w.done('m1', id, attempt, { lost: true });
  const snapshot = async () => ({
    job: await w.job(id),
    machines: (await w.api('GET', '/api/state')).json.machines,
    runs: w.q.db.prepare('SELECT * FROM runs WHERE job = ? ORDER BY attempt').all(id),
  });
  assert.deepEqual((await lost()).json, { id, state: 'queued' });
  w.T += 1000;
  const before = await snapshot();
  const retry = await lost();
  const j = await w.job(id);
  assert.deepEqual([j.state, j.machine, j.losses], ['queued', null, 1]);
  assert.deepEqual(retry.json, { id, state: 'queued', stale: false, already: true });
  assert.deepEqual(await snapshot(), before);
  assert.equal((await w.done('m2', id, attempt, { lost: true })).status, 409);

  const next = (await w.claim('m1')).json;
  assert.equal(next.attempt, attempt + 1);
  w.T += 1000;
  const claimed = await snapshot();
  assert.deepEqual((await lost()).json, { id, state: 'running', stale: true, already: true });
  assert.deepEqual(await snapshot(), claimed);
  assert.equal((await w.done('m1', id, next.attempt, { lost: true })).json.state, 'failed');
});

test('a missed beat is not a /done report: the first result still counts (#124)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const { attempt } = (await w.claim('m1')).json;
  w.T += 31_000; // past CLAIM_GRACE
  await w.beat('m1', []);
  assert.equal((await w.job(id)).state, 'queued');
  assert.deepEqual((await w.done('m1', id, attempt)).json, { id, state: 'done' });
});

// #444: a job whose machine's browser folder lacked its browser tested nothing: it goes once to another
// machine, and says which one had none.
const NO_BROWSER = { exit: 1, noBrowser: 'chromium_headless_shell-1248' };
const browserRun = async (w, m, id) => {
  const c = (await w.claim(m)).json;
  assert.equal(c?.id, id);
  return w.done(m, id, c.attempt, NO_BROWSER);
};
test('a job that found no browser goes once to another machine, and names the first one (#444)', async (t) => {
  const w = await world(t);
  w.config.machines[1].push = 'file://';
  await w.on('m1');
  await w.beat('m2', [], { github: { state: 'ok' } });
  await w.api('POST', '/api/machines/m2/on');
  const id = (await w.submit({ kind: 'spec', needs: ['browser'] })).json.id;
  assert.equal((await browserRun(w, 'm1', id)).json.state, 'queued');
  let j = await w.job(id);
  assert.deepEqual([j.state, j.machine, j.reason], ['queued', null, 'the m1 had no chromium_headless_shell-1248: it goes to another machine']);
  assert.equal(w.q.db.prepare('SELECT COUNT(*) n FROM history WHERE job = ?').get(id).n, 0); // no length of its command
  await w.beat('m1');
  assert.equal((await w.claim('m1')).json, null, 'the machine without its browser does not get it again');
  const c = (await w.claim('m2')).json;
  assert.deepEqual([c.id, c.attempt], [id, 2]);
  assert.equal((await w.job(id)).reason, 'again: the m1 had no browser for it');
  // The second machine has none either: red, and never a third run.
  assert.equal((await w.done('m2', id, 2, NO_BROWSER)).json.state, 'failed');
  j = await w.job(id);
  assert.deepEqual([j.state, j.exit, j.machine, j.reason], ['failed', 1, 'm2', 'the m2 had no chromium_headless_shell-1248, and before it the m1 had no browser for it']);
});

test('a job that found no browser ends red where it may not or cannot go elsewhere, and says why (#444)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const ends = async (o, words) => {
    const id = (await (o.pin ? w.probe('m1', { kind: 'spec', needs: ['browser'] }) : w.submit({ kind: 'spec', needs: ['browser'], ...o }))).json.id;
    assert.equal((await browserRun(w, 'm1', id)).json.state, 'failed');
    assert.equal((await w.job(id)).reason, `the m1 had no chromium_headless_shell-1248${words}`);
    await w.beat('m1');
  };
  await ends({}, '; no other machine that is on can run it'); // m2 is off
  await w.on('m2');
  await ends({ pin: true }, ''); // a probe names its machine
  await ends({ kind: 'gate' }, ''); // a landing never runs twice
  // A test that failed with a browser, and a job that never said it needs one, keep their own red.
  for (const [needs, done] of [[['browser'], { exit: 1 }], [[], NO_BROWSER], [['browser'], { ...NO_BROWSER, noBrowser: 'a/../b' }]]) {
    const id = (await w.submit({ needs })).json.id;
    const c = (await w.claim('m1')).json;
    assert.equal((await w.done('m1', id, c.attempt, done)).json.state, 'failed');
    assert.equal((await w.job(id)).reason, null);
    await w.beat('m1');
  }
});

// #96: a beat built while the worker's lost report was on its way still lists the run. Once the
// server has that report, the beat must not bring the job back as running: no one runs it.
test('a run its worker reported lost is not revived by a beat that still lists it', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const c = (await w.claim('m1')).json;
  assert.equal((await w.done('m1', id, c.attempt, { lost: true })).json.state, 'queued');
  const b = (await w.beat('m1', [{ id, attempt: c.attempt }])).json; // sent before the report's reply came back
  const j = await w.job(id);
  assert.deepEqual([j.state, j.machine, j.losses], ['queued', null, 1]);
  assert.equal(w.q.db.prepare('SELECT alive FROM runs WHERE job = ? AND attempt = ?').get(id, c.attempt).alive, 0); // the run stays ended
  assert.deepEqual([b.acked, b.stop], [{ [`${id}:${c.attempt}`]: 0 }, []]); // its log is acked; nothing to stop
});

// #126: a reported run is final for every attempt. An older attempt's reported run, still listed
// by a beat built before its report's reply, is not revived (no port taken, no stop): only acked.
test('a reported run of an older attempt is not revived by a beat that still lists it', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const c1 = (await w.claim('m1')).json;
  assert.equal((await w.done('m1', id, c1.attempt, { lost: true })).json.state, 'queued');
  const c2 = (await w.claim('m1')).json;
  assert.equal(c2.attempt, c1.attempt + 1);
  const b = (await w.beat('m1', [{ id, attempt: c1.attempt }, { id, attempt: c2.attempt }])).json;
  const alive = (a) => w.q.db.prepare('SELECT alive FROM runs WHERE job = ? AND attempt = ?').get(id, a).alive;
  assert.deepEqual([alive(c1.attempt), alive(c2.attempt)], [0, 1]);
  assert.deepEqual(b.stop, []);
  assert.ok(Object.hasOwn(b.acked, `${id}:${c1.attempt}`));
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt], ['running', c2.attempt]);
});

// #122 review: only a run its worker reported is final. A push slower than CLAIM_GRACE and a beat
// built before the claim's reply: that beat lacks the run, which is taken as gone. The next beat
// lists it: the run is live, so it and its job are taken back.
test('a live run one beat missed (a slow push) is taken back when its worker lists it', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const c = (await w.claim('m1')).json;
  w.T += 31_000; // past CLAIM_GRACE since the claim
  await w.beat('m1', []); // built before the claim's reply came back
  assert.equal((await w.job(id)).state, 'queued'); // taken as gone
  const b = (await w.beat('m1', [{ id, attempt: c.attempt }])).json;
  const j = await w.job(id);
  assert.deepEqual([j.state, j.machine, j.attempt, j.losses], ['running', 'm1', c.attempt, 0]); // its loss undone too (#126)
  assert.equal(w.q.db.prepare('SELECT alive FROM runs WHERE job = ? AND attempt = ?').get(id, c.attempt).alive, 1);
  assert.deepEqual(b.stop, []);
});

// #48: a run's slot, as its worker's beats give it (its name, and the commit it last ran; null for a new
// slot), on the job and kept once it ends; a new attempt starts with none. Anything else is not taken.
test('a run\'s slot from its beats is on the job; a new attempt clears it (#48)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit({ cores: 2 })).json.id;
  assert.equal((await w.claim('m1')).json.id, id);
  const slotOf = async () => ((j) => [j.slot, j.slot_last])(await w.job(id));
  await w.beat('m1', [{ id, attempt: 1, slot: 's2', slotLast: w.sha }]);
  assert.deepEqual(await slotOf(), ['s2', w.sha]);
  for (const bad of [{ slot: '../s1', slotLast: null }, { slot: 's1', slotLast: 'abc' }, { slot: 's1', slotLast: 7 }, { slot: 3, slotLast: null }]) {
    await w.beat('m1', [{ id, attempt: 1, ...bad }]);
    assert.deepEqual(await slotOf(), ['s2', w.sha], JSON.stringify(bad));
  }
  await w.beat('m1', [{ id, attempt: 1 }]); // a beat that says nothing of it keeps it
  assert.deepEqual(await slotOf(), ['s2', w.sha]);
  assert.equal((await w.done('m1', id, 1, { lost: true })).json.state, 'queued'); // its worker restarted
  assert.equal((await w.claim('m1')).json.attempt, 2);
  assert.deepEqual(await slotOf(), [null, null]); // the new attempt has no slot yet
  await w.beat('m1', [{ id, attempt: 2, slot: 's3', slotLast: null }]);
  await w.done('m1', id, 2, { exit: 0 });
  assert.deepEqual(await slotOf(), ['s3', null]);
});

// #253: each run's CPU set, as its worker's beats give it, on the job; a machine whose sets share a
// CPU says so. A text that is not a CPU list is not taken.
test('a run\'s CPU set from its beats is on the job, and the machine says when sets overlap (#253)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = (await w.submit({ cores: 2 })).json.id;
  const b = (await w.submit({ lane: 'other', cores: 2 })).json.id;
  for (const id of [a, b]) assert.equal((await w.claim('m1')).json.id, id);
  const sets = async () => {
    const s = (await w.api('GET', '/api/state')).json;
    return [s.running.map((j) => j.cpus), s.machines.find((m) => m.name === 'm1').setsOverlap];
  };
  await w.beat('m1', [{ id: a, attempt: 1, cpus: '0-1' }, { id: b, attempt: 1, cpus: '2,3' }]);
  assert.deepEqual(await sets(), [['0-1', '2,3'], false]);
  assert.deepEqual((await w.api('GET', '/api/state')).json.running.map((j) => j.sharesWith), [[], []]); // #268
  await w.beat('m1', [{ id: a, attempt: 1, cpus: '0-1' }, { id: b, attempt: 1, cpus: '1-2' }]);
  assert.deepEqual(await sets(), [['0-1', '1-2'], true]);
  // #268: each running row names the runs its set shares CPUs with, and which.
  const rows = (await w.api('GET', '/api/state')).json.running;
  assert.deepEqual(rows.map((j) => j.sharesWith), [[{ id: b, cpus: '1' }], [{ id: a, cpus: '1' }]]);
  await w.beat('m1', [{ id: a, attempt: 1, cpus: '0-1' }, { id: b, attempt: 1, cpus: 'all of them' }]);
  assert.deepEqual(await sets(), [['0-1', '1-2'], true]);
});

// #260, #299: a run's CPU wait, from its beats and then its report, is kept on the job and in its
// history row: some (stall), full and the quota's throttled share. However much five runs of a shape
// waited, the next claim is sized by their peaks. A share outside 0..1 is not taken.
test('a run\'s CPU wait is kept, full and throttled too, and sizes nothing (#260, #299)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const cmd = 'npx playwright test e2e/a.spec.ts';
  let id;
  for (let i = 0; i < 5; i++) {
    id = (await w.submit({ kind: 'unit', cmd, cores: 4, key: `a-${i}` })).json.id;
    assert.equal((await w.claim('m1')).json.id, id);
    await w.beat('m1', [{ id, attempt: 1, stall: 0.4, full: 0.05, throttled: 0.02, shared: false }]);
    const j = await w.job(id);
    assert.deepEqual([j.stall, j.stall_full, j.cpu_throttled, j.shared], [0.4, 0.05, 0.02, 0]);
    await w.beat('m1', [{ id, attempt: 1, stall: 2, full: 2, shared: false }]);
    assert.deepEqual([(await w.job(id)).stall, (await w.job(id)).stall_full], [0.4, 0.05]);
    await w.done('m1', id, 1, { peak: 4, stall: 0.56, full: 0.3, throttled: 0.4, shared: false });
  }
  assert.deepEqual([(await w.job(id)).stall, (await w.job(id)).stall_full], [0.56, 0.3]);
  assert.deepEqual({ ...w.q.db.prepare('SELECT stall, stall_full, cpu_throttled FROM history WHERE job = ?').get(id) }, { stall: 0.56, stall_full: 0.3, cpu_throttled: 0.4 });
  const next = (await w.submit({ kind: 'unit', cmd, cores: 8, key: 'a-next' })).json.id; // an ask with room (#396)
  const c = (await w.claim('m1')).json;
  assert.deepEqual([c.id, c.cap, (await w.job(next)).cores_source], [next, 4, 'history, recorded']);
});

// #317: what a run's CPUs met, from its worker: 'set' (another run's set overlaps its own) is 1, 'unset'
// (a run with no set beside it, a CI hold since #312) is 2, and a worker from before #317 says true for
// either, kept as 1. Anything else is none. Its history row keeps it.
test('a run\'s shared is stored by what it met: 1 for an overlapping set, 2 for a run with no set; true from an older worker is 1 (#317)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  for (const [i, [said, kept]] of [['set', 1], ['unset', 2], [true, 1], [false, 0], ['both', 0], [2, 0]].entries()) {
    const id = (await w.submit({ kind: 'unit', cmd: `npx vp test a${i}.test.ts`, cores: 4, key: `s-${i}` })).json.id;
    assert.equal((await w.claim('m1')).json.id, id);
    await w.beat('m1', [{ id, attempt: 1, stall: 0.4, shared: said }]);
    assert.equal((await w.job(id)).shared, kept, `beat ${JSON.stringify(said)}`);
    await w.done('m1', id, 1, { peak: 1, stall: 0.5, shared: said });
    assert.equal((await w.job(id)).shared, kept, `report ${JSON.stringify(said)}`);
    assert.equal(w.q.db.prepare('SELECT shared FROM history WHERE job = ?').get(id).shared, kept, `history ${JSON.stringify(said)}`);
  }
});

// #324: a run carries its worker's setup, for the paces. A machine's first setup stamps what it ran
// before (no change known); a new one says since when.
test('a worker\'s setup: its first stamps its runs and history; a change says since when; junk is ignored (#324)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const { DatabaseSync } = await import('node:sqlite');
  const rows = (sql) => {
    const db = new DatabaseSync(path.join(w.data, 'jobq.db'), { readOnly: true });
    try { return db.prepare(sql).all().map((r) => Object.values(r).join(' ')); } finally { db.close(); }
  };
  const run = async () => {
    const id = (await w.submit({ cmd: `echo ${w.T}` })).json.id;
    await w.claim('m1');
    w.T += MIN;
    await w.done('m1', id, 1);
    return id;
  };
  const setupOf = async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1');
  const a = await run(); // a worker from before #324: no setup
  await w.beat('m1', [], { setup: 'linux plain 8c 16G; rm -rf /' });
  assert.equal((await setupOf()).setup, null);
  await w.beat('m1', [], { setup: 'win32 docker 32c 64G' });
  assert.deepEqual(rows(`SELECT setup FROM history WHERE job = ${a}`), ['win32 docker 32c 64G']);
  assert.equal((await setupOf()).setupAt, null);
  w.T += MIN;
  const t0 = w.T;
  await w.beat('m1', [], { setup: 'linux systemd wsl 32c 16G' });
  const b = await run();
  assert.deepEqual(rows(`SELECT job, setup FROM history ORDER BY job`), [`${a} win32 docker 32c 64G`, `${b} linux systemd wsl 32c 16G`]);
  assert.deepEqual(rows(`SELECT setup FROM runs WHERE job = ${b}`), ['linux systemd wsl 32c 16G']);
  const m = await setupOf();
  assert.deepEqual([m.setup, m.setupAt], ['linux systemd wsl 32c 16G', t0]);
});

// #341: a gate that falls back to one PR at a time says so; its row and its end count the passes left.
test('a running job\'s `jobq-left:` lines: the row says what is left, its end counts the passes left at their measured pace (#341)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit({ kind: 'gate', cores: 2, minutes: 40 })).json.id;
  await w.claim('m1');
  let size = 0;
  const say = async (text) => {
    const b = Buffer.from(text);
    await w.beat('m1', [{ id, attempt: 1, log: { offset: size, b64: b.toString('base64') } }]);
    size += b.length;
  };
  const row = async () => (await w.api('GET', '/api/state')).json.running.find((j) => j.id === id);
  const t0 = w.T;
  await say('batch red\n');
  assert.equal((await row()).left, null);
  assert.equal((await row()).est_ms, 40 * MIN); // its estimate, as before
  w.T += 46 * MIN;
  await say('\x1b[1mgating\x1b[0m\njobq-left: 3 gating one by one\n');
  let r = await row();
  assert.deepEqual(r.left, { n: 3, text: 'gating one by one' });
  assert.equal(r.est_ms, 46 * MIN + 3 * 40 * MIN); // no pass done yet: its own estimate for one
  assert.match(r.time_source, /^3 left × estimate/);
  w.T += 20 * MIN;
  await say('jobq-left: 2 gating one by one\r\n');
  r = await row();
  assert.equal(r.est_ms, 66 * MIN + 2 * 20 * MIN); // a pass took 20 min
  assert.equal(r.time_source, '2 left × 20 min a pass, as its passes ran');
  assert.equal(w.T - t0, 66 * MIN);
  // Its plan end is the same: a running job ends where its row says.
  const m1 = (await w.api('GET', '/api/state')).json;
  assert.equal(m1.running.find((j) => j.id === id).est_p90, 66 * MIN + 2 * 20 * MIN);
});

// #297: a worker that runs another jobq than the server is never invisible. Its beat says the commit
// its process started with; the server stores it and since when it differs from its own.
test('a worker on another jobq than the server is flagged, since its first such beat; none or junk is unknown; a matching beat clears it (#297)', async (t) => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const w = await world(t, { jobq: A });
  const st = async () => (await w.api('GET', '/api/state')).json;
  const seen = async (name = 'm1') => {
    const m = (await st()).machines.find((x) => x.name === name);
    return [m.jobq, m.jobqSince];
  };
  assert.equal((await st()).jobq, A);
  assert.deepEqual(await seen(), [null, null]); // never beat: nothing to compare
  await w.beat('m1', [], { jobq: A });
  assert.deepEqual(await seen(), [A, null]);
  const t0 = w.T;
  await w.beat('m1', [], { jobq: B });
  w.T += 65 * MIN;
  await w.beat('m1', [], { jobq: B });
  assert.deepEqual(await seen(), [B, t0]); // since its first beat on B, not its last
  await w.beat('m1', [], { jobq: 'B; rm -rf /' });
  assert.deepEqual(await seen(), ['unknown', t0]); // not a commit: unknown, still flagged
  await w.beat('m1'); // a worker from before #297 says nothing
  assert.deepEqual(await seen(), ['unknown', t0]);
  await w.beat('m1', [], { jobq: A });
  assert.deepEqual(await seen(), [A, null]); // the same as the server's again: cleared
  // The server restarts on B: m1, last seen on A, is flagged from the restart, before it beats again;
  // m2 never beat and stays unflagged.
  await w.stop();
  w.T += 5 * MIN;
  const t1 = w.T;
  w.jobq = B;
  await w.start();
  assert.equal((await st()).jobq, B);
  assert.deepEqual(await seen(), [A, t1]);
  assert.deepEqual(await seen('m2'), [null, null]);
  await w.beat('m1', [], { jobq: B });
  assert.deepEqual(await seen(), [B, null]);
});

// #308: a job's stored shape is its submit's rule; its history row takes today's keys from its command.
test('a finished job\'s history row is keyed from its command by today\'s rule, not the shape stored at its submit (#308)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const cmd = 'A=1 npx vp test src/a';
  const id = (await w.submit({ cmd })).json.id;
  w.q.db.prepare("UPDATE jobs SET shape = 'npx vp test src/a', fallback = 'npx vp test files=1' WHERE id = ?").run(id); // as an older rule stored it
  await w.claim('m1');
  await w.done('m1', id, 1);
  assert.deepEqual({ ...w.q.db.prepare('SELECT shape, fallback FROM history WHERE job = ?').get(id) }, { shape: 'A=1 npx vp test src/a', fallback: 'npx vp test files=1' });
});

// #308: a running job's stamp is what its claim used; the plan and its row price it now, as a queued
// job is priced (976: claimed under the old keys at 68 min, it kept planning pc free 5 h early).
test('a running job\'s expected end is priced now by the estimator, not by the stamp its claim left; the stamp stays the record (#308)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const spec = (cmd) => w.submit({ kind: 'spec', needs: ['browser'], cmd, cores: 2, minutes: 10 });
  const a = (await spec('npx playwright test a.spec.ts')).json.id;
  assert.equal((await w.claim('m1')).json.id, a);
  w.q.db.prepare("UPDATE jobs SET est_ms = ?, est_p90 = ?, time_source = 'scaled, old' WHERE id = ?").run(MIN, MIN, a); // as an older rule stamped it
  const b = (await spec('npx playwright test b.spec.ts')).json.id; // m1 has one browser place: b waits for a
  const s = (await w.api('GET', '/api/state')).json;
  const run = s.running.find((j) => j.id === a);
  assert.deepEqual([run.est_ms, run.est_p90, run.time_source], [10 * MIN, 10 * MIN, 'estimate']);
  assert.equal(s.queued.find((j) => j.id === b).place.start, w.T + 10 * MIN);
  assert.deepEqual({ ...w.q.db.prepare('SELECT est_ms, est_p90, time_source FROM jobs WHERE id = ?').get(a) }, { est_ms: MIN, est_p90: MIN, time_source: 'scaled, old' });
});

// #316 item 3: the pace reference is kept in the database. It moves only when its machine is gone from
// the config, or off or silent for 3 days: then to the on, online machine with the most runs, every
// pace rescaled in one step (a stated minute keeps its meaning), on the page and in the log.
test('pace reference (#316): kept; moved only when its machine is gone, or off or silent 3 days; rescaled in one step, shown and logged', async (t) => {
  const said = [];
  const w = await world(t, { log: (m) => said.push(String(m)) });
  const add = w.q.db.prepare('INSERT INTO history (shape, kind, machine, ms, at) VALUES (?,?,?,?,?)');
  for (let i = 0; i < 3; i++) add.run(`x${i}`, 'unit', 'm1', MIN, w.T - 60 * MIN);
  // Three keys both ran: m2 takes 1.5x m1's time (its seed says 2).
  for (let i = 0; i < 3; i++) for (const [m, ms] of [['m1', MIN], ['m2', 1.5 * MIN]]) for (let k = 0; k < 3; k++) add.run(`z${i}`, 'unit', m, ms, w.T - 50 * MIN);
  await w.on('m1', 'm2');
  const state = async () => (await w.api('GET', '/api/state')).json;
  const ref = (s) => { const { machine, scale, was, why } = s.paceRef; return { machine, scale, was, why }; };
  let s = await state();
  assert.deepEqual(ref(s), { machine: 'm1', scale: 1, was: null, why: 'the machine with the most runs' });
  assert.deepEqual(s.machines.map((m) => [m.name, m.pace]), [['m1', { pace: 1, from: 'reference' }], ['m2', { pace: 1.5, from: 'learned', keys: 3, tools: {} }]]);
  // More runs on m2 now: the reference stays where it is.
  for (let i = 0; i < 12; i++) add.run(`y${i}`, 'unit', 'm2', MIN, w.T - 30 * MIN);
  w.T += 2 * MIN;
  assert.equal(ref(await state()).machine, 'm1');
  // m1 off: not yet at 3 days, then past them.
  await w.api('POST', '/api/machines/m1/off');
  w.T += 3 * 24 * 60 * MIN - MIN;
  await w.beat('m1'); // off, still heard from
  await w.beat('m2');
  assert.equal(ref(await state()).machine, 'm1');
  w.T += 2 * MIN;
  await w.beat('m1');
  await w.beat('m2');
  s = await state();
  // m2's pace was 1.5 in the old reference's minutes: it is the scale now, so a stated minute is unchanged.
  assert.deepEqual(ref(s), { machine: 'm2', scale: 1.5, was: 'm1', why: 'm1 off 3 days' });
  assert.deepEqual(s.machines.map((m) => [m.name, m.pace]), [['m1', { pace: 1, from: 'learned', keys: 3, tools: {} }], ['m2', { pace: 1.5, from: 'reference' }]]);
  assert.ok(said.includes("pace reference: m1 → m2 (m1 off 3 days): --minutes = 1.5 × m2's time"), said.join('\n'));
  // Kept across a restart.
  await w.stop();
  await w.start();
  assert.deepEqual(ref(await state()), { machine: 'm2', scale: 1.5, was: 'm1', why: 'm1 off 3 days' });
  // Gone from the config: the next one at once (m1, though off: no other is left).
  await w.stop();
  w.config.machines = w.config.machines.filter((m) => m.name !== 'm2');
  await w.start();
  assert.deepEqual(ref(await state()), { machine: 'm1', scale: 1, was: 'm2', why: 'm2 not in the config' });
});

// #359: the server's event loop stalls 3–10 s; on Windows such a stall let Node's 5 s keep-alive close
// a socket before the request waiting on it was read (ECONNRESET for a waiter). A socket idle longer
// than the longest stall seen still serves its next request.
test('a keep-alive socket idle past the longest stall still serves its next request (#359)', async (t) => {
  const w = await world(t);
  const { port } = w.q.server.address();
  const net = await import('node:net');
  const sock = net.connect(port, '127.0.0.1');
  t.after(() => sock.destroy());
  let got = '';
  sock.on('data', (d) => (got += d));
  const ask = () => sock.write(`GET /api/state HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n`);
  const answers = () => (got.match(/^HTTP\/1\.1 200/gm) ?? []).length;
  const until = async (ok, ms) => { for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise((r) => setTimeout(r, 50)); };
  await new Promise((r) => sock.once('connect', r));
  ask();
  await until(() => answers() === 1, 10_000);
  assert.equal(answers(), 1);
  await new Promise((r) => setTimeout(r, 10_000)); // idle: longer than the stalls in server.log
  assert.ok(!sock.destroyed && sock.readyState === 'open', 'the server closed the idle socket');
  ask();
  await until(() => answers() === 2, 10_000);
  assert.equal(answers(), 2);
});


// #370: a claim keeps the machine the job beat, and the running row shows it.
test('a claim keeps the machine it beat, with its start and end (#370)', async (t) => {
  const w = await world(t);
  await w.on('m1', 'm2');
  const id = (await w.submit({ cores: 4 })).json.id;
  const c = (await w.claim('m1')).status === 200 ? 'm1' : ((await w.claim('m2')).status === 200 ? 'm2' : null);
  assert.ok(c, 'neither machine claimed it');
  const other = c === 'm1' ? 'm2' : 'm1';
  const j = (await w.api('GET', '/api/state')).json.running.find((x) => x.id === id);
  assert.equal(j.beat.machine, other);
  assert.equal(j.beat.start, w.T);
  assert.ok(j.beat.end >= j.beat.onEnds, JSON.stringify(j.beat));
  assert.equal(j.beat.onEnds, j.started + j.est_p90);
});

// #299 (18 Dec): a run's no-set neighbours from its worker (met: ms by job id) are kept with their kinds,
// the longest first, on its job and its history row; junk is dropped.
test('a run\'s no-set neighbours are kept with their kinds and times, on its job and its history row (#299)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit({ kind: 'unit', cmd: 'npx vp test a.test.ts', cores: 4 })).json.id;
  assert.equal((await w.claim('m1')).json.id, id);
  await w.beat('m1', [{ id, attempt: 1, stall: 0.4, shared: 'unset', met: { [id]: 1000, 999999: 30000, x: 5, 3: -1 } }]);
  assert.deepEqual((await w.job(id)).shared_by, [{ id: 999999, kind: null, ms: 30000 }, { id, kind: 'unit', ms: 1000 }]);
  await w.done('m1', id, 1, { peak: 1, stall: 0.5, shared: 'unset', met: { [id]: 121000.4 } });
  assert.deepEqual((await w.job(id)).shared_by, [{ id, kind: 'unit', ms: 121000 }]);
  assert.deepEqual(JSON.parse(w.q.db.prepare('SELECT shared_by FROM history WHERE job = ?').get(id).shared_by), [{ id, kind: 'unit', ms: 121000 }]);
});

// #441: a logon task's programs start below every other one, and so did all the server starts.
test('started below normal priority, as Windows starts a task, the server runs at normal', { skip: process.platform !== 'win32' && 'Windows', timeout: 30_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-prio-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ machines: {}, tokens: {} }));
  const server = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const low = `const os = require('node:os'); os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); const c = require('node:child_process').spawn(process.execPath, ['--no-warnings', ${JSON.stringify(server)}], { stdio: 'inherit' }); console.log('pid ' + c.pid); c.on('exit', () => process.exit()); process.stdin.on('end', () => c.kill()).resume();`;
  const p = spawn(process.execPath, ['-e', low], { env: { ...process.env, JOBQ_DATA: path.join(dir, 'data'), JOBQ_CONFIG: path.join(dir, 'config.json'), JOBQ_LISTEN: '127.0.0.1:0', JOBQ_KEEPER: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const ended = new Promise((r) => p.on('exit', r));
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  while (!/data access/.test(out)) await new Promise((r, no) => (p.exitCode === null ? setTimeout(r, 50) : no(new Error(out))));
  assert.deepEqual([os.getPriority(p.pid), os.getPriority(Number(/pid (\d+)/.exec(out)[1]))], [os.constants.priority.PRIORITY_BELOW_NORMAL, os.constants.priority.PRIORITY_NORMAL]);
  p.stdin.end();
  await ended;
});
