// What a machine offers (#114): its worker checks, and the server trusts that report, never a
// hand-written list. Config may only take a capability away (the server's `never`).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const CHECKS = ['android-sdk', 'browser', 'dotnet', 'gpu', 'pid-namespaces', 'webkit', 'xcode'];
export const CAPS_EVERY = 180_000; // gh's cadence: a tool installed or removed shows within 3 min
const PROBE_TIMEOUT = 120_000; // a check that hangs (xcodebuild's first start) keeps the last state
export const CAPS_SH = fileURLToPath(new URL('./caps.sh', import.meta.url));
// The needs a job may state: a capability some worker checks, gh-push (#97) or a secrets folder.
export const knownNeed = (n) => CHECKS.includes(n) || n === 'gh-push' || /^secrets:[\w.-]{1,32}$/.test(n);

const NOTHING = 'its check said nothing';
// caps.sh's lines: "<name> ok|no <why>", and "env NAME=value" for a tool found on its default path.
// A check that said nothing is missing, saying so.
export function parseCaps(out) {
  const caps = {};
  const env = {};
  for (const l of out.replace(/\r/g, '').split('\n')) {
    const e = /^env ([A-Z_][A-Z0-9_]*)=(.+)$/.exec(l);
    if (e) env[e[1]] = e[2];
    const c = /^([a-z][a-z0-9-]*) (ok|no) (.*)$/.exec(l);
    if (c && CHECKS.includes(c[1])) caps[c[1]] = { ok: c[2] === 'ok', why: c[3].slice(0, 200) };
  }
  for (const n of CHECKS) caps[n] ??= { ok: false, why: NOTHING };
  return { caps, env };
}

// secrets:<name>: its folder (the worker config's) is there and holds a file. A README is not a
// secret: skipped, and said so when nothing else is there (#144 N12).
export function secretCaps(secrets = {}) {
  const out = {};
  for (const [name, dir] of Object.entries(secrets)) {
    let all = [];
    try {
      all = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name);
    } catch {}
    const readmes = all.filter((f) => /^README/i.test(f));
    const files = all.length - readmes.length;
    const skipped = readmes.length ? ` (${readmes.sort().join(', ')} skipped)` : '';
    out[`secrets:${name}`] = files ? { ok: true, why: `${files} in ${dir}` } : { ok: false, why: `${dir}: ${fs.existsSync(dir) ? 'no secret file' + skipped : 'missing'}` };
  }
  return out;
}

// { code, out, err } (err: stderr's first 1 KB, for docker's own failure); null when it would not
// finish (killed) or could not start.
const runOut = (cmd, args, env) =>
  new Promise((resolve) => {
    const p = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err = (err + d).slice(0, 1024)));
    const t = setTimeout(() => p.kill('SIGKILL'), PROBE_TIMEOUT);
    p.on('error', () => (clearTimeout(t), resolve(null)));
    p.on('close', (code, sig) => (clearTimeout(t), resolve(sig ? null : { code, out, err })));
  });

// The checks run as a job would: the machine's prelude sourced first (its names for tools), then
// caps.sh in the same shell. $1.. are the checks.
const PROBE = '[ -z "$JOBQ_CAPS_PRELUDE" ] || . "$JOBQ_CAPS_PRELUDE" >/dev/null 2>&1 </dev/null; . "$JOBQ_CAPS_SH"';

// On the host, in a job's env (env: the worker's jobEnv); null when it would not finish.
// draws: the chip a browser must be seen to draw on (#401).
export async function hostProbe({ bash, prelude, env, draws = null }) {
  const r = await runOut(bash, ['-c', PROBE, 'caps', ...CHECKS], { ...env, JOBQ_CAPS_HOME: os.homedir(), JOBQ_CAPS_SH: CAPS_SH.replace(/\\/g, '/'), JOBQ_CAPS_PRELUDE: prelude ? prelude.replace(/\\/g, '/') : '', ...(draws && { JOBQ_CAPS_DRAWS: draws }) });
  return r === null ? null : parseCaps(r.out);
}

// What every container of a docker worker shares, a job's and its check's (#144 N3): the config's
// hostname and volumes (where a host SDK or fonts come in), and the entry its kind runs through,
// after the image's own entrypoint. The worker's dockerArgs and the check both build on it.
export function containerShared(d = {}, kind = 'other') {
  return {
    hostname: d.hostname ? ['--hostname', d.hostname] : [],
    volumes: (d.volumes ?? []).flatMap((v) => ['-v', v]),
    entry: d.entry?.[kind] ?? d.entry?.other ?? [],
  };
}

// In a docker worker's image (a job's tools are the image's), as a job of kind other runs: the
// image's entrypoint and the config's entry, its volumes and env (docker: the worker config's). One
// throwaway container, no network: the checks read files and ask versions. Named, so a check that
// would not finish is removed. No jobq.machine label: a starting worker's sweep (dockerCleanup)
// would remove its own first check.
export function dockerProbeArgs({ tag, prelude, docker = {}, name }) {
  const shared = containerShared(docker);
  const a = ['run', '--rm', '--pull', 'never', '--network', 'none', '--memory', '1g'];
  if (name) a.push('--name', name);
  a.push(...shared.hostname);
  a.push('--mount', `type=bind,src=${CAPS_SH},dst=/jobq-caps.sh,readonly`, '-e', 'JOBQ_CAPS_SH=/jobq-caps.sh');
  if (prelude) a.push('--mount', `type=bind,src=${prelude},dst=/jobq-caps-prelude.sh,readonly`, '-e', 'JOBQ_CAPS_PRELUDE=/jobq-caps-prelude.sh');
  a.push(...shared.volumes);
  for (const [k, v] of Object.entries(docker.env ?? {})) a.push('-e', `${k}=${v}`);
  return [...a, tag, ...shared.entry, 'bash', '-c', PROBE, 'caps', ...CHECKS];
}
// exec(cmd, args, env): { code, out }, null when it would not finish (runOut). Each why names the image
// checked: caps are the machine's, from one image (the last run, else the newest), never per lockfile.
// A container that ended before any check said anything says so, with its exit (#176): its entrypoint
// may need the network a job has and the check has not.
export async function dockerProbe(o, exec = runOut) {
  const name = `jobq-caps-${o.machine}-${crypto.randomBytes(4).toString('hex')}`;
  const res = await exec('docker', dockerProbeArgs({ ...o, name }), process.env);
  if (res === null) {
    await exec('docker', ['rm', '-f', name], process.env);
    return null;
  }
  const r = parseCaps(res.out);
  const silent = Object.values(r.caps).every((c) => c.why === NOTHING);
  // Exit 125 is docker's own: no container ran (its daemon down, a bad -v, no such image) (#186). Its
  // line says why, not a WARNING before it (#195 review); only warnings, the first.
  const lines = (res.err ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const said = lines.find((l) => /^(docker: |Error)/.test(l)) ?? lines[0] ?? '';
  const failed = !silent || !res.code ? null
    : res.code === 125 ? `docker could not run it (exit 125)${said ? `: ${said}` : ''}`
    : `the container exited ${res.code} before any check (its entrypoint?)`;
  // The why is cut, never the image; the tag is cut as caps.sh cuts every place a reason names (at),
  // from its start past 60, so the why still says something and the tag itself is kept (#203).
  const where = ` (in ${o.tag.length > 60 ? '…' + o.tag.slice(-59) : o.tag})`;
  for (const c of Object.values(r.caps)) c.why = (failed ?? c.why).slice(0, 200 - where.length) + where;
  return r;
}

// A docker worker's image to check: the one it last ran (use(tag)) while docker still has it, else
// the newest docker lists. list(): docker images' answer, { code, out }; probeTag(tag): the checks in
// that image. Only an answer that succeeded names an image, and only by <image>:<tag> lines: Docker
// not up yet (a PC's at boot) keeps the last state and is asked again next round.
const TAGGED = /^[a-z0-9][a-z0-9._/:-]*:\w[\w.-]{0,127}$/;
export function dockerCaps({ list, probeTag }) {
  let tag = null;
  let why = 'checking (no image yet)';
  return {
    use: (t) => (t !== tag ? ((tag = t), true) : false),
    waiting: () => why,
    probe: async () => {
      const r = await list();
      if (r.code !== 0) {
        why = `checking (docker images: ${r.out.replace(/\r/g, '').split('\n').find(Boolean)?.slice(0, 160) ?? `exit ${r.code}`})`;
        return null;
      }
      const tags = r.out.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter((l) => TAGGED.test(l));
      if (!tags.includes(tag)) tag = tags[0] ?? null;
      if (tag) return probeTag(tag);
      why = 'no image to check: none built yet, or it was pruned';
      return { caps: Object.fromEntries(CHECKS.map((n) => [n, { ok: false, why }])), env: {} };
    },
  };
}

// The watcher: checks at the start and every `every` ms in the background, never in a beat. A probe
// that would not finish keeps the last state. status(): { name: { ok, why } } for the beat; env():
// what a job's env gets (a tool found on its default path). A docker worker checks the image it
// last ran (image(tag)), or the newest it has at the start; with none, it says so.
export function capsWatcher({ probe, secrets = {}, every = CAPS_EVERY, waiting = 'checking' }) {
  let caps = null;
  let env = {};
  let running = null;
  let again = false; // asked again while a check runs (a new image): once more after it
  const check = () => {
    if (running) return (again = true), running;
    return (running = (async () => {
      try {
        do {
          again = false;
          const r = await probe();
          if (r) ({ caps, env } = r);
        } while (again);
      } finally {
        running = null;
      }
    })());
  };
  void check();
  setInterval(check, every).unref();
  return {
    check,
    status: () => ({ ...(caps ?? Object.fromEntries(CHECKS.map((n) => [n, { ok: false, why: typeof waiting === 'function' ? waiting() : waiting }]))), ...secretCaps(secrets) }),
    env: () => env,
  };
}
