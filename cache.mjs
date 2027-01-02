// One worker owns the cache tree. A run registers its directory before it can
// start, waits for any current tidy, and stays registered until process cleanup.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { posix } from './paths.mjs';

export function cacheDir(home, repo) {
  const key = crypto.createHash('sha256').update(repo.toLowerCase()).digest('hex');
  return posix(path.join(home, 'cache', key));
}

// A cache's key, however its path is spelled (#151): its last name, in lower case.
const keyOf = (dir) => posix(dir).split('/').pop().toLowerCase();

async function directory(dir) {
  await fs.mkdir(dir, { recursive: true });
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error(`cache path is not a directory: ${dir}`);
}

// An entry's bytes, counting regular files without following links, and its newest modification
// time, its own and everything's inside (#151): a build folder written to deep inside is in use.
async function measure(file, stat) {
  let size = stat.isFile() ? stat.size : 0;
  let time = stat.mtimeMs;
  if (stat.isDirectory()) {
    for (const name of await fs.readdir(file)) {
      const child = path.join(file, name);
      const m = await measure(child, await fs.lstat(child));
      size += m.size;
      time = Math.max(time, m.time);
    }
  }
  return { size, time };
}

// A cache's top-level entries, each evicted as a unit: { entries: [{ file, size, time }], whole }. An
// empty one is left out: it is never evicted. whole: every entry was read (else not remembered, #167).
async function walk(dir, say) {
  const entries = [];
  let whole = true;
  for (const name of await fs.readdir(dir)) {
    const file = path.join(dir, name);
    try {
      const { size, time } = await measure(file, await fs.lstat(file));
      if (size) entries.push({ file, size, time });
    } catch (e) {
      whole = false;
      say(`cache: ${e.message}`);
    }
  }
  return { entries, whole };
}

// The worker's caches (#151). A job's start waits on any tidy, so a tidy walks only a cache that may
// have changed since it was last walked: one a run has prepared since, or one that was busy. The
// rest it trims from what it knows. prepare(dir): a run is about to use dir.
export function makeCaches() {
  const known = new Map(); // key -> its entries when last walked
  return {
    async prepare(dir) {
      known.delete(keyOf(dir));
      await directory(path.dirname(dir));
      await directory(dir);
    },
    tidy: (cfg, busy, say) => tidyCaches(cfg, busy, say, known),
  };
}

// Trims idle caches to cacheRepoBytes each, then to cacheBytes in all, oldest entries first. A busy
// cache (by key) is neither walked nor touched. known: entries of caches walked before (makeCaches);
// without it, every idle cache is walked. Returns { removed: entries, walked: caches }.
export async function tidyCaches({ home, cacheRepoBytes, cacheBytes }, busy, say = () => {}, known = new Map()) {
  const root = path.join(home, 'cache');
  const busyKeys = new Set([...busy].filter(Boolean).map(keyOf));
  const lists = new Map(); // key -> its entries, for this tidy
  let removed = 0;
  let walked = 0;
  try {
    if (!(await fs.lstat(root)).isDirectory()) return { removed, walked };
    for (const d of await fs.readdir(root, { withFileTypes: true })) {
      if (!d.isDirectory() || !/^[a-f0-9]{64}$/.test(d.name)) continue;
      if (busyKeys.has(d.name)) {
        known.delete(d.name); // its run may change it: walked again once idle
        continue;
      }
      let list = known.get(d.name);
      if (!list) {
        const w = await walk(path.join(root, d.name), say);
        walked++;
        list = w.entries;
        if (w.whole) known.set(d.name, list); // one that could not be read whole is walked again next time
      }
      lists.set(d.name, list);
    }
  } catch (e) {
    if (e.code !== 'ENOENT') say(`cache: ${e.message}`);
    return { removed, walked };
  }
  const entries = [...lists].flatMap(([key, list]) => list.map((e) => ({ ...e, key })));
  const sizes = new Map([...lists].map(([key, list]) => [key, list.reduce((a, e) => a + e.size, 0)]));
  let total = [...sizes.values()].reduce((a, n) => a + n, 0);
  entries.sort((a, b) => a.time - b.time);
  for (const perRepo of [true, false]) {
    for (const entry of entries) {
      const { key, file, size } = entry;
      if (entry.tried || (perRepo ? sizes.get(key) <= cacheRepoBytes : total <= cacheBytes)) continue;
      entry.tried = true;
      try {
        await fs.rm(file, { recursive: true, force: true });
        // none after a failed removal (or never remembered): stays none, so walked again
        known.set(key, known.get(key)?.filter((e) => e.file !== file));
        sizes.set(key, sizes.get(key) - size);
        total -= size;
        removed++;
      } catch (e) {
        known.delete(key); // part of it may be gone: walked again next time
        say(`cache: ${e.message}`);
      }
    }
  }
  return { removed, walked };
}
