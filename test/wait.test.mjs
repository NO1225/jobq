// A run's CPU wait (#260): what scopeWait reads from a scope's cgroup files, and the shares waitSince makes;
// its CPU use (coresSince) and the clock both are timed by (#317).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scopeWait, waitSince, setShared, coresSince, intervalMs, addMet, usedAt, timesSeconds, scopeStalls, seeWaits, waitsOf, loopbackMs } from '../worker.mjs';

const scope = (t, files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-wait-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
};

test('scopeWait reads PSI some and full totals and the quota periods; null with no PSI or no scope (#260, #299)', (t) => {
  const dir = scope(t, {
    'cpu.pressure': 'some avg10=55.80 avg60=40.00 avg300=12.00 total=7000000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=123\n',
    'cpu.stat': 'usage_usec 9\nnr_periods 200\nnr_throttled 30\nthrottled_usec 5\n',
  });
  assert.deepEqual(scopeWait(dir), { total: 7000000, full: 123, periods: 200, throttled: 30 });
  assert.deepEqual(scopeWait(scope(t, { 'cpu.pressure': 'some avg10=0 avg60=0 avg300=0 total=5\n', 'cpu.stat': 'usage_usec 9\n' })), { total: 5, full: null, periods: 0, throttled: 0 }); // no full line: none
  assert.equal(scopeWait(scope(t, { 'cpu.stat': 'nr_periods 1\n' })), null);
  assert.equal(scopeWait(path.join(dir, 'gone')), null);
});

test('waitSince: the share of the time it stalled (some and full) and of its periods throttled, kept within 0..1 (#260, #299)', () => {
  const at = { t: 1000, total: 0, full: 100, periods: 100, throttled: 10 };
  assert.deepEqual(waitSince(at, { t: 11000, total: 5600000, full: 1200100, periods: 200, throttled: 30 }), { stall: 0.56, full: 0.12, throttled: 0.2 });
  assert.deepEqual(waitSince(at, { t: 11000, total: 50000000, full: 90000000, periods: 100, throttled: 10 }), { stall: 1, full: 1, throttled: 0 });
  assert.deepEqual(waitSince({ ...at, full: null }, { t: 11000, total: 5600000, full: 1200100, periods: 200, throttled: 30 }), { stall: 0.56, full: null, throttled: 0.2 }); // a first look from before #299
  assert.equal(waitSince(at, { ...at }), null);
});

// #401: what else a run waited for: its disk and memory from its scope, the machine's levels look by look.
test('scopeStalls, seeWaits and waitsOf: the shares of a run since its first look, and each level\'s average and most (#401)', (t) => {
  const psi = (some, full) => `some avg10=0.00 avg60=0.00 avg300=0.00 total=${some}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=${full}\n`;
  const dir = scope(t, { 'io.pressure': psi(7000, 50), 'memory.pressure': psi(3, 0) });
  const first = scopeStalls(dir);
  assert.deepEqual(first, { io: 7000, io_full: 50, memory: 3, memory_full: 0 });
  assert.equal(scopeStalls(path.join(dir, 'gone')), null);
  let seen = seeWaits({}, 1000, first, { gpu: 20, loop: null });
  assert.deepEqual(waitsOf(seen), { gpu: 20, gpu_max: 20 }); // one look is no stretch of time yet
  seen = JSON.parse(JSON.stringify(seen)); // a worker started again reads it from its state file
  seeWaits(seen, 6000, { io: 2507000, io_full: 1000050, memory: 3, memory_full: 0 }, { gpu: 90, gpu_clock: 100, loop: 0.2 });
  seeWaits(seen, 11000, null, { gpu: null, gpu_clock: 7, loop: 1.4 }); // its scope gone: the shares stop at the last look
  assert.deepEqual(waitsOf(seen), { io: 0.5, io_full: 0.2, memory: 0, memory_full: 0, gpu: 55, gpu_max: 90, gpu_clock: 53.5, gpu_clock_min: 7, loop: 0.8, loop_max: 1.4 });
  assert.equal(waitsOf({}), null);
});

test('loopbackMs: a round trip over 127.0.0.1, and nothing left open (#401)', async () => {
  const ms = await loopbackMs();
  assert.ok(ms > 0 && ms < 5000, `${ms} ms`);
});

// #317: by what. 'set': another live run's set meets its own; 'unset': it or a live run beside it has no
// set (a CI hold since #312), so their CPUs may meet; an ended run, none. Once seen it stays, and an
// overlap seen later beats an unset.
test('setShared: a set that meets another live run\'s is "set", a live run with no set beside it "unset"; an ended one neither (#260, #317)', () => {
  const r = { cpus: [0, 1, 2, 3] };
  assert.equal(setShared(r, [r, { cpus: [4, 5] }, { cpus: [3, 4], ended: true }]), false);
  assert.equal(setShared(r, [r, { cpus: [3, 4] }]), 'set');
  assert.equal(setShared(r, [r, { cpus: null }]), 'unset');
  assert.equal(setShared({ cpus: null }, [{ cpus: [4] }]), 'unset');
  assert.equal(setShared(r, [r, { cpus: null }, { cpus: [3] }]), 'set', 'an overlap beats a run with no set');
  assert.equal(setShared(r, [r]), false);
  assert.equal(setShared({ ...r, shared: 'unset' }, []), 'unset', 'once seen it stays');
  assert.equal(setShared({ ...r, shared: 'unset' }, [{ cpus: [2] }]), 'set', 'an overlap seen later beats it');
  assert.equal(setShared({ ...r, shared: 'set' }, [{ cpus: null }]), 'set', 'an unset seen later does not');
});

// #299 (gate #2295 beside CI hold #2299, 18 Dec): how long each live run with no CPU set was beside a run,
// by its id, added at each look; a run with a set beside one with a set, or an ended one, adds nothing.
test('addMet: the time each run with no CPU set was live beside it, by id, look by look (#299)', () => {
  const gate = { id: 2295, cpus: [0, 1] };
  const hold = { id: 2299, cpus: null };
  const spec = { id: 2293, cpus: [2, 3] };
  assert.equal(addMet(gate, [gate, spec], 1000), null); // the first look only sets the clock
  assert.equal(addMet(gate, [gate, spec, hold], 6000), gate.met);
  assert.deepEqual(gate.met, { 2299: 5000 });
  addMet(gate, [gate, spec, hold], 11000);
  addMet(gate, [gate, spec, { ...hold, ended: true }], 16000);
  assert.deepEqual(gate.met, { 2299: 10000 });
  // A run with no set itself meets every live run.
  const ci = { id: 7, cpus: null };
  addMet(ci, [ci, spec], 0);
  addMet(ci, [ci, spec], 2000);
  assert.deepEqual(ci.met, { 2293: 2000 });
});

// #317: a PC's WSL clock is stepped back ~2.4 s every ~30 s by its time sync, and the worker timed its
// 5-s CPU samples by it, so a run held to 4 CPUs read as up to 9.8 cores. Rates take a monotonic clock.
test(`a run's CPU use is timed by a monotonic clock: a wall clock stepped back by its time sync does not change it (#317)`, async (t) => {
  const r = { cpuAt: { t: intervalMs(), s: 0 } };
  assert.equal(coresSince(r, 1), null); // its first look
  const back = Date.now() - 2400;
  t.mock.method(Date, 'now', () => back);
  await new Promise((ok) => setTimeout(ok, 500));
  const cores = coresSince(r, 1.5); // half a CPU-second in (at least) half a second
  assert.ok(cores > 0.2 && cores <= 1.05, `${cores} cores for half a CPU-second in half a second`);
});

test("a run's whole CPU time: a process that ends takes none of it back, and a worker restart counts nothing twice", () => {
  const r = { cpuAt: { t: 0, s: 0 } };
  const look = (s, t) => (coresSince(r, s, t), r.used);
  assert.deepEqual([look(10, 5000), look(30, 10_000)], [10, 30]);
  assert.deepEqual([look(12, 15_000), look(20, 20_000)], [30, 38]); // a process with 18 s of it ended: only what is new counts
  r.cpuAt = { t: 21_000, s: 0 }; // picked up by a new worker: s is the live processes' whole time again
  assert.deepEqual([look(25, 25_000), look(35, 30_000)], [38, 48]);
  // Where a look gives cores, not seconds: cores × the time since the last look.
  const mac = { cpuAt: { t: 0, s: 0 } };
  usedAt(mac, 2, 5000);
  usedAt(mac, 0.5, 15_000);
  assert.equal(mac.used, 15);
  assert.equal(timesSeconds('0m0.010s 0m0.020s\n1m30.500s 0m9.470s\n'), 100);
  assert.equal(timesSeconds(''), 0);
});

// #317: whole seconds (os.uptime() on a Mac) would put a 5-s sample up to 20 % off; the clock must be finer.
test('a 5.5-s CPU sample of a run that kept one core busy reads 1 core within 1 %: the clock is finer than a second (#317)', { timeout: 20_000 }, async () => {
  const r = { cpuAt: { t: intervalMs(), s: 0 } };
  const t0 = process.hrtime.bigint();
  coresSince(r, 1); // its first look; from here it "uses" one core, as the sample's own wall time
  await new Promise((ok) => setTimeout(ok, 5500)); // not whole seconds: a whole-second clock reads 5 or 6, 9 % off
  const cores = coresSince(r, 1 + Number(process.hrtime.bigint() - t0) / 1e9);
  assert.ok(Math.abs(cores - 1) <= 0.01, `${cores} cores, not 1`);
});
