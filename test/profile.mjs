// The machine's own profile, which no test may reach (a rule since 14 Dec 2026): its home, APPDATA,
// LOCALAPPDATA, XDG folders, GitHub CLI config, keyring. A test's children get a fixture profile
// (fixtureProfile), and assertNoRealProfile fails a test whose checks named a path in the real one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WIN = process.platform === 'win32';
// One spelling for paths in any text: forward slashes, Git bash's /c/ as c:/, and on Windows one case.
const norm = (s) => {
  const t = s.replace(/\\/g, '/').replace(/(^|[\s('"=:,;])\/([a-zA-Z])\//g, (_, pre, d) => `${pre}${d}:/`);
  return WIN ? t.toLowerCase() : t;
};
const dirOf = (p) => norm(path.resolve(p)).replace(/\/+$/, '');
const env = process.env;
export const REAL_PROFILE = [...new Set([os.homedir(), env.HOME, env.USERPROFILE, env.APPDATA, env.LOCALAPPDATA, env.XDG_CACHE_HOME, env.XDG_CONFIG_HOME, env.GH_CONFIG_DIR]
  .filter(Boolean).map(dirOf))];
// Fixtures live in the temp folder, which on Windows is inside LOCALAPPDATA: a path there is a fixture's.
// The code under test may sit in a home too (a test machine may run a copy in one): its own files are
// not the profile.
const TMP = dirOf(os.tmpdir());
const REPO = dirOf(fileURLToPath(new URL('..', import.meta.url)));

// Every profile variable a child (a worker, caps.sh, git, gh) reads. Unset, a child finds the real one
// anyway (node's os.homedir() falls back to the account's profile folder).
export const PROFILE_VARS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR'];

// Each of PROFILE_VARS, pointing into dir.
export function fixtureProfile(dir) {
  const home = path.join(dir, 'home');
  const e = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GH_CONFIG_DIR: path.join(home, '.config', 'gh'),
  };
  for (const d of Object.values(e)) fs.mkdirSync(d, { recursive: true });
  return e;
}

// A guard for the real profile's folders (real), where the folders in own (the fixtures' temp folder,
// the code under test) are not the profile even inside it.
export function profileGuard(real, own) {
  const ours = (t, i) => own.some((d) => t.startsWith(d + '/', i) || t.startsWith(d, i) && !/[\w.-]/.test(t[i + d.length] ?? ''));
  // A path cut short with '…' (the worker cuts what it says, #323): ours when all of it that shows leads
  // to one of own's folders.
  const cutOurs = (t, i) => {
    const shown = t.slice(i).match(/^[^\s)'",;…]*(?=…)/)?.[0];
    return shown !== undefined && own.some((d) => (d + '/').startsWith(shown));
  };
  // Throws when text names a path in the real profile (outside the temp folder fixtures live in).
  const assertNoRealProfile = (text, what) => {
    const t = norm(String(text));
    for (const r of real) {
      for (let i = t.indexOf(r); i !== -1; i = t.indexOf(r, i + 1)) {
        if (i > 0 && /[\w.-]/.test(t[i - 1])) continue; // part of a longer name
        const after = t[i + r.length];
        if (after !== undefined && !/[/\s)'",:;]/.test(after)) continue;
        if (ours(t, i) || cutOurs(t, i)) continue;
        throw new Error(`${what} reached the real profile (${r}): ${String(text).slice(Math.max(0, i - 60), i + r.length + 80)}`);
      }
    }
  };
  return { ours, assertNoRealProfile };
}
const guard = profileGuard(REAL_PROFILE, [TMP, REPO]);
const ours = guard.ours;
export const assertNoRealProfile = guard.assertNoRealProfile;

// A child's PATH: none of the real profile's folders (npm's, WindowsApps), but this node's own.
export function isolatedPath(p = process.env.PATH ?? process.env.Path ?? '') {
  const node = path.dirname(process.execPath);
  return p.split(path.delimiter).filter((d) => d && (dirOf(d) === dirOf(node) || ours(dirOf(d), 0) || !REAL_PROFILE.some((r) => (dirOf(d) + '/').startsWith(r + '/')))).join(path.delimiter);
}

// Throws unless every profile variable is set, and no variable but PATH (see isolatedPath) names the
// real profile: what a child is about to be started with.
export function assertIsolatedEnv(e, what) {
  for (const [k, v] of Object.entries(e)) if (!/^path$/i.test(k)) assertNoRealProfile(`${k}=${v}`, `${what}'s env`);
  for (const k of PROFILE_VARS) if (!e[k]) throw new Error(`${what}: ${k} is not set: its child would find the real profile`);
  for (const d of String(e.PATH ?? e.Path ?? '').split(path.delimiter)) if (d && dirOf(d) !== dirOf(path.dirname(process.execPath))) assertNoRealProfile(d, `${what}'s PATH`);
}

// What a child gets: only what the OS and git need, a profile of its own in dir (never the machine's:
// its home, LOCALAPPDATA's browsers, gh's login), and a JOBQ_ variable a job must never see.
const KEEP_ENV = ['SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'ComSpec', 'PATHEXT', 'LANG'];
export function childEnv(dir) {
  const e = { ...Object.fromEntries(KEEP_ENV.filter((k) => env[k] !== undefined).map((k) => [k, env[k]])), PATH: isolatedPath(), ...fixtureProfile(path.join(dir, 'profile')), JOBQ_PROBE: 'must-not-reach-a-job' };
  assertIsolatedEnv(e, 'a test child');
  return e;
}
