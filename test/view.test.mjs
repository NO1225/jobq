import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as page from '../page.mjs';
import { fake } from './fake-state.mjs';
import { world, MIN } from './world.mjs';

test('view contains shown values and permitted controls, using server time', () => {
  const s = structuredClone(fake);
  s.machines[3].vitals.memUsedPct = null;
  s.running[0].canCancel = false;
  const v = page.view(s);
  assert.equal(v.now, s.now);
  assert.equal(v.running[0].time, '14 m of ~20 m');
  assert.equal(v.running[1].over, true);
  assert.equal(v.running[0].over, false);
  assert.deepEqual(v.running[0].buttons, []);
  assert.deepEqual(v.queued.find(j => j.id === 820).buttons.map(b => b.label), ['Cancel']);
  assert.equal(v.lanes.find(l => l.name === 'ci').button, null);
  assert.deepEqual([v.machines[0].pinned, v.machines[0].likely], ['', '≈7 likely next']); // seven planned there, none bound to it (#49)
  assert.equal(v.machines[0].running, 3);
  assert.deepEqual([v.machines[0].cores, v.machines[0].busy], ['18 of 30 cores held', '21.4 of 30 threads busy']);
  assert.equal(v.machines[3].ram, '–');
  assert.equal(v.running[0].repo, undefined);
  assert.equal(v.running[0].started, undefined);
});

test('/api/view: each tile shows the limits /api/state gives it (#125)', async (t) => {
  const w = await world(t);
  await w.on('m1', 'm2');
  await w.submit({ kind: 'spec', needs: ['browser'], cores: 6 });
  assert.equal((await w.claim('m1')).status, 200);
  const v = await (await fetch(w.base + '/api/view')).json();
  assert.deepEqual(v.machines.map((m) => [m.name, m.cores, m.browsers]), [['m1', '6 of 8 cores held', 'browser 1 of 1'], ['m2', '0 of 8 cores held', 'browser 0 of 1']]);
});

test('view version tracks visible changes, including filters but excluding clock jitter', async t => {
  const w = await world(t);
  const get = query => fetch(w.base + '/api/view?' + query);
  const r = await get('');
  assert.equal(r.status, 200);
  const first = await r.json();
  assert.ok(first.version);
  const since = 'since=' + first.version;
  w.T += 1;
  const same = await get(since);
  assert.equal(same.status, 304);
  assert.equal(await same.text(), '');
  const filtered = await (await get(since + '&lane=rare')).json();
  assert.notEqual(filtered.version, first.version);
  assert.equal(filtered.filters[0].value, 'rare');
  await w.submit({ lane: 'bugs' });
  const changed = await get(since);
  assert.equal(changed.status, 200);
  const next = await changed.json();
  assert.notEqual(next.version, first.version);
  assert.equal(next.queued[0].lane, 'bugs');
});

// #123: the server returns the planner's reasons on each waiting row and the page says them, with
// the exact time; where it will likely run reads as an estimate.
test('/api/view: a waiting spec says its machine\'s browser limit and until when, and where it will likely run', async (t) => {
  const w = await world(t);
  await w.on('m1');
  await w.beat('m2'); // off, its worker up: it offers a browser (#114), so it could run the spec
  const a = (await w.submit({ kind: 'spec', needs: ['browser'], cores: 2 })).json.id;
  assert.equal((await w.claim('m1')).json.id, a);
  const b = (await w.submit({ lane: 'other', kind: 'spec', needs: ['browser'], cores: 2 })).json.id;
  const ja = await w.job(a);
  const hm = (x) => new Date(x).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const row = (await (await fetch(w.base + '/api/view')).json()).queued.find((j) => j.id === b);
  assert.match(row.waits, /^likely the m1, ~in \d+ m, until ~\d\d:\d\d · not now: /);
  assert.ok(row.waits.endsWith(`not now: the m1's browser limit (1 of 1 running) until ~${hm(ja.started + ja.est_p90)}`), row.waits);
  assert.deepEqual(row.elsewhere, [{ machine: 'm2', cores: '–', why: 'the m2 (off)' }]); // #175: a click away
  assert.equal(row.machine, '–');
});

// #128 review (B1): a machine out of the plan (offline, off, pushes failing) is named on a waiting
// job's row whenever it could run the job, with the server's words: no rule hidden.
test('/api/state: a machine that could run a waiting job but is out of the plan is named, with why', async (t) => {
  // (c) no machine is on: each one that could run it says why.
  let w = await world(t);
  let id = (await w.submit()).json.id;
  let place = (await w.api('GET', '/api/state')).json.queued.find((j) => j.id === id).place;
  assert.deepEqual(place.why, [{ machine: 'm1', kind: 'out', state: 'off' }, { machine: 'm2', kind: 'out', state: 'off' }]);
  // No machine is known to push yet (none has spoken): each says what it lacks.
  const push = (await w.submit({ lane: 'push', needs: ['gh-push'] })).json.id;
  assert.deepEqual((await w.api('GET', '/api/state')).json.queued.find((j) => j.id === push).place.why, [{ machine: 'm1', kind: 'lacks', what: 'has no gh-push (not reported)', state: 'off' }, { machine: 'm2', kind: 'lacks', what: 'has no gh-push (not reported)', state: 'off' }]);
  // (d) a job that starts now has no reasons, a machine out of the plan or not.
  await w.on('m1');
  assert.deepEqual((await w.api('GET', '/api/state')).json.queued.find((j) => j.id === id).place.why, []);
  // (e) a machine that is online but switched off is out of the plan too: named, "off".
  await w.on('m2');
  await w.api('POST', '/api/machines/m2/off');
  await w.beat('m2');
  const onOff = (await w.probe('m2', { lane: 'p' })).json.id; // pinned to it
  place = (await w.api('GET', '/api/state')).json.queued.find((j) => j.id === onOff).place;
  assert.deepEqual(place.why, [{ machine: 'm2', kind: 'out', state: 'off' }]);
  // (a) the m1 is full and the m2, which could run it, has gone silent.
  w = await world(t);
  await w.on('m1', 'm2');
  const big = (await w.submit({ cores: 8 })).json.id;
  assert.equal((await w.claim('m1')).json.id, big);
  w.T += 40_000;
  await w.beat('m1', [{ id: big, attempt: 1 }]);
  id = (await w.submit({ lane: 'other' })).json.id;
  place = (await w.api('GET', '/api/state')).json.queued.find((j) => j.id === id).place;
  assert.deepEqual(place.why.map((x) => [x.machine, x.kind, x.state]), [['m1', 'cores', undefined], ['m2', 'out', 'offline 1 min']]);
  const row = (await (await fetch(w.base + '/api/view')).json()).queued.find((j) => j.id === id);
  assert.deepEqual(row.elsewhere, [{ machine: 'm2', cores: '–', why: 'the m2 (offline 1 min)' }], row.waits);
  // A job the m2 cannot run does not name it.
  const push2 = (await w.submit({ lane: 'push', needs: ['gh-push'] })).json.id;
  assert.deepEqual((await w.api('GET', '/api/state')).json.queued.find((j) => j.id === push2).place.why.map((x) => [x.machine, x.kind]), [['m1', 'cores']]);
  // A same-machine follower of the big job can run on the m1 alone: the m2 is not its business.
  const kid = (await w.submit({ lane: 'kid', same: big })).json.id;
  place = (await w.api('GET', '/api/state')).json.queued.find((j) => j.id === kid).place;
  assert.deepEqual(place.why.map((x) => [x.machine, x.kind]), [['m1', 'cores']]);
  // (b) a probe pinned to the m2: only its own machine, and why it is out.
  const probe = (await w.probe('m2', { lane: 'p' })).json.id;
  place = (await w.api('GET', '/api/state')).json.queued.find((j) => j.id === probe).place;
  assert.deepEqual(place.why, [{ machine: 'm2', kind: 'out', state: 'offline 1 min' }]);
});

// #128 re-check (B1'): the m1 is full and the m2, gone silent, has no gh-push. A's same-machine
// follower needs gh-push, so the m2 could never take A: it is not named on A's row.
test('/api/state: a machine out of the plan is not named for a job whose same-machine follower it cannot run', async (t) => {
  const w = await world(t);
  await w.on('m1', 'm2');
  const big = (await w.submit({ cores: 8 })).json.id;
  assert.equal((await w.claim('m1')).json.id, big);
  w.T += 40_000;
  await w.beat('m1', [{ id: big, attempt: 1 }]);
  const a = (await w.submit({ lane: 'a' })).json.id;
  await w.submit({ lane: 'k', same: a, needs: ['gh-push'] });
  const solo = (await w.submit({ lane: 'solo' })).json.id;
  const why = async (id) => (await w.api('GET', '/api/state')).json.queued.find((j) => j.id === id).place.why.map((x) => [x.machine, x.kind, x.state]);
  assert.deepEqual(await why(a), [['m1', 'cores', undefined]]);
  // With no such follower, it is named; #379: and the job planned first on m1, ahead of it.
  assert.deepEqual(await why(solo), [['m1', 'cores', undefined], ['m1', 'ahead', undefined], ['m2', 'out', 'offline 1 min']]);
});

// #114: a tile's capabilities are the server's, gh-push with them: there while its GitHub login can
// push, else why not; one the config takes away says so.
test('/api/view: each tile offers what its worker found and gh-push while its login can push; each lacking one says why', async (t) => {
  const w = await world(t);
  await w.on('m1', 'm2');
  const tile = async (name) => (await (await fetch(w.base + '/api/view')).json()).machines.find((m) => m.name === name).caps;
  let m1 = await tile('m1');
  assert.deepEqual(m1.offers, ['browser', 'gh-push']);
  assert.ok(!m1.lacks.some((l) => l.name === 'gh-push' || l.name === 'browser'), JSON.stringify(m1));
  assert.deepEqual((await tile('m2')).lacks.find((l) => l.name === 'gh-push'), { name: 'gh-push', why: 'not logged in to GitHub' });
  assert.deepEqual(m1.lacks.find((l) => l.name === 'xcode'), { name: 'xcode', why: 'not reported' }); // the stand-in worker checks only browser
  await w.stop();
  w.config.machines[0].never = ['gh-push'];
  await w.start();
  await w.on('m1');
  m1 = await tile('m1');
  assert.deepEqual(m1.offers, ['browser']);
  assert.deepEqual(m1.lacks.find((l) => l.name === 'gh-push'), { name: 'gh-push', why: 'never, by config' });
});

// #175: a check that was ok and now fails is news: its tile says when it went, in amber, until it is
// back. One that never worked here is only "not here".
test('/api/view: a capability lost since the last check says when, until it is back; one never had is not news (#175)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const tile = async () => (await (await fetch(w.base + '/api/view')).json()).machines.find((m) => m.name === 'm1').caps;
  const hm = (x) => new Date(x).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  await w.beat('m1', [], { caps: { browser: { ok: true, why: 'chromium 131' }, dotnet: { ok: false, why: 'no SDK' } } });
  assert.deepEqual((await tile()).lost.map((x) => x.text), []);
  const went = w.T;
  await w.beat('m1', [], { caps: { browser: { ok: false, why: 'chromium gone' }, dotnet: { ok: false, why: 'no SDK' } } });
  let c = await tile();
  assert.deepEqual(c.lost.map((x) => x.text), [`browser lost at ${hm(went)}`]);
  assert.deepEqual(c.lacks.find((l) => l.name === 'browser'), { name: 'browser', why: 'chromium gone' });
  w.T += 30 * 60_000;
  await w.beat('m1', [], { caps: { browser: { ok: false, why: 'chromium gone' }, dotnet: { ok: false, why: 'no SDK' } } });
  assert.deepEqual((await tile()).lost.map((x) => x.text), [`browser lost at ${hm(went)}`]); // still gone: the time it went, not the last check
  // A restart keeps when it went (#182 review): from its stored row until its first beat, and after.
  await w.stop();
  await w.start();
  w.T += 60_000;
  assert.deepEqual((await tile()).lost.map((x) => x.text), [`browser lost at ${hm(went)}`], 'before its first beat');
  await w.beat('m1', [], { caps: { browser: { ok: false, why: 'chromium gone' }, dotnet: { ok: false, why: 'no SDK' } } });
  assert.deepEqual((await tile()).lost.map((x) => x.text), [`browser lost at ${hm(went)}`], 'after its first beat');
  await w.beat('m1', [], { caps: { browser: { ok: true, why: 'chromium 131' }, dotnet: { ok: false, why: 'no SDK' } } });
  c = await tile();
  assert.deepEqual([c.lost, c.offers.includes('browser')], [[], true]);
  // One the config takes away since is not news: never, by config, with no lost chip.
  await w.beat('m1', [], { caps: { browser: { ok: false, why: 'chromium gone' }, dotnet: { ok: false, why: 'no SDK' } } });
  assert.equal((await tile()).lost.length, 1);
  await w.stop();
  w.config.machines[0].never = ['browser'];
  await w.start();
  c = await tile();
  assert.deepEqual([c.lost, c.lacks.find((l) => l.name === 'browser').why], [[], 'never, by config']);
});

// #182 review: the tile weighs threads busy against the load rule's own limit, so the view sends it.
test('/api/view: threads busy of each machine\'s loadMax, none where it has none (#175)', async (t) => {
  const w = await world(t);
  await w.beat('m1', [], { busy: 9 });
  await w.beat('m2', [], { busy: 9 });
  assert.deepEqual((await w.api('GET', '/api/state')).json.machines.map((m) => [m.name, m.loadMax]), [['m1', 8], ['m2', null]]);
  const v = (await (await fetch(w.base + '/api/view')).json()).machines;
  assert.deepEqual(v.map((m) => [m.name, m.busy, m.busyOver]), [['m1', '9 of 8 threads busy (over by 1)', true], ['m2', '9 threads busy', false]]);
});

// #146 review (B2): a waiting job's reason and the tile's are one: the server's capWhy, for gh-push
// and for a check the config takes away (#83); a machine out of the plan gives its reason too.
test('/api/state: a waiting job says why a machine lacks a capability in the tile\'s own words', async (t) => {
  const w = await world(t);
  await w.stop();
  w.config.machines[1].never = ['browser'];
  await w.start();
  await w.on('m2'); // the m1 stays off: out of the plan, never reported
  await w.beat('m2', [], { caps: { browser: { ok: true, why: 'x' }, 'secrets:site': { ok: true, why: '1 in /s' } } });
  const push = (await w.submit({ lane: 'push', needs: ['gh-push'] })).json.id;
  const spec = (await w.submit({ lane: 'spec', kind: 'spec', needs: ['browser'] })).json.id;
  const s = (await w.api('GET', '/api/state')).json;
  const v = (await (await fetch(w.base + '/api/view')).json()).machines;
  const tileWhy = (m, n) => v.find((x) => x.name === m).caps.lacks.find((l) => l.name === n).why;
  const rowWhat = (id, m) => s.queued.find((j) => j.id === id).place.why.find((x) => x.machine === m && x.kind === 'lacks')?.what;
  assert.equal(tileWhy('m2', 'gh-push'), 'not logged in to GitHub');
  assert.equal(tileWhy('m2', 'browser'), 'never, by config');
  assert.equal(tileWhy('m1', 'secrets:site'), 'not set up on this worker'); // a folder another worker has
  for (const [id, n] of [[push, 'gh-push'], [spec, 'browser']])
    for (const m of ['m2', 'm1']) assert.equal(rowWhat(id, m), `has no ${n} (${tileWhy(m, n)})`, `${m} ${n}`);
});

// #155: a server restart must not make a machine look as if it offers nothing. Until its first beat
// after the start, each machine's last reported capabilities (gh-push too: a gate needs it) are
// weighed as before, and its tile says they are last reported, not a fresh claim. A machine that was
// offline stays offline: its stored capabilities do not put it in the plan.
test('a server restart keeps each machine\'s last reported capabilities until its first beat; an offline one stays out (#155)', async (t) => {
  const w = await world(t);
  const hm = (x) => new Date(x).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const caps = { caps: { browser: { ok: true, why: '' }, dotnet: { ok: true, why: 'SDK 10' } } };
  await w.api('POST', '/api/machines/m1/on');
  await w.api('POST', '/api/machines/m2/on');
  await w.beat('m2', [], caps);
  const m2At = w.T;
  w.T += 10 * MIN; // m2 falls silent: offline
  await w.beat('m1', [], caps);
  const m1At = w.T;
  await w.stop();
  await w.start();
  const dotnet = (await w.submit({ needs: ['dotnet'] })).json.id;
  const push = (await w.submit({ lane: 'push', needs: ['gh-push'] })).json.id;
  const onM2 = (await w.probe('m2', { needs: ['dotnet'] })).json.id;
  const place = async (id) => (await w.api('GET', '/api/state')).json.queued.find((j) => j.id === id).place;
  assert.equal((await place(dotnet)).machine, 'm1', JSON.stringify(await place(dotnet)));
  assert.equal((await place(push)).machine, 'm1', JSON.stringify(await place(push)));
  const p2 = await place(onM2);
  assert.notEqual(p2.machine, 'm2', JSON.stringify(p2));
  assert.deepEqual(p2.why.map((x) => [x.machine, x.kind]), [['m2', 'out']], JSON.stringify(p2));
  const tiles = async () => Object.fromEntries((await (await fetch(w.base + '/api/view')).json()).machines.map((m) => [m.name, m.caps.offers.join(', ') + (m.caps.asOf ? ` (${m.caps.asOf})` : '')]));
  assert.deepEqual(await tiles(), { m1: `browser, dotnet, gh-push (last reported ${hm(m1At)})`, m2: `browser, dotnet (last reported ${hm(m2At)})` });
  // A claim is not a report: the stored copy still stands in, as of the last beat before the start.
  w.T += 2 * MIN;
  await w.claim('m1');
  assert.equal((await tiles()).m1, `browser, dotnet, gh-push (last reported ${hm(m1At)})`);
  // Its first beat is a fresh claim again, and it wins over the stored copy: dotnet gone, no push.
  await w.beat('m1', [], { caps: { browser: { ok: true, why: '' }, dotnet: { ok: false, why: 'gone' } }, github: { state: 'repo' } });
  assert.equal((await tiles()).m1, 'browser');
  const dotnet2 = (await w.submit({ needs: ['dotnet'] })).json.id;
  const push2 = (await w.submit({ lane: 'push2', needs: ['gh-push'] })).json.id;
  for (const [id, n, why] of [[dotnet2, 'dotnet', 'gone'], [push2, 'gh-push', 'its GitHub login lacks repo scope']]) {
    const p = await place(id);
    assert.notEqual(p.machine, 'm1', JSON.stringify(p));
    assert.equal(p.why.find((x) => x.machine === 'm1' && x.kind === 'lacks')?.what, `has no ${n} (${why})`, JSON.stringify(p));
  }
});

// #155 review: a stored row that does not read is left out (said once), never stops the server; a
// stored check jobq no longer knows is dropped.
test('a server restart leaves out a stored capabilities row that does not read, and checks it no longer knows (#155)', async (t) => {
  const said = [];
  const w = await world(t, { log: (x) => said.push(x) });
  await w.api('POST', '/api/machines/m1/on');
  await w.api('POST', '/api/machines/m2/on');
  await w.beat('m1');
  await w.beat('m2');
  await w.stop();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(w.data, 'jobq.db'));
  db.prepare('UPDATE machines SET caps = ? WHERE name = ?').run('{not json', 'm1');
  db.prepare('UPDATE machines SET caps = ? WHERE name = ?').run(JSON.stringify({ checks: { browser: { ok: true, why: '' }, teleport: { ok: true, why: '' } }, push: null }), 'm2');
  db.close();
  await w.start();
  const v = (await (await fetch(w.base + '/api/view')).json()).machines;
  const tile = (m) => v.find((x) => x.name === m).caps;
  assert.deepEqual(tile('m1').offers, [], JSON.stringify(tile('m1')));
  assert.equal(tile('m1').lacks.find((l) => l.name === 'browser').why, 'not reported');
  assert.deepEqual(said.filter((x) => /stored capabilities/.test(x)), ['m1: its stored capabilities do not read: left out until its next beat']);
  assert.deepEqual([tile('m2').offers[0], tile('m2').asOf.slice(0, 13)], ['browser', 'last reported']);
  assert.ok(![...tile('m2').lacks, ...tile('m2').offers.map((name) => ({ name }))].some((l) => /teleport/.test(l.name)), JSON.stringify(tile('m2')));
});
