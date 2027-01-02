// #353: a worker follows the server's commit by itself. It fetches the server's tar beside its app
// folder, and at the first moment no run of its own is between its claim and its launch (a restart
// loses such a run, #91) it swaps the folders and quits as a TERM does: its service starts it again,
// and the new worker re-attaches every launched run. Only an app made by `git archive` (version.txt
// holds its commit) updates itself; a checkout is updated by git.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SHA = /^[0-9a-f]{40}$/;
export const RETRY_MS = 5 * 60_000; // a failed fetch or check is tried again after this
const short = (s) => s.slice(0, 7);
const versionOf = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, 'version.txt'), 'utf8').trim();
  } catch {
    return '';
  }
};

// The moment a restart loses nothing: every run launched, none launching.
export const restartable = (runs, launching) => launching === 0 && runs.every((r) => r.launched);

// The update of the app in `app`, which runs commit `from`. fetchTar(sha) → a Buffer of `git archive sha`.
export function updater({ app, from, fetchTar, now = Date.now, say = () => {} }) {
  const archived = SHA.test(versionOf(app)) && versionOf(app) === from;
  let to = null; // the commit it goes to
  let phase = null; // fetching | waiting (ready, for the safe moment) | failed
  let error = null;
  let retryAt = 0;
  let next = null;
  const prepare = async (sha) => {
    phase = 'fetching';
    error = null;
    const dir = `${app}.next-${short(sha)}`;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      const tar = await fetchTar(sha);
      const x = spawnSync('tar', ['-x', '-C', dir], { input: tar, timeout: 120_000 });
      if (x.status !== 0) throw new Error(`tar: ${String(x.stderr || x.error?.message || x.status).trim()}`);
      if (versionOf(dir) !== sha) throw new Error(`its version.txt says ${versionOf(dir) || 'nothing'}, not ${short(sha)}`);
      // Its config and anything else of this machine's own.
      if (fs.existsSync(path.join(app, 'local'))) fs.cpSync(path.join(app, 'local'), path.join(dir, 'local'), { recursive: true, preserveTimestamps: true });
      if (to !== sha) return void fs.rmSync(dir, { recursive: true, force: true }); // the server moved on meanwhile
      next = dir;
      phase = 'waiting';
      say(`update to ${short(sha)}: ready, waits for a moment no run is in its setup`);
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      if (to !== sha) return;
      phase = 'failed';
      error = String(e.message).split('\n')[0].slice(0, 200);
      retryAt = now() + RETRY_MS;
      say(`update to ${short(sha)} failed: ${error}; again in ${RETRY_MS / 60_000} min`);
    }
  };
  return {
    archived,
    // The server's commit, from each beat's reply.
    offer(sha) {
      if (!archived || !SHA.test(sha ?? '') || sha === from) {
        to = phase = error = next = null;
        return;
      }
      if (sha === to && (phase !== 'failed' || now() < retryAt)) return;
      if (sha !== to) say(`the server runs jobq ${short(sha)}: updating from ${short(from)}`);
      to = sha;
      next = null;
      void prepare(sha);
    },
    // No new claim while it waits: a claim would start a setup, and hold the swap back.
    holdsClaims: () => phase === 'waiting',
    // What the beat says (null: no update under way).
    status: (setups) => (to ? { to, phase, ...(phase === 'waiting' ? { setups } : {}), ...(error ? { error, retryAt } : {}) } : null),
    // Swaps the folders once ready; true: the caller quits now. The old app stays as <app>.prev-<from7>.
    swap() {
      if (phase !== 'waiting' || !next) return false;
      const prev = `${app}.prev-${short(from)}`;
      fs.rmSync(prev, { recursive: true, force: true });
      fs.renameSync(app, prev);
      fs.renameSync(next, app);
      say(`updated to ${short(to)} (the old app at ${prev}): restarting, the runs go on`);
      return true;
    },
  };
}
