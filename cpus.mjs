// A run's CPU set (#253): its threads stay on its own cores, as many as its cap, apart from the other
// runs' while they fit. A time quota alone let a browser's thread pool (SwiftShader starts one per
// CPU) spread over every CPU, use up its quota early in each period, then stall until the next one.
// One allocator for every runner; each runner only turns the set into its own form (taskset -c, docker
// --cpuset-cpus).
import fs from 'node:fs';

// "0-3,8,10-11" <-> [0, 1, 2, 3, 8, 10, 11], as taskset, docker and /proc write them.
export const cpuList = (s) => s.trim().split(',').filter(Boolean).flatMap((p) => {
  const [a, b = a] = p.split('-').map(Number);
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
});
export const cpuText = (cpus) => cpus.reduce((out, c, i) => {
  if (i && c === cpus[i - 1] + 1) out[out.length - 1][1] = c;
  else out.push([c, c]);
  return out;
}, []).map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(',');
export const CPU_TEXT = /^\d+(-\d+)?(,\d+(-\d+)?)*$/;

// This machine's cores on Linux: the worker's own CPUs, grouped by SMT siblings (two CPUs of one core
// share it, so a set takes both). Null elsewhere: a Mac has no hard affinity.
export function linuxCores(status = fs.readFileSync('/proc/self/status', 'utf8'), siblings = (c) => fs.readFileSync(`/sys/devices/system/cpu/cpu${c}/topology/thread_siblings_list`, 'utf8')) {
  const mine = cpuList(/^Cpus_allowed_list:\s*(.+)$/m.exec(status)[1]);
  const cores = new Map();
  for (const c of mine) {
    let key;
    try {
      key = siblings(c).trim();
    } catch {
      key = String(c); // no topology: each CPU its own core
    }
    (cores.get(key) ?? cores.set(key, []).get(key)).push(c);
  }
  return [...cores.values()];
}

// The set for a run that may use n CPUs: exactly n (#268), from CPUs no running set holds: whole free
// cores first (the lowest), then the free thread of a pair another set half holds, then a free core
// split for what is left. No CPU is shared; SMT siblings may be. Past the free CPUs (a run from before
// the plan counted CPUs) the ones held by the fewest sets, then the lowest. held: the running sets, as
// CPU lists.
export function cpuSet(n, cores, held) {
  const busy = new Set(held.flat());
  const out = [];
  const take = (cs) => { for (const c of cs) if (out.length < n && !out.includes(c)) out.push(c); };
  const freeOf = (core) => core.filter((c) => !busy.has(c));
  const whole = cores.filter((core) => freeOf(core).length === core.length);
  for (const core of whole) if (n - out.length >= core.length) take(core);
  take(cores.filter((core) => !whole.includes(core)).flatMap(freeOf));
  take(whole.flat());
  const count = (c) => held.filter((s) => s.includes(c)).length;
  take(cores.flat().sort((a, b) => count(a) - count(b) || a - b));
  return out.sort((a, b) => a - b);
}

// Whether any CPU is in two of these sets (texts): the page says "sets overlap".
export function overlap(texts) {
  const seen = new Set();
  for (const c of texts.flatMap(cpuList)) {
    if (seen.has(c)) return true;
    seen.add(c);
  }
  return false;
}
