import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world, SEC, MIN } from './world.mjs';

// #156: a running job whose process tree has used almost no CPU for a long time is shown, never
// cancelled. The signal is the per-run cpu every beat already carries; the window is 10 min, or twice
// what the family's own finished runs idled (a high percentile, so one outlier cannot stretch it).

const STEP = 30 * SEC; // a beat every 30 s keeps m1 online
const view = async (w) => (await (await fetch(w.base + '/api/view')).json()).running;
const state = async (w) => (await w.api('GET', '/api/state')).json.running;

// Beats for `ms`, each run at its cpu (cores; null: no sample, like a plain Windows run); the clock
// ends on a beat, as a live page would see it.
async function beats(w, cpus, ms) {
  const end = w.T + ms;
  for (;;) {
    await w.beat('m1', Object.entries(cpus).map(([id, cpu]) => ({ id: Number(id), attempt: 1, ...(cpu == null ? {} : { cpu }) })));
    if (w.T >= end) return;
    w.T = Math.min(end, w.T + STEP);
  }
}

async function start(w, cmd, o = {}) {
  const id = (await w.submit({ cmd, cores: 2, minutes: 120, ...o })).json.id;
  assert.equal((await w.claim('m1')).json.id, id);
  return id;
}

// One run of cmd that idles `idle` ms to its end, then ends: 'done' (exit 0), 'failed' (exit 1),
// 'cancelled' (cancelled, then its worker reports 143), or 'max' (past its max, yet its worker reports 0).
async function past(w, cmd, idle, how = 'done') {
  const id = await start(w, cmd, how === 'max' ? { max: 30 } : {});
  await beats(w, { [id]: 1.5 }, MIN);
  await beats(w, { [id]: 0 }, idle);
  if (how === 'cancelled') assert.equal((await w.api('POST', `/api/jobs/${id}/cancel`, undefined, 'agents')).json.state, 'stopping');
  if (how === 'max') (w.q.tick(), assert.equal((await w.job(id)).state, 'stopping'));
  await w.done('m1', id, 1, { exit: how === 'failed' ? 1 : how === 'cancelled' ? 143 : 0 });
  assert.equal((await w.job(id)).state, how === 'max' ? 'failed' : how);
}

const flagged = (row) => /no CPU for/.test(row.hung); // #175: its own red words beside its time

test('a running job near idle past its window shows "no CPU for N m"; a busy one, or one with no CPU sample, does not (#156)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const idle = await start(w, 'npx vp test idle');
  const busy = await start(w, 'npx vp test busy');
  const unknown = await start(w, 'npx vp test unknown', { cores: 1 });
  const t0 = w.T;
  await beats(w, { [idle]: 0.01, [busy]: 2, [unknown]: null }, 9 * MIN);
  assert.deepEqual((await view(w)).map(flagged), [false, false, false]); // under the 10-min floor
  await beats(w, { [idle]: 0.01, [busy]: 2, [unknown]: null }, 2 * MIN);
  const s = Object.fromEntries((await state(w)).map((j) => [j.id, j]));
  assert.equal(s[idle].noCpuSince, t0);
  assert.equal(s[busy].noCpuSince, undefined);
  assert.equal(s[unknown].noCpuSince, undefined);
  const v = Object.fromEntries((await view(w)).map((j) => [j.id, j]));
  // #175: its time stays its time; the likely hang is said apart, in red, and the source a tap away.
  assert.deepEqual([v[idle].time, v[idle].hung, v[idle].timeTitle, v[idle].over], ['11 m of ~2.0 h', 'no CPU for 11 m · likely hung', 'estimated time from estimate', false]);
  assert.equal(flagged(v[busy]), false);
  assert.equal(v[busy].over, false);
  assert.equal(flagged(v[unknown]), false);
  // Busy again: the stretch is over, and so is the flag.
  await beats(w, { [idle]: 1, [busy]: 2, [unknown]: null }, 0);
  assert.equal((await state(w)).find((j) => j.id === idle).noCpuSince, undefined);
  assert.equal(flagged((await view(w)).find((j) => j.id === idle)), false);
});

test('the window is twice what the family\'s finished runs idled: a 15-min sleeper is not flagged at 20 min, is at 31 (#156)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  await past(w, 'npx vp test sleeper', 15 * MIN); // idles to its very end: the stretch counts to the report
  const id = await start(w, 'npx vp test sleeper');
  await beats(w, { [id]: 0 }, 20 * MIN);
  assert.equal(flagged((await view(w))[0]), false);
  await beats(w, { [id]: 0 }, 11 * MIN);
  assert.match((await view(w))[0].hung, /^no CPU for 31 m · likely hung$/);
  // A shape with no runs of its own takes its fallback's (npx vp test files=1): the sleeper's window.
  const like = await start(w, 'npx vp test other');
  // A command with no history at all: the floor.
  const other = await start(w, 'npx vp check', { kind: 'check' });
  await beats(w, { [id]: 0, [like]: 0, [other]: 0 }, 11 * MIN);
  const v = await view(w);
  assert.equal(flagged(v.find((j) => j.id === like)), false);
  assert.match(v.find((j) => j.id === other).hung, /^no CPU for 11 m · likely hung$/);
});

test('a cancelled, failed or max-killed run\'s long idle never widens the window: the hang it was does not hide the next (#156)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  await past(w, 'npx vp test hung', 60 * MIN, 'cancelled');
  await past(w, 'npx vp test hung', 60 * MIN, 'failed');
  await past(w, 'npx vp test hung', 60 * MIN, 'max'); // exit 0, but it ended at its max, not on its own
  const id = await start(w, 'npx vp test hung');
  await beats(w, { [id]: 0 }, 11 * MIN);
  assert.match((await view(w))[0].hung, /^no CPU for 11 m · likely hung$/);
});

test('one long idle among a family\'s normal runs does not widen the window (#156)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  for (const idle of [2, 2, 60, 2, 2]) await past(w, 'npx vp test mixed', idle * MIN);
  const id = await start(w, 'npx vp test mixed');
  await beats(w, { [id]: 0 }, 11 * MIN);
  assert.match((await view(w))[0].hung, /^no CPU for 11 m · likely hung$/);
});

test('a run the server did not watch from its claim teaches nothing; after a restart its flag comes late, never early (#156)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = await start(w, 'npx vp test restart');
  await beats(w, { [id]: 0 }, 8 * MIN);
  await w.stop();
  await w.start();
  await beats(w, { [id]: 0 }, 9 * MIN);
  assert.equal(flagged((await view(w))[0]), false); // 17 min idle, of which this server saw 9
  await beats(w, { [id]: 0 }, 51 * MIN);
  await w.done('m1', id, 1);
  assert.equal((await w.job(id)).state, 'done');
  const next = await start(w, 'npx vp test restart');
  await beats(w, { [next]: 0 }, 11 * MIN);
  assert.match((await view(w))[0].hung, /^no CPU for 11 m · likely hung$/); // its 60-min stretch was not learned
});

test('a lost run that comes back starts its stretch again: its silence is not counted as idle (#156)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = await start(w, 'npx vp test lost');
  await beats(w, { [id]: 0 }, 5 * MIN);
  w.T += 2 * MIN; // m1 silent past LOST
  w.q.tick();
  assert.equal((await w.job(id)).state, 'queued'); // lost: requeued, until its worker turns up with it
  await beats(w, { [id]: 0 }, 6 * MIN);
  assert.equal((await w.job(id)).state, 'running');
  assert.equal(flagged((await view(w))[0]), false); // 6 min seen since it came back, not 13
  await beats(w, { [id]: 0 }, 5 * MIN);
  assert.match((await view(w))[0].hung, /^no CPU for 11 m · likely hung$/);
});

test('a CI hold is never flagged: its own process only sleeps while the runner works outside it (#156)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const hold = (await w.api('POST', '/api/ci/hold', { runner: 'tower', repo: 'site', job: 'build' }, 'ci1')).json.id;
  assert.equal((await w.claim('m1')).json.id, hold);
  const id = await start(w, 'npx vp test idle');
  await beats(w, { [hold]: 0, [id]: 0 }, 11 * MIN);
  const v = await view(w);
  assert.equal(flagged(v.find((j) => j.id === hold)), false);
  assert.match(v.find((j) => j.id === id).hung, /^no CPU for 11 m · likely hung$/); // the same beats flag a job
});

test('a run that sent no CPU sample teaches no window: its zero would flag the family early (#156)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  await past(w, 'npx vp test quiet', 20 * MIN);
  for (let i = 0; i < 4; i++) { // like a plain Windows run (#159): beats, never a cpu value
    const id = await start(w, 'npx vp test quiet');
    await beats(w, { [id]: null }, 2 * MIN);
    await w.done('m1', id, 1);
  }
  const id = await start(w, 'npx vp test quiet');
  await beats(w, { [id]: 0 }, 30 * MIN);
  assert.equal(flagged((await view(w))[0]), false); // the window is twice the 20-min run's, not the floor
  await beats(w, { [id]: 0 }, 11 * MIN);
  assert.match((await view(w))[0].hung, /^no CPU for 41 m · likely hung$/);
});

// #166: under 5 sampled runs the p90 index lands on the shortest run, so a young sleeper family was
// flagged at the floor. Under 5 the window is twice the largest; from 5 on, the p90 as before (the
// outlier test above).
test('a young family (under 5 runs) gets twice its largest idle, never its shortest: [20, 2] is not flagged at 30 min (#166)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  for (const idle of [20, 2]) await past(w, 'npx vp test young', idle * MIN);
  const id = await start(w, 'npx vp test young');
  await beats(w, { [id]: 0 }, 30 * MIN);
  assert.equal(flagged((await view(w))[0]), false);
  await beats(w, { [id]: 0 }, 11 * MIN);
  assert.match((await view(w))[0].hung, /^no CPU for 41 m · likely hung$/);
});

test('a young family\'s window does not shrink as it grows: [2, 20, 20] is not flagged at 30 min (#166)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  for (const idle of [2, 20, 20]) await past(w, 'npx vp test growing', idle * MIN);
  const id = await start(w, 'npx vp test growing');
  await beats(w, { [id]: 0 }, 30 * MIN);
  assert.equal(flagged((await view(w))[0]), false);
  await beats(w, { [id]: 0 }, 11 * MIN);
  assert.match((await view(w))[0].hung, /^no CPU for 41 m · likely hung$/);
});
