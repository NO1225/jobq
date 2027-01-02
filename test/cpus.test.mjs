// #253: a run's CPU set, the allocator alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpuList, cpuText, cpuSet, linuxCores, overlap } from '../cpus.mjs';

test('CPU lists read and write as taskset and /proc do', () => {
  assert.deepEqual(cpuList('0-3,8,10-11'), [0, 1, 2, 3, 8, 10, 11]);
  assert.equal(cpuText([0, 1, 2, 3, 8, 10, 11]), '0-3,8,10-11');
  assert.equal(cpuText([5]), '5');
});

test('a machine\'s cores: its CPUs grouped by SMT siblings, only those the worker may use', () => {
  const sib = (c) => [`${c - (c % 2)}-${c - (c % 2) + 1}`][0]; // pairs side by side (a laptop)
  assert.deepEqual(linuxCores('Cpus_allowed_list:\t0-5\n', sib), [[0, 1], [2, 3], [4, 5]]);
  const apart = (c) => `${c % 2},${(c % 2) + 2}`; // 0,2 and 1,3 (a 2-core SMT box)
  assert.deepEqual(linuxCores('Cpus_allowed_list:\t0-3\n', apart), [[0, 2], [1, 3]]);
  assert.deepEqual(linuxCores('Cpus_allowed_list:\t0-2\n', () => { throw new Error('no topology'); }), [[0], [1], [2]]);
});

const pairs = [[0, 1], [2, 3], [4, 5], [6, 7]];
test('sets: exactly the claim\'s CPUs, whole free cores first, then a free thread of a pair; apart while they fit (#268)', () => {
  assert.deepEqual(cpuSet(2, pairs, []), [0, 1]);
  assert.deepEqual(cpuSet(3, pairs, []), [0, 1, 2]); // one thread of a pair: the claim, no more
  assert.deepEqual(cpuSet(Math.ceil(0.5), pairs, []), [0]);
  assert.deepEqual(cpuSet(2, pairs, [[0, 1]]), [2, 3]);
  assert.deepEqual(cpuSet(4, pairs, [[2, 3]]), [0, 1, 4, 5]);
  // A pair another set half holds gives its free thread before a free core is split.
  assert.deepEqual(cpuSet(1, pairs, [[0]]), [1]);
  assert.deepEqual(cpuSet(3, pairs, [[0]]), [1, 2, 3]);
  assert.deepEqual(cpuSet(2, pairs, [[0]]), [2, 3]); // a whole free core before the half pair
  // #343: a worker in a slot of CPUs 0-4 (pairs 0-1, 2-3, 4-5): CPU 4 is a core of its own here. A
  // one-CPU run takes it and keeps the pairs whole; the lowest CPU is not always first.
  const slot = [[0, 1], [2, 3], [4]];
  assert.deepEqual(cpuSet(1, slot, []), [4]);
  assert.deepEqual(cpuSet(1, slot, [[4]]), [0]);
  assert.deepEqual(cpuSet(2, slot, []), [0, 1]);
  assert.deepEqual(cpuSet(99, pairs, []), [0, 1, 2, 3, 4, 5, 6, 7]); // all there is
});

test('sets past the cores: the cores held by the fewest sets, then the lowest', () => {
  const held = [[0, 1, 2, 3], [4, 5], [0, 1]];
  assert.deepEqual(cpuSet(2, pairs, held), [6, 7]); // no set on 6-7
  assert.deepEqual(cpuSet(4, pairs, held), [2, 3, 6, 7]); // then the ones held once, the lowest first
  assert.deepEqual(cpuSet(2, pairs, [...held, [6, 7]]), [2, 3]);
});

test('sets overlap when a CPU is in two', () => {
  assert.equal(overlap(['0-3', '4-5']), false);
  assert.equal(overlap(['0-3', '3-5']), true);
  assert.equal(overlap([]), false);
});
