// The page's controls and the page itself: open on the private network,
// JSON requests only, like the machine switches.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './world.mjs';

const open = (w, p) => w.api('POST', p, {}); // no token: the page's request
const form = (w, p) => fetch(w.base + p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'x=1' });
const lanesOf = async (w) => (await w.api('GET', '/api/state')).json.lanes;

test('a paused lane: its waiting jobs stay queued and none start; resume lets them', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const b = (await w.submit({ lane: 'bugs' })).json.id;
  const o = (await w.submit({ lane: 'other' })).json.id;
  assert.equal((await open(w, '/api/lanes/bugs/pause')).status, 200);
  assert.deepEqual((await lanesOf(w)).find((l) => l.name === 'bugs'), { name: 'bugs', paused: true, pausable: true, running: 0, waiting: 1 });
  assert.equal((await w.claim('m1')).json.id, o);
  assert.equal((await w.claim('m1')).status, 204); // bugs' job waits, though it fits
  const st = (await w.api('GET', '/api/state')).json;
  assert.deepEqual(st.machines.find(m => m.name === 'm1').needs, ['browser', 'gh-push']);
  assert.equal(st.queued.find((j) => j.id === b).place, null);
  assert.equal((await open(w, '/api/lanes/bugs/resume')).status, 200);
  assert.equal((await lanesOf(w)).find((l) => l.name === 'bugs').paused, false);
  assert.equal((await w.claim('m1')).json.id, b);
});

test('lane controls: JSON only, and a lane name is checked', async (t) => {
  const w = await world(t);
  assert.equal((await form(w, '/api/lanes/bugs/pause')).status, 415);
  assert.equal((await lanesOf(w)).some((l) => l.paused), false);
  assert.equal((await open(w, '/api/lanes/a%20b/pause')).status, 404);
  // A lane with nothing in it can be paused before its jobs come.
  assert.equal((await open(w, '/api/lanes/later/pause')).status, 200);
  assert.deepEqual((await lanesOf(w)).find((l) => l.name === 'later'), { name: 'later', paused: true, pausable: true, running: 0, waiting: 0 });
});

test('to the front: a waiting job goes first within its priority; a running one cannot', async (t) => {
  const w = await world(t);
  const a = (await w.submit({ lane: 'a' })).json.id;
  const b = (await w.submit({ lane: 'b' })).json.id;
  const c = (await w.submit({ lane: 'a' })).json.id;
  const hi = (await w.submit({ lane: 'z', priority: 'high' })).json.id;
  const ids = async () => (await w.api('GET', '/api/state')).json.queued.map((j) => j.id);
  assert.deepEqual(await ids(), [hi, a, b, c]); // planned order, lanes taking turns
  assert.equal((await form(w, `/api/jobs/${c}/front`)).status, 415);
  assert.equal((await open(w, `/api/jobs/${c}/front`)).status, 200);
  assert.deepEqual(await ids(), [hi, c, a, b]);
  await w.on('m1');
  assert.equal((await w.claim('m1')).json.id, hi);
  assert.equal((await open(w, `/api/jobs/${hi}/front`)).status, 409);
  assert.equal((await open(w, '/api/jobs/999/front')).status, 404);
});

test('cancel from the page: open with a JSON request, but never a CI hold', async (t) => {
  const w = await world(t);
  const id = (await w.submit()).json.id;
  assert.equal((await form(w, `/api/jobs/${id}/cancel`)).status, 415);
  assert.equal((await w.job(id)).state, 'queued');
  assert.equal((await open(w, `/api/jobs/${id}/cancel`)).status, 200);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.reason], ['cancelled', 'cancelled on the page']);
  const h = (await w.api('POST', '/api/ci/hold', { runner: 'tower', repo: 'site', job: 'build' }, 'ci1')).json.id;
  assert.equal((await open(w, `/api/jobs/${h}/cancel`)).status, 403);
  // A wrong token is still refused, not taken for the page.
  assert.equal((await fetch(`${w.base}/api/jobs/${h}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-jobq-token': 'wrong-wrong-wrong-wrong' }, body: '{}' })).status, 401);
});

test('state: each running job\'s last log line (no colours), and the lanes with their counts', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit({ lane: 'bugs' })).json.id;
  await w.submit({ lane: 'bugs' });
  const c = (await w.claim('m1')).json;
  const log = 'first\n\x1b[32m  ✓ 41 [chromium] › a.spec.ts:3\x1b[39m\n\n';
  await w.beat('m1', [{ id, attempt: c.attempt, log: { offset: 0, b64: Buffer.from(log).toString('base64') } }]);
  const st = (await w.api('GET', '/api/state')).json;
  assert.equal(st.running.find((j) => j.id === id).lastLine, '  ✓ 41 [chromium] › a.spec.ts:3');
  assert.deepEqual(st.lanes, [{ name: 'bugs', paused: false, pausable: true, running: 1, waiting: 1 }]);
});

test('GET / is the page: HTML, the log text escaped, the history filter from the query', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit({ lane: 'bugs' })).json.id;
  const c = (await w.claim('m1')).json;
  await w.beat('m1', [{ id, attempt: c.attempt, log: { offset: 0, b64: Buffer.from('<script>alert(1)</script>\n').toString('base64') } }]);
  const r = await fetch(`${w.base}/`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^text\/html/);
  const html = await r.text();
  assert.doesNotMatch(html, /alert\(1\)/);
  assert.equal(html.match(/<script/g).length, 1);
  assert.match(html, /<script type="module">import \{ start \} from '\/live.mjs'; start\(window\)/);
  for (const file of ['live.mjs', 'template.mjs', 'lit-html.js']) {
    const module = await fetch(w.base + '/' + file);
    assert.equal(module.status, 200);
    assert.match(module.headers.get('content-type'), /^text\/javascript/);
    assert.ok((await module.text()).length);
  }
  const v = (await w.api('GET', '/api/view?lane=bugs')).json;
  assert.equal(v.running[0].line, '<script>alert(1)</script>');
  assert.equal(v.machines[0].buttons[2].post, '/api/machines/m1/off?now=1');
  assert.equal(v.filters[0].value, 'bugs');
});

// ---- the review of #5
test('the page cannot cancel a gate that is on a machine (a waiting one it can); a token can', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const g = (await w.submit({ kind: 'gate', cmd: 'tools/gate/land.sh 1', needs: ['gh-push'] })).json.id;
  const q = (await w.submit({ kind: 'gate', cmd: 'tools/gate/land.sh 2', needs: ['gh-push'], key: 'other' })).json.id;
  assert.equal((await w.claim('m1')).json.id, g);
  const v = await (await fetch(w.base + '/api/view')).json();
  const r = await open(w, `/api/jobs/${g}/cancel`);
  assert.equal(r.status, 409);
  assert.match(r.json.error, /gate/);
  // #175: its row says why where its Cancel would be, in the refusal's own words.
  const row = v.running.find((j) => j.id === g);
  assert.deepEqual([row.buttons.filter((b) => b.post.endsWith('/cancel')), row.noCancel], [[], r.json.error]);
  assert.equal(v.queued.find((j) => j.id === q).noCancel, '');
  assert.ok(['preparing', 'running'].includes((await w.job(g)).state));
  assert.equal((await open(w, `/api/jobs/${q}/cancel`)).status, 200); // still waiting
  assert.equal((await w.api('POST', `/api/jobs/${g}/cancel`, {}, 'agents')).status, 200);
});

test('the ci lane cannot be paused (it would hold every CI job)', async (t) => {
  const w = await world(t);
  assert.equal((await open(w, '/api/lanes/ci/pause')).status, 409);
  assert.equal((await lanesOf(w)).some((l) => l.paused), false);
});

test('GET / may not be framed; logs and files are not sniffed', async (t) => {
  const w = await world(t);
  const r = await fetch(`${w.base}/`);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('content-security-policy'), "frame-ancestors 'none'");
  const id = (await w.submit()).json.id;
  assert.equal((await fetch(`${w.base}/api/jobs/${id}/log`)).headers.get('x-content-type-options'), 'nosniff');
});

test('done: counts and vitals keep only known fields with numbers', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const c = (await w.claim('m1')).json;
  await w.done('m1', id, c.attempt, { counts: { passed: '<b>', failed: 2, x: 5, skipped: -1, notRun: 3 }, vitals: { cpuTemp: '<i>', gpuTemp: 61, throttled: 'yes', evil: 1 } });
  const j = await w.job(id);
  assert.deepEqual(j.counts, { failed: 2, notRun: 3 });
  assert.deepEqual(j.vitals, { gpuTemp: 61 });
});

test('the waiting list is the planner\'s own order (one rule), also while a machine is off', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a1 = (await w.submit({ lane: 'a' })).json.id;
  await w.claim('m1');
  w.T += 1000;
  const b0 = (await w.submit({ lane: 'b' })).json.id;
  const cb = (await w.claim('m1')).json;
  await w.done('m1', b0, cb.attempt);
  await w.api('POST', '/api/machines/m1/off'); // a1 runs on; the planner has no machine now
  w.T += 1000;
  const a2 = (await w.submit({ lane: 'a' })).json.id;
  w.T += 1000;
  const b1 = (await w.submit({ lane: 'b' })).json.id;
  assert.equal((await w.job(a1)).state === 'preparing' || (await w.job(a1)).state === 'running', true);
  // The planner counts the running jobs of the machines it plans for: none, so lane a (which
  // started longest ago) goes first.
  assert.deepEqual((await w.api('GET', '/api/state')).json.queued.map((j) => j.id), [a2, b1]);
});

test('history filters are SQL: the 50 newest that match, not the 50 newest filtered after', async (t) => {
  const w = await world(t);
  const old = (await w.submit({ lane: 'rare' })).json.id;
  await w.api('POST', `/api/jobs/${old}/cancel`, {}, 'agents');
  for (let i = 0; i < 51; i++) {
    w.T += 1000;
    const id = (await w.submit({ lane: 'busy', key: `k${i}` })).json.id;
    await w.api('POST', `/api/jobs/${id}/cancel`, {}, 'agents');
  }
  const all = (await w.api('GET', '/api/state')).json;
  assert.equal(all.recent.length, 50);
  assert.equal(all.recent.some((j) => j.id === old), false);
  assert.deepEqual(all.filterValues.lane, ['busy', 'rare']);
  const rare = (await w.api('GET', '/api/state?lane=rare')).json;
  assert.deepEqual(rare.recent.map((j) => j.id), [old]);
  assert.deepEqual((await w.api('GET', '/api/view?lane=rare')).json.recent.map(j => j.id), [old]);
});

test('the jobs since a moment (#436): all of them, short, with the same filters', async (t) => {
  const w = await world(t);
  await w.submit();
  w.T += 1000;
  const from = w.T;
  const ids = [];
  for (let i = 0; i < 60; i++) {
    w.T += 1000;
    ids.push((await w.submit({ lane: i % 2 ? 'odd' : 'even', key: `k${i}` })).json.id);
  }
  await w.api('POST', `/api/jobs/${ids[0]}/cancel`, {}, 'agents');
  const all = (await w.api('GET', `/api/jobs?since=${from}`)).json;
  assert.deepEqual(all.map((j) => j.id), ids);
  assert.equal(all[0].state, 'cancelled');
  assert.equal(all[1].files, false);
  assert.match(all[1].sha, /^[0-9a-f]{40}$/);
  assert.equal('cmd' in all[1], false);
  assert.deepEqual((await w.api('GET', `/api/jobs?since=${from}&lane=odd`)).json.map((j) => j.id), ids.filter((_, i) => i % 2));
  assert.equal((await w.api('GET', '/api/jobs')).status, 400);
});

test('the last line: no terminal codes of any kind, and the end of a long line', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const c = (await w.claim('m1')).json;
  const long = 'x'.repeat(1000) + ' END';
  const log = `\x1b]0;title\x07\x1b[?25l\x1b[2K\x1b(B\x07ok\x08\n${long}\n`;
  await w.beat('m1', [{ id, attempt: c.attempt, log: { offset: 0, b64: Buffer.from(log).toString('base64') } }]);
  const line = (await w.api('GET', '/api/state')).json.running[0].lastLine;
  assert.ok(line.endsWith(' END') && line.length <= 301, line.slice(-20));
  await w.beat('m1', [{ id, attempt: c.attempt, log: { offset: Buffer.byteLength(log), b64: Buffer.from('\x1b]0;t\x07\x1b[?25l\x1b[1;32m\x1b(Bdone\x07\n').toString('base64') } }]);
  assert.equal((await w.api('GET', '/api/state')).json.running[0].lastLine, 'done');
});

test('to the front twice in the same millisecond: the later move goes first', async (t) => {
  const w = await world(t);
  const a = (await w.submit({ lane: 'a' })).json.id;
  const b = (await w.submit({ lane: 'b' })).json.id;
  const c = (await w.submit({ lane: 'c' })).json.id;
  await open(w, `/api/jobs/${b}/front`);
  await open(w, `/api/jobs/${c}/front`); // w.T has not moved
  assert.deepEqual((await w.api('GET', '/api/state')).json.queued.map((j) => j.id), [c, b, a]);
});

test('submit into a paused lane says so', async (t) => {
  const w = await world(t);
  await w.on('m1');
  await open(w, '/api/lanes/bugs/pause');
  const r = await w.submit({ lane: 'bugs' });
  assert.deepEqual(r.json.place, { id: r.json.id, reason: 'lane paused' });
  assert.equal((await w.job(r.json.id)).place.reason, 'lane paused');
});

test('state says what the page may do (canCancel per job, pausable per lane): the routes\' own rule', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const g = (await w.submit({ lane: 'gates', kind: 'gate', cmd: 'tools/gate/land.sh 1', needs: ['gh-push'] })).json.id;
  assert.equal((await w.claim('m1')).json.id, g); // a gate on a machine
  const q = (await w.submit({ lane: 'gates', kind: 'gate', cmd: 'tools/gate/land.sh 2', needs: ['gh-push'], key: 'other' })).json.id;
  const n = (await w.submit({ lane: 'bugs' })).json.id;
  const h = (await w.api('POST', '/api/ci/hold', { runner: 'tower', repo: 'site', job: 'build' }, 'ci1')).json.id;
  const s = (await w.api('GET', '/api/state')).json;
  const can = Object.fromEntries([...s.running, ...s.queued].map((j) => [j.id, j.canCancel]));
  assert.deepEqual(can, { [g]: false, [q]: true, [n]: true, [h]: false });
  assert.deepEqual(Object.fromEntries(s.lanes.map((l) => [l.name, l.pausable])), { bugs: true, ci: false, gates: true });
  assert.equal(s.offNowKeeps, 'gates, CI holds, mobile builds and pinned jobs');
  for (const id of [g, h]) assert.ok((await open(w, `/api/jobs/${id}/cancel`)).status >= 400, `#${id}`);
  for (const id of [q, n]) assert.equal((await open(w, `/api/jobs/${id}/cancel`)).status, 200, `#${id}`);
  assert.equal((await open(w, '/api/lanes/ci/pause')).status, 409);
  assert.equal((await open(w, '/api/lanes/bugs/pause')).status, 200);
});

test('beat vitals keep only known fields with valid values, as done() does', async (t) => {
  const w = await world(t);
  await w.beat('m1', [], { vitals: { cpuTemp: '<i>', gpuTemp: 61, gpuLoad: 30, gpuMemPct: 75, gpuClockPct: 7, memUsedPct: 58, swapMB: 12, swapGrowing: true, cpuTempWhy: 'file stale', diskFreeGB: 'x', busy: 3, threads: 8, fans: [1, 'a'], throttled: 'yes', uncapped: true, evil: 1 } });
  const m1 = (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1');
  assert.deepEqual(m1.vitals, { gpuTemp: 61, gpuLoad: 30, gpuMemPct: 75, gpuClockPct: 7, memUsedPct: 58, swapMB: 12, swapGrowing: true, cpuTempWhy: 'file stale', busy: 3, threads: 8, uncapped: true });
});

test('the last line: a long line of emoji is cut between characters, and C1 controls go too', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const c = (await w.claim('m1')).json;
  const send = (offset, text) => w.beat('m1', [{ id, attempt: c.attempt, log: { offset, b64: Buffer.from(text).toString('base64') } }]);
  const first = '😀'.repeat(400) + '\n';
  await send(0, first);
  const line = (await w.api('GET', '/api/state')).json.running[0].lastLine;
  assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(line), false, 'a lone surrogate');
  assert.equal([...line].length, 300); // '…' and the last 299 characters
  await send(Buffer.byteLength(first), 'ok\u0085\u009d done\n');
  assert.equal((await w.api('GET', '/api/state')).json.running[0].lastLine, 'ok done');
});

test('a beat whose vitals are all invalid clears the old ones (none shown, not stale ones); a claim keeps them', async (t) => {
  const w = await world(t);
  const vitalsOf = async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').vitals;
  await w.beat('m1', [], { vitals: { cpuTemp: 70 } });
  await w.claim('m1'); // claims and reports say nothing of vitals
  assert.deepEqual(await vitalsOf(), { cpuTemp: 70 });
  await w.beat('m1', [], { vitals: { cpuTemp: 'hot' } });
  assert.equal(await vitalsOf(), null);
});

test('the last line: an 8-bit CSI goes with its parameters', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit()).json.id;
  const c = (await w.claim('m1')).json;
  await w.beat('m1', [{ id, attempt: c.attempt, log: { offset: 0, b64: Buffer.from('\u009b31mred\u009b0m and \u009b1;32mgreen\n').toString('base64') } }]);
  assert.equal((await w.api('GET', '/api/state')).json.running[0].lastLine, 'red and green');
});

// The one machine a waiting job can run on (#49): its pin, or up its same-machine chain the machine
// of the first job that started or the pin of a waiting one; none for a free job. Paused lanes too.
test('boundTo: a pin, a chain of followers of a started job, a follower of a waiting probe, a paused follower; none when free', async (t) => {
  const w = await world(t);
  await w.on('m1', 'm2');
  const a = (await w.submit({ lane: 'other' })).json.id;
  assert.equal((await w.claim('m1')).json.id, a);
  const b = (await w.submit({ lane: 'other', same: a })).json.id; // waits: a runs
  const c = (await w.submit({ lane: 'bugs', same: b })).json.id; // its first is still waiting
  const probe = (await w.probe('m2', { lane: 'other', kind: 'unit', cmd: 'setup' })).json.id;
  const f = (await w.submit({ lane: 'other', same: probe })).json.id;
  const free = (await w.submit({ lane: 'other' })).json.id;
  assert.equal((await open(w, '/api/lanes/bugs/pause')).status, 200);
  const q = (await w.api('GET', '/api/state')).json.queued;
  const bound = Object.fromEntries([b, c, probe, f, free].map((id) => [id, q.find((x) => x.id === id).boundTo ?? null]));
  assert.deepEqual(bound, { [b]: 'm1', [c]: 'm1', [probe]: 'm2', [f]: 'm2', [free]: null });
});

// A first that has ended still binds its followers: finished, or lost on a silent machine (#118).
test('boundTo: a follower of a finished first, and of a lost one, is bound to its machine', async (t) => {
  const w = await world(t);
  await w.on('m2'); // m2 alone runs a
  const a = (await w.submit({ lane: 'other' })).json.id;
  const ca = (await w.claim('m2')).json;
  assert.equal(ca.id, a);
  await w.done('m2', a, ca.attempt);
  assert.equal((await w.job(a)).state, 'done');
  await w.on('m1');
  const g = (await w.submit({ lane: 'release', kind: 'gate', priority: 'top', needs: ['gh-push'], cmd: 'tools/gate/land.sh 1' })).json.id;
  assert.equal((await w.claim('m1')).json.id, g);
  w.T += 91_000; // past LOST: m1 is silent, m2 just spoke
  await w.beat('m2');
  w.q.tick();
  assert.equal((await w.job(g)).state, 'lost');
  const b = (await w.submit({ lane: 'other', same: a })).json.id;
  const h = (await w.submit({ lane: 'other', same: g })).json.id;
  const q = (await w.api('GET', '/api/state')).json.queued;
  const bound = Object.fromEntries([b, h].map((id) => [id, q.find((x) => x.id === id)?.boundTo ?? null]));
  assert.deepEqual(bound, { [b]: 'm2', [h]: 'm1' });
});

// #255: the page shows a held job in the server's words; it has none of its own.
test('the page: a paused lane\'s waiting job says the server\'s "lane paused", with no To front (#255)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  await open(w, '/api/lanes/bugs/pause');
  const id = (await w.submit({ lane: 'bugs' })).json.id;
  const row = (await (await fetch(w.base + '/api/view')).json()).queued.find((j) => j.id === id);
  assert.equal(row.waits, 'not now: lane paused');
  assert.deepEqual(row.buttons.map((b) => b.label), ['Cancel']);
});
