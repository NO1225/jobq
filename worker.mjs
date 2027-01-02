#!/usr/bin/env node
// jobq worker: one per machine, started by the server's keeper over ssh.
// It claims jobs, checks their commit out in a slot worktree, runs them capped, beats every few
// seconds with their logs, and reports each result once every process of the job is dead.
//   node worker.mjs <config.json>
import { cacheDir, makeCaches } from './cache.mjs';
import { posix } from './paths.mjs';
import { github } from './github.mjs';
import { capsWatcher, hostProbe, dockerProbe, dockerCaps, containerShared } from './caps.mjs';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeVitals, sourceWarning } from './vitals.mjs';
import { ownOnly } from './ownonly.mjs';
import { finder } from './mask.mjs';
import { readTrace, traceLines, traceScript, selfTraced, noTrace, SELF_TRACED } from './steps.mjs';
import { maxOf } from './kinds.mjs';
import { cpuSet, cpuText, linuxCores } from './cpus.mjs';
import { noSet } from './plan.mjs';
import { JOBQ } from './version.mjs';
import { updater, restartable } from './update.mjs';

const WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A rename over a file is refused on Windows while another process has that file open (an AV scan, the
// indexer, a reader): it is tried again a little (0.7 s in all), and a failure is given back, never
// thrown (#219).
export const REPLACE_TRIES = 8;
const pauseSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function replaceFile(from, to, { rename = fs.renameSync, pause = pauseSync } = {}) {
  for (let i = 1; ; i++) {
    try {
      rename(from, to);
      return null;
    } catch (e) {
      if (i >= REPLACE_TRIES || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) return e;
      pause(25 * i);
    }
  }
}
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const LOG_CHUNK = 256 << 10; // the most log bytes per run per beat (the server's limit)
const LOG_HEAD = 40 << 20; // a log streams up to this; past it only its last LOG_TAIL bytes are kept
const LOG_TAIL = 10 << 20;
const KILL_AFTER = 10_000; // TERM, then KILL this long after
const UPLOAD_TRIES = 5; // of one piece
const UPLOAD_PIECE = 4 << 20;
const UPLOAD_RATE = 512 << 10; // bytes a second an upload may be expected to manage, at the least

// ---- config: { machine, url, tokenFile, home, runner: plain|systemd|docker, bash,
//   (any repo runs, #87: its bare is <home>/repos/<owner>/<name>.git, made on first use)
//   env, prelude, tmp, vitals (wsl|windows|linux|mac|none), temps (the temperatures file wsl and windows
//   read), smctemp, beatMs,
//   docker: { image, imageFiles, imageLabel?, hostname?, volumes?, entry?, env?, memory?, pids?, shares?, user? }
//     (the docker runner: the image's name; the files of the job's tree it is built from, by name into
//     the build context, one of them the Dockerfile, hashed for its tag; the label of its layers, for
//     the prune; the container's hostname and volumes ("name:/path"); the image's command before
//     `bash /jobq/run.sh`, per kind ({ spec: [...], other: [...] }: other for every other kind); env
//     to set inside, whose values may name the run's $JOBQ_* (JOBQ_TIMEOUT: its time limit, minutes);
//     user: whom its job runs as, "uid:gid" or "worker" (#102; unset: the image's USER)),
//   secrets: { "<name>": "<folder, one file per secret>" } } (a job's need secrets:<name>),
//   yieldToUser: true on a Mac someone works at (#321): each plain run starts under taskpolicy -b
//     (background QoS: the efficiency cores, throttled I/O) and nice 10, so their desktop stays quick;
//     off on a machine that only runs jobs (it slows a run whenever the machine is busy),
//   capsEvery: ms between the checks of what the machine offers (#114; 3 min),
//   cscRoot: the folder whose Microsoft.NET holds the .NET Framework's csc (Windows; %SystemRoot%). It is
//     for tests: a test cannot give the worker a fake SystemRoot, as its own child processes need the real one,
//   prelude: a bash file each run sources before its command (this machine's own names for the
//     JOBQ_* the run gets)
const expand = (s) => (typeof s === 'string' ? s.replace(/^~(?=$|[\\/])/, os.homedir()).replace(/\$\{?(\w+)\}?/g, (_, k) => process.env[k] ?? '') : s);
const mapValues = (o, f) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, f(v)]));
export function loadConfig(file) {
  const c = { cacheRepoBytes: 4 * 1024 ** 3, cacheBytes: 8 * 1024 ** 3, runner: 'plain', bash: 'bash', beatMs: 5000, vitals: 'none', docker: {}, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  for (const k of ['machine', 'url', 'tokenFile', 'home']) if (!c[k]) throw new Error(`${file}: ${k} is missing`);
  if (c.repos !== undefined) throw new Error(`${file}: repos: jobq runs any repo (#87): a repo's bare is <home>/repos/<owner>/<name>.git, made on first use; remove it`);
  for (const k of ['home', 'tokenFile', 'tmp', 'bash', 'smctemp', 'temps', 'prelude']) c[k] = expand(c[k]);
  for (const k of ['cacheRepoBytes', 'cacheBytes'])
    if (!Number.isSafeInteger(c[k]) || c[k] < 0) throw new Error(`${file}: ${k} must be a nonnegative integer`);
  if (c.runner === 'docker') {
    const d = c.docker;
    if (typeof d.image !== 'string' || !d.image || !Array.isArray(d.imageFiles) || !d.imageFiles.length || !d.imageFiles.every((f) => typeof f === 'string'))
      throw new Error(`${file}: docker.image: the image's name, and docker.imageFiles: the files of the job's tree it is built from`);
    if (d.entry !== undefined && !(d.entry && typeof d.entry === 'object' && Object.values(d.entry).every((v) => Array.isArray(v) && v.every((x) => typeof x === 'string'))))
      throw new Error(`${file}: docker.entry: a command (a list) per kind`);
    if (d.user !== undefined && !(d.user === 'worker' || (typeof d.user === 'string' && /^\d+:\d+$/.test(d.user))))
      throw new Error(`${file}: docker.user: "uid:gid", or "worker" (the worker's own, on a Linux host)`);
    if (d.user === 'worker' && process.platform !== 'linux') throw new Error(`${file}: docker.user "worker" is the worker's own uid:gid: a Linux host only`);
    // A Linux host's mounts are the worker's own folders: a job as another uid could leave what the
    // worker cannot remove, and could not read its gh login (review of #281).
    if (d.user && d.user !== 'worker' && process.platform === 'linux' && d.user !== ownUser())
      throw new Error(`${file}: docker.user on a Linux host is "worker" (or its own uid:gid): the run's host folders and its gh login are the worker's`);
  }
  if (c.yieldToUser !== undefined && typeof c.yieldToUser !== 'boolean') throw new Error(`${file}: yieldToUser: true or false`);
  if (c.yieldToUser && (process.platform !== 'darwin' || c.runner !== 'plain'))
    throw new Error(`${file}: yieldToUser: a Mac's plain runner only (taskpolicy)`);
  c.env = mapValues(c.env, expand);
  c.secrets = mapValues(c.secrets, expand);
  c.url = c.url.replace(/\/$/, '');
  return c;
}

// ---- pieces with no state (tested on their own)

// A plain run's command line on a machine whose user comes first (#321): taskpolicy and nice each
// exec the next, so the leader's pid stays the one spawned.
export const yielding = (cfg, argv) => {
  const [cmd, ...args] = cfg.yieldToUser ? ['taskpolicy', '-b', 'nice', '-n', '10', ...argv] : argv;
  return [cmd, args];
};

// What a log must never show: each secret file whole and each of its lines (a key file's body
// line by line), from every folder. A README holds notes, not a secret. A text file over 4 KB (a
// long cert chain) is hidden by its lines only, and one over 64 KB not at all (a stray log would be
// thousands of secrets in one pattern on every write); a binary file, or anything but a plain file
// (a folder, a pipe that would block the read), is not read; under 8 characters one cannot be told
// from ordinary text. warn says which are not hidden. Jobs read the files themselves; the worker
// only reads them to clean the logs.
const SECRET_MAX = 4 << 10;
const SECRET_FILE_MAX = 64 << 10;
export function secretValues(dirs, warn = () => {}) {
  const out = [];
  for (const dir of Object.values(dirs ?? {})) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (/^readme/i.test(n)) continue;
      const f = path.join(dir, n);
      let b;
      try {
        const st = fs.statSync(f);
        if (!st.isFile()) { warn(`${f}: not a plain file: not read, nothing in it is hidden in logs`); continue; }
        if (st.size > SECRET_FILE_MAX) { warn(`${f}: over ${SECRET_FILE_MAX >> 10} KB, not hidden in logs`); continue; }
        b = fs.readFileSync(f);
      } catch { continue; }
      if (b.includes(0)) { warn(`${f}: binary, not hidden in logs`); continue; }
      const text = b.toString('utf8');
      const big = b.length > SECRET_MAX;
      if (big) warn(`${f}: over ${SECRET_MAX >> 10} KB: only its lines are hidden in logs`);
      else if (text.trim().length < 8) warn(`${f}: under 8 characters, not hidden in logs`);
      out.push(...(big ? [] : [text.trim()]), ...text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length >= 8));
    }
  }
  return out;
}

// The job's environment: the worker's own minus JOBQ_* (never the token's file or the server), the
// machine's, then jobq's for this run: JOBQ_CORES (its reservation), JOBQ_CAP (what its cap allows,
// whole cores), JOBQ_GPU (1: placed with the GPU's pages, #339), JOBQ_PORT (the first of its 20 ports) and JOBQ_PAIR (the
// folder its pair shares: files a --same-machine follower takes, #47). JOBQ_RUN comes at
// the launch. The machine's prelude maps them to its tools' names.
// The names jobq gives a run (#98): only jobq sets them, so a run with no port, pair or repo has none.
const RUN_NAMES = ['JOBQ_CORES', 'JOBQ_CAP', 'JOBQ_GPU', 'JOBQ_PORT', 'JOBQ_PAIR', 'JOBQ_CACHE', 'JOBQ_RUN', 'JOBQ_TIMEOUT'];
export function jobEnv(base, cfg, claim) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!/^JOBQ_/i.test(k)) env[k] = v;
  // The config's env may set its own JOBQ_ names (JOBQ_ENV for the CI hooks), never one jobq gives a run.
  for (const [k, v] of Object.entries(cfg.env ?? {})) if (!RUN_NAMES.includes(k.toUpperCase())) env[k] = v;
  for (const k of Object.keys(env)) if (/^(GH_TOKEN|GITHUB_TOKEN|GH_CONFIG_DIR)$/i.test(k)) delete env[k];
  env.JOBQ_CORES = String(claim.cost);
  env.JOBQ_CAP = String(Math.max(1, Math.round(claim.cap)));
  env.JOBQ_GPU = claim.gpu ? '1' : '0'; // #339: placed with the GPU's pages, or not
  if (claim.drawsOn) env.MESA_D3D12_DEFAULT_ADAPTER_NAME = claim.drawsOn; // #401: the chip WSL's D3D12 draws on
  if (claim.port != null) env.JOBQ_PORT = String(claim.port);
  if (claim.pair != null) env.JOBQ_PAIR = posix(path.join(cfg.home, 'pairs', String(claim.pair))); // #47
  if (claim.repo) env.JOBQ_CACHE = cacheDir(cfg.home, claim.repo);
  env.PLAYWRIGHT_SKIP_BROWSER_GC = '1'; // #444: an install adds a browser, and never takes another project's away
  if (cfg.tmp) env.TMPDIR = cfg.tmp; // fixed per machine: a build cache may key TMPDIR
  return env;
}

// Pair folders (#47) the server no longer lists (no job of their pair waits or runs) and no run
// here uses go; anything else in the folder stays.
// A folder that will not go (read-only, root-owned, locked) is said and left: the beat goes on.
export function prunePairs(dir, keep, used, { rm = fs.rmSync, say = () => {} } = {}) {
  if (!fs.existsSync(dir)) return;
  const live = new Set([...keep, ...used].map(String));
  let ds;
  try {
    ds = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return say(`pairs: ${e.message}`);
  }
  for (const d of ds)
    if (d.isDirectory() && /^\d+$/.test(d.name) && !live.has(d.name))
      try {
        rm(path.join(dir, d.name), { recursive: true, force: true, maxRetries: 3 });
      } catch (e) {
        say(`pair ${d.name}: ${e.message}`);
      }
}

// The job's bash script: in a container, its own copy of the checkout at /jobq-work first; the
// machine's prelude (it fails: the run fails); git's GitHub helpers reset (added after what the
// machine or prelude set) and gh's only for a gh-push job; the installs it needs; the command, then
// the kept files copied to $keep: only files the run wrote (not older than a stamp made just before
// the command: Linux takes file times from a coarse clock, so a file written in the stamp's tick
// has its time exactly, #38), not older ones the globs also match. trace ({ file, init }): the
// command traces its steps (#69, steps.mjs).
export const WORK = '/jobq-work';
// #286: what of a checkout's git holds refs: an earlier job's fetch (refs/remotes/origin/main), branch or
// tag, its reflogs and FETCH_HEAD. A checkout at a job's commit (HEAD, detached) needs none of them.
const REF_FILES = ['refs', 'packed-refs', 'logs', 'FETCH_HEAD', 'ORIG_HEAD'];
export function noRefs(gitDir) {
  for (const f of REF_FILES) fs.rmSync(path.join(gitDir, f), { recursive: true, force: true });
  for (const f of ['refs/heads', 'refs/tags']) fs.mkdirSync(path.join(gitDir, f), { recursive: true });
}
// A container's work copy (#48 fix 3) lasts: a volume of its slot's own (workVolume), brought to the
// job's commit (sha) as a host slot is, with checkout -f and CLEAN; its objects are the mirror's (#293). A first run, or a
// copy git cannot bring, is made fresh: the slot copied whole. Its node_modules (a volume) is never
// touched. paths: the container's folders (a test's own).
export function runScript({ container = false, sha = null, paths = {}, tools, bashDir = null, push = false, prelude = null, installs = [], pnpm = null, pmDir, pmCache, cmdFile, keepFile, keepDir, trace = null }) {
  const { src = '/src', work = WORK, objects = '/jobq-objects' } = paths;
  const lines = ['# jobq run'];
  if (container) lines.push(
    // #293: the mirror's objects only. The slot's own hold nothing a run needs (a job's commit comes into
    // the worker's repo), and their alternates are the host's path to that repo, which git here cannot use.
    `jobq_alt() { printf "%s\\n" ${sq(objects)} > ${sq(`${work}/.git/objects/info/alternates`)}; }`,
    // #286: as a host slot's, its refs are its commit's only (HEAD, detached): none of a run before.
    `jobq_norefs() { rm -rf ${REF_FILES.map((f) => sq(`${work}/.git/${f}`)).join(' ')} && mkdir -p ${sq(`${work}/.git/refs/heads`)} ${sq(`${work}/.git/refs/tags`)}; }`,
    `if [ -d ${sq(`${work}/.git`)} ] && rm -f ${sq(`${work}/.git/index.lock`)} && jobq_alt && git -C ${sq(work)} checkout -q -f --detach ${sq(sha)} && git -C ${sq(work)} clean ${CLEAN.join(' ')}; then`,
    `  echo "[jobq] work copy: kept from its slot's last run, brought to ${String(sha).slice(0, 9)}"`,
    'else',
    `  find ${sq(work)} -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} + && cp -a ${sq(src)}/. ${sq(work)}/ && jobq_alt || exit 1`,
    '  echo "[jobq] work copy: fresh from its slot"',
    'fi',
    'jobq_norefs || exit 1',
    `cd ${sq(work)} || exit 1`,
    'git rev-parse --verify HEAD >/dev/null || exit 1',
  );
  if (prelude) lines.push(`. ${sq(prelude)} || { echo "[jobq] the prelude failed" >&2; exit 1; }`);
  // A Windows folder (C:/...) goes into bash's PATH in bash's form: its colon would split it.
  const first = (dir) => (/^[A-Za-z]:/.test(dir) ? `export PATH="$(cygpath -u ${sq(dir)})":"$PATH"` : `export PATH=${sq(dir)}:"$PATH"`);
  // The command's own `bash x.sh` and `#!/usr/bin/env bash` scripts get this bash too (#189): the
  // worker's folder with only bash in it (bashShim) goes first, after the prelude and before the tools,
  // unless the first bash on PATH already is it (most Linux machines). No other tool moves.
  if (bashDir) lines.push(`[ "$(command -v bash)" = "$BASH" ] || ${first(bashDir)}`);
  if (tools) lines.push(first(tools));
  if (pnpm) lines.push(...pnpmLines(pnpm.pm, pmDir, pmCache, first));
  lines.push(
    'jobq_n=${GIT_CONFIG_COUNT:-0}',
    'export GIT_CONFIG_COUNT=$((jobq_n + 1)) "GIT_CONFIG_KEY_$jobq_n=credential.https://github.com.helper" "GIT_CONFIG_VALUE_$jobq_n="',
  );
  if (push) lines.push('export GIT_CONFIG_COUNT=$((jobq_n + 2)) "GIT_CONFIG_KEY_$((jobq_n + 1))=credential.https://github.com.helper" "GIT_CONFIG_VALUE_$((jobq_n + 1))=!gh auth git-credential"');
  for (const i of installs) {
    const lock = i.tool === 'pnpm' ? 'pnpm-lock.yaml' : 'package-lock.json';
    const install = i.tool === 'pnpm'
      ? [
          'out=$(pnpm install --frozen-lockfile 2>&1); rc=$?; printf "%s\\n" "$out"',
          // Packages installed, build scripts skipped (as on a PC): undo its workspace edit and go on.
          'if [ $rc -ne 0 ]; then if printf "%s" "$out" | grep -q ERR_PNPM_IGNORED_BUILDS; then git checkout -- pnpm-workspace.yaml; else exit $rc; fi; fi',
        ]
      : ['npm ci --no-audit --no-fund || exit $?'];
    lines.push(`cd ${sq(i.dir)} || exit 1`);
    // A seed (an image's own install): its packages when its lockfile is the job's, else the job's install.
    if (i.seed) lines.push(`if [ -d ${sq(`${i.seed}/node_modules`)} ] && cmp -s ${lock} ${sq(`${i.seed}/${lock}`)}; then`,
      `  cp -a ${sq(`${i.seed}/node_modules/.`)} node_modules/ || exit 1`, 'else', ...install, 'fi');
    else lines.push(...install);
    if (i.hashFile) lines.push(`printf %s ${sq(i.hash)} > ${sq(i.hashFile)}`);
    lines.push('cd - >/dev/null');
  }
  // The stamp in the run's own TMPDIR: a Mac's mktemp with no template ignores TMPDIR (#329).
  lines.push('stamp=$(mktemp "${TMPDIR:-/tmp}/jobq-stamp.XXXXXX")');
  if (trace) lines.push(...traceLines({ cmd: sq(cmdFile), file: sq(trace.file), init: sq(trace.init), ...(trace.cap ? { cap: trace.cap } : {}) }));
  else lines.push(`"$BASH" ${sq(cmdFile)}`, 'rc=$?');
  lines.push(
    `keep=${sq(keepDir)}`,
    // One glob a line; IFS=newline so a glob may hold spaces, and globstar for **.
    `if [ -s ${sq(keepFile)} ]; then shopt -s globstar nullglob dotglob; IFS=$'\\n'`,
    '  put() { d=$(dirname "$1"); mkdir -p "$keep/$d" && cp -p "$1" "$keep/$d/"; }',
    '  while read -r g; do for f in $g; do',
    '    if [ -d "$f" ]; then for x in "$f"/**; do [ -f "$x" ] && [ ! "$x" -ot "$stamp" ] && put "$x"; done',
    '    elif [ -f "$f" ] && [ ! "$f" -ot "$stamp" ]; then put "$f"; fi',
    `  done; done < ${sq(keepFile)}`,
    'fi',
    'rm -f "$stamp"',
    'exit $rc',
  );
  return lines.join('\n') + '\n';
}

// #292: a pnpm for the run's whole life (its installs, its command, the package scripts that call it),
// as a shim first on PATH: the one named (pm) through corepack, else npx, each with its cache in the
// repo's (dir: the run's own folder for it); none named, the pnpm on PATH, else the latest. One line says which.
function pnpmLines(pm, dir, cache, first) {
  const spec = pm ?? 'pnpm@latest';
  const shim = sq(`${dir}/pnpm`);
  const put = (via, run, as = spec) => [
    `  mkdir -p ${sq(dir)} && cat > ${shim} <<'JOBQ_PNPM' && chmod +x ${shim} || exit 1`, '#!/bin/sh', run, 'JOBQ_PNPM',
    `  echo ${sq(`[jobq] pnpm: ${as} via ${via}`)}`,
  ];
  const bare = spec.replace(/\+.*/, ''); // npm takes no corepack +sha suffix
  return [
    ...(pm ? [] : ['if jobq_pm=$(command -v pnpm); then echo "[jobq] pnpm: from PATH ($jobq_pm)"; else']),
    'if command -v corepack >/dev/null 2>&1; then',
    ...put('corepack', `COREPACK_HOME=${sq(`${cache}/corepack`)} COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_AUTO_PIN=0 exec corepack ${sq(spec)} "$@"`),
    'elif command -v npx >/dev/null 2>&1; then',
    ...put('npx', `npm_config_cache=${sq(`${cache}/npx`)} exec npx --yes ${sq(bare)} "$@"`, bare),
    `else echo ${sq(`[jobq] pnpm: ${spec} wanted, but neither corepack nor npx is on PATH`)} >&2; exit 127; fi`,
    first(dir),
    ...(pm ? [] : ['fi']),
  ];
}

// The worker's folder with only bash in it (#189): a two-line script that starts the worker's bash by
// the name bash gives itself ($BASH: on Windows in its own form), made at each start. A script, not a
// link: Windows has no links for a plain user. Its folder, for runScript's bashDir.
export function bashShim(home, bash) {
  const dir = path.join(home, 'bash');
  const self = execFileSync(bash, ['-c', 'printf %s "$BASH"'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bash'), `#!/bin/sh\nexec ${sq(self)} "$@"\n`, { mode: 0o755 });
  return dir;
}

// The run's leader (#91): the job's output and exit go to files in the run's io folder, not to a pipe
// the worker holds, so the run needs no worker once it starts; a worker started again reads on. Each
// script starts the next on "$BASH", the bash running it: the worker's (in a container, the image's),
// never the first bash on PATH (#183: a Mac's /bin/bash 3.2).
// Killed whole (a cancel), it leaves no exit file: the worker that killed it knows why.
// Its watchdog (#224), in its group, stops it at its time limit (seconds) with no worker: a line in
// its output, then exit 124, then the whole run, as a cancel does. The exit is decided once: the job's
// own and the watchdog's each take exit.claim first (mkdir is atomic), and the second writes nothing
// and stops nothing. Its line comes before its exit: a worker reads the output once more when the
// exit is there. A job that ends on its own, first, ends the watchdog and its sleep (USR1); a watchdog
// that came first is never stopped halfway. It looks every 5 s, so its line comes up to 5 s
// late (a sleep each second cost a run ~3 % of a core on Git Bash, #246): a lead gone with no exit (killed
// by pid, or its bash by the OOM killer) is a broken run, and the watchdog stops what is left of it
// within 5 s, so nothing holds it alive until its limit (#239); a job that kills its sleep only wakes it.
const GROUP_STOP = "trap '' TERM; kill -TERM 0; sleep 10; kill -KILL 0";
export const timeLimit = (max) => Math.ceil(maxOf(max)) + 5; // minutes: the server's max (or its 12-h default) + 5
// #102: as (a container's job as a user, its lead and watchdog staying root): { id: "uid:gid", "uid",
// a name or "name:group" (no group: the user's own), own: the folders made its (those that exist; the
// first is made), deep: folders made its whole (what in them is not yet), home: its HOME when the image
// gives it none }. The lead makes them its, then drops to
// it with setpriv (util-linux): an image without setpriv fails at once, never as root.
export function leadScript({ script, out, exit, limit, stop = GROUP_STOP, as = null }) {
  if (!Number.isFinite(limit) || limit <= 0) throw new Error(`a run's time limit is a number of seconds, not ${limit}`);
  const [u, g] = as ? as.id.split(':') : [];
  const drop = as ? [
    `jobq_fail() { printf '[jobq] %s\\n' "$1" >> ${sq(out)}; claim && exits 1; exit 1; }`,
    `command -v setpriv >/dev/null || jobq_fail ${sq('docker.user needs setpriv in the image (util-linux)')}`,
    `jobq_u=${sq(u)}; jobq_g=${g ? sq(g) : `$(id -g ${sq(u)})`} || jobq_fail ${sq(`no user ${u} in the image`)}`,
    `mkdir -p ${sq(as.own[0])} || jobq_fail ${sq(`could not make ${as.own[0]}`)}`,
    `for d in ${as.own.map(sq).join(' ')}; do [ ! -e "$d" ] || chown "$jobq_u:$jobq_g" "$d" || jobq_fail "could not give $d to $jobq_u"; done`,
    ...(as.deep?.length ? [`for d in ${as.deep.map(sq).join(' ')}; do [ ! -e "$d" ] || find "$d" \\( ! -user "$jobq_u" -o ! -group "$jobq_g" \\) -exec chown -h "$jobq_u:$jobq_g" {} + || jobq_fail "could not give $d to $jobq_u"; done`] : []),
    `jobq_h=$(getent passwd "$jobq_u" | cut -d: -f6); [ -n "$jobq_h" ] && [ -d "$jobq_h" ] || { jobq_h=${sq(as.home)}; mkdir -p "$jobq_h" && chown "$jobq_u:$jobq_g" "$jobq_h"; } || jobq_fail 'no HOME for its user'`,
    // #288: a mount under HOME made its parents as root (the image had none): each folder from its
    // parent up to HOME is the user's, one by one, if on the container's own root (a bind's are the host's).
    ...(as.mounts?.length ? [
      "jobq_dev=$(stat -c %d /) || jobq_fail 'no stat in the image'",
      `for m in ${as.mounts.map(sq).join(' ')}; do case "$m" in "$jobq_h"/*) d=$(dirname "$m"); while :; do [ "$(stat -c %d "$d")" != "$jobq_dev" ] || chown "$jobq_u:$jobq_g" "$d" || jobq_fail "could not give $d to $jobq_u"; [ "$d" = "$jobq_h" ] && break; d=$(dirname "$d"); done ;; esac; done`,
    ] : []),
  ] : [];
  const runAs = as ? 'HOME="$jobq_h" setpriv --reuid="$jobq_u" --regid="$jobq_g" --clear-groups --inh-caps=-all ' : '';
  return ['# jobq lead (#91)',
    `claim() { mkdir ${sq(exit + '.claim')} 2>/dev/null; }`,
    `exits() { printf '%s\\n' "$1" > ${sq(exit + '.tmp')} && mv ${sq(exit + '.tmp')} ${sq(exit)}; }`,
    ...drop,
    // Why it woke is fixed before its claim: a lead that ends while the watchdog holds the claim is not gone.
    `( trap 'kill $! 2>/dev/null; exit 0' USR1; lead=$$; end=$((SECONDS + ${limit})); gone=`,
    '  while [ $SECONDS -lt $end ]; do kill -0 $lead 2>/dev/null || { gone=1; break; }; sleep 5 & wait $!; done',
    '  claim || exit 0',
    `  if [ -z "$gone" ]; then printf '\\n[jobq] past its time limit (${limit} s): stopped\\n' >> ${sq(out)}; exits 124`,
    `  else printf '\\n[jobq] its lead is gone with no exit: stopped\\n' >> ${sq(out)}; fi`,
    `  ${stop} ) < /dev/null > /dev/null 2>&1 & dog=$!`,
    `${runAs}"$BASH" ${sq(script)} >> ${sq(out)} 2>&1`, 'rc=$?', `times > ${sq(exit + '.times')} 2>/dev/null`,
    // Only to a watchdog still its own: a job that killed it leaves a pid that may be another's now.
    'claim && { exits "$rc"; jobs -rp | grep -qx "$dog" && kill -USR1 $dog 2>/dev/null; }', 'exit $rc'].join('\n') + '\n';
}

// A run's CPU wait in its scope (#260): PSI's "some" total, the µs a task of it waited for a CPU, its
// "full" total, the µs every task of it waited at once (#299; null with no full line), and its quota's periods. Null with no cpu.pressure (no PSI) or no scope.
export function scopeWait(scope) {
  try {
    const pressure = fs.readFileSync(path.join(scope, 'cpu.pressure'), 'utf8');
    const total = Number(/^some .*total=(\d+)/m.exec(pressure)[1]);
    const full = /^full .*total=(\d+)/m.exec(pressure);
    const st = fs.readFileSync(path.join(scope, 'cpu.stat'), 'utf8');
    const n = (k) => Number(new RegExp(`^${k} (\\d+)`, 'm').exec(st)?.[1] ?? 0);
    return { total, full: full ? Number(full[1]) : null, periods: n('nr_periods'), throttled: n('nr_throttled') };
  } catch {
    return null;
  }
}
// What a run's CPUs met (#260, #317): 'set' when another live run's set overlaps its own; 'unset' when
// it or a live run beside it has no set (a CI hold since #312, a run from before #253), so their CPUs
// may meet; else false. Either way part of its wait may be its neighbours', not its own claim's. Once
// seen it stays (r.shared), and an overlap seen later beats an unset.
export function setShared(r, all) {
  const others = [...all].filter((x) => x !== r && !x.ended);
  if (r.cpus && others.some((x) => x.cpus?.some((c) => r.cpus.includes(c)))) return 'set';
  return r.shared || (others.some((x) => !x.cpus || !r.cpus) ? 'unset' : false);
}
// #299 (18 Dec): how long each live run with no CPU set (a CI hold) was beside r, in ms by its job id,
// added at each look since the last (a neighbour seen at a look gets the time since the one before:
// one beat of error). Its row names them.
export function addMet(r, all, t) {
  const dt = r.metAt != null ? t - r.metAt : 0;
  r.metAt = t;
  if (dt > 0) for (const x of all) if (x !== r && !x.ended && (!x.cpus || !r.cpus)) (r.met ??= {})[x.id] = (r.met[x.id] ?? 0) + dt;
  return r.met ?? null;
}
// The clock a run's rates (its CPU use, its CPU wait) are timed by, in ms (#317): this process's monotonic
// clock, sub-ms, set to the wall clock once, at its start. Never the wall clock as it goes: a time sync
// steps it (a PC's WSL ~2.4 s back every ~30 s), and a 5-s sample timed by it read a run held to 4 CPUs
// as 9.8 cores. Not os.uptime(): whole seconds on a Mac. A run's first wait look, saved across a worker
// restart, is off by at most one step against it: seconds in a run's whole wait.
export const intervalMs = () => performance.timeOrigin + performance.now();
// The cores a run used since its last look (r.cpuAt: { t, s }, s its CPU seconds so far, 0 before its
// first look), null at its first look; r.cpuAt moves on to this one.
export function coresSince(r, s, t = intervalMs()) {
  const cores = Math.max(0, (s - r.cpuAt.s) / ((t - r.cpuAt.t) / 1000));
  const first = r.cpuAt.s === 0;
  // Its whole CPU time, for its history row. A process that ends takes its time out of s (a drop adds
  // nothing); the first look after a worker restart counts from the run's start again, so it only raises it.
  r.used = first ? Math.max(r.used ?? 0, s) : (r.used ?? 0) + Math.max(0, s - r.cpuAt.s);
  r.cpuAt = { t, s };
  return first ? null : +cores.toFixed(2);
}
// The same for a run whose look gives its cores now, not its CPU seconds (a Mac's ps, docker).
export function usedAt(r, cores, t = intervalMs()) {
  if (r.cpuAt) r.used = (r.used ?? 0) + (cores * Math.max(0, t - r.cpuAt.t)) / 1000;
  r.cpuAt = { t, s: 0 };
  return cores;
}
// The CPU seconds in what bash's `times` prints (its own, then its waited-for children's, user and system).
export const timesSeconds = (text) => [...text.matchAll(/(\d+)m([\d.,]+)s/g)].reduce((a, [, m, s]) => a + m * 60 + Number(s.replace(',', '.')), 0);
// What a run waited since its first look (at): { stall, full, throttled }, each a share of 0..1 (full null
// where either look had none: a first look from before #299).
export function waitSince(at, now) {
  const ms = now.t - at.t;
  if (!(ms > 0)) return null;
  const periods = now.periods - at.periods;
  const of = (a, b) => Math.min(1, Math.max(0, (b - a) / 1000 / ms));
  return { stall: of(at.total, now.total), full: at.full != null && now.full != null ? of(at.full, now.full) : null, throttled: periods > 0 ? Math.min(1, (now.throttled - at.throttled) / periods) : 0 };
}

// #401: what else a run may wait for, a record only (no plan and no page reads it), so one row shows
// which of them was high when browser jobs crawl beside each other with CPUs free.
// The µs a task of it waited for its disk (io) and for memory, and the µs all of them did at once
// (_full), from its scope's PSI; null with no PSI or no scope.
export function scopeStalls(scope) {
  try {
    const out = {};
    for (const k of ['io', 'memory']) {
      const text = fs.readFileSync(path.join(scope, `${k}.pressure`), 'utf8');
      for (const [key, line] of [[k, 'some'], [k + '_full', 'full']]) out[key] = Number(new RegExp(`^${line} .*total=(\\d+)`, 'm').exec(text)[1]);
    }
    return out;
  } catch {
    return null;
  }
}
// One look added to what a run saw so far (seen: plain data, saved over a worker's restart): the
// stalls count from its first look, a level (the machine's GPU load, a loopback round trip) at each.
export function seeWaits(seen, t, stalls, levels) {
  if (stalls) (seen.from ??= { t, ...stalls }), (seen.to = { t, ...stalls });
  for (const [k, x] of Object.entries(levels)) {
    if (x == null) continue;
    const s = ((seen.levels ??= {})[k] ??= { n: 0, sum: 0, max: 0, min: x });
    s.n++, (s.sum += x), (s.max = Math.max(s.max, x)), (s.min = Math.min(s.min, x));
  }
  return seen;
}
// What it saw, for its history row: a stall as its share of the time (0..1), a level as its average and most,
// the chip's clock as its average and lowest.
export function waitsOf(seen) {
  const out = {};
  const ms = seen.from ? seen.to.t - seen.from.t : 0;
  if (ms > 0) for (const k of Object.keys(seen.from)) if (k !== 't') out[k] = +Math.min(1, Math.max(0, (seen.to[k] - seen.from[k]) / 1000 / ms)).toFixed(4);
  for (const [k, s] of Object.entries(seen.levels ?? {})) (out[k] = +(s.sum / s.n).toFixed(3)), k === 'gpu_clock' ? (out.gpu_clock_min = s.min) : (out[k + '_max'] = +s.max.toFixed(3));
  return Object.keys(out).length ? out : null;
}
// The middle of n round trips of one byte over 127.0.0.1, in ms: what a browser test's page and server
// pay for each word between them. A loopback that says nothing for 5 s counts as those 5 s; null if it
// cannot be tried. Both ends are this process, so a busy worker counts too: read it beside the CPU wait.
export function loopbackMs(n = 21) {
  return new Promise((ok) => {
    const took = [];
    let at;
    let c = null;
    const server = net.createServer((s) => s.setNoDelay(true).on('error', () => {}).pipe(s));
    const end = (x) => (c?.destroy(), server.close(), ok(x));
    server.on('error', () => end(null)).listen(0, '127.0.0.1', () => {
      const ping = () => ((at = performance.now()), c.write('x'));
      c = net.connect(server.address().port, '127.0.0.1', ping).setNoDelay(true).setTimeout(5000, () => end(5000)).on('error', () => end(null));
      c.on('data', () => (took.push(performance.now() - at) < n ? ping() : end(took.sort((a, b) => a - b)[n >> 1])));
    });
  });
}

// Its CPU set (#253) holds its threads to its cores; the quota stays, as its time limit.
export function systemdArgs({ unit, cap, bash, script, cpus = null }) {
  return ['--user', '--scope', '--quiet', `--unit=${unit}`, '--slice=jobq.slice', '-p', `CPUQuota=${Math.round(cap * 125)}%`,
    ...(cpus ? ['taskset', '-c', cpuText(cpus)] : []), 'env', 'DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent/jobq-no-session-bus', bash, script];
}

// A run's container, owned by its jobq labels. Detached, with no stdin and no client attached (#91):
// it is the daemon's, so a worker may stop and start again while it runs; the worker removes it once
// it has its exit. Its output and exit go to the run's io folder (/jobq-io). Its image's parts
// (hostname, volumes, command per kind) are the worker config's; an entry must not read stdin.
// GitHub: the Linux gh, and gh's config: a push job's own (read-only, made for its run), any other
// job a folder that does not exist. No token in its environment.
// #102: an image's USER as a run's user: null for none or root.
export const imageUser = (out) => { const u = out.trim(); return u === '' || /^(root|0)(:(root|0))?$/.test(u) ? null : u; };
export const ownUser = () => `${process.getuid()}:${process.getgid()}`;
// Its config's writable named volumes (name:/dst, a name of 2 or more [\w.-] as docker's are; a host
// folder is no volume): the container's own, made its user's whole (#102).
export const namedVolumes = (d = {}) => (d.volumes ?? []).map((v) => v.split(':'))
  .filter(([src, dst, opt = '']) => /^\w[\w.-]+$/.test(src) && dst?.startsWith('/') && !opt.split(',').includes('ro')).map(([, dst]) => dst);
// Where its config's volumes are mounted (#288), named or bound: a Windows source's colon is no dst.
export const mountPoints = (d = {}) => (d.volumes ?? []).map((v) => v.split(':').find((x, i) => i > 0 && x.startsWith('/'))).filter(Boolean);
// A slot's own work volume (#48 fix 3): by its folder's name and a hash of its path (another home's
// slot of the same name is another), in docker's volume name characters.
export const WORK_VOLUME = /^jobq-work-[\w.-]+-[0-9a-f]{12}$/; // what workVolume names, and only that
// Text said cut to n characters, the cut marked '…': a reader can tell a cut path from a whole one (#323).
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const workVolume = (slot) => `jobq-work-${path.basename(slot).replace(/[^\w.-]/g, '_')}-${crypto.createHash('sha256').update(path.resolve(slot)).digest('hex').slice(0, 12)}`;
// asUser (#102): its job runs as a user: the container starts as root (the lead drops to it).
export function dockerArgs({ name, machine, home, run, image, cpus, cpuset = null, slot, objects, work = null, shDir, ioDir, keepDir, pairDir = null, cacheDir = null, env, kind, github, asUser = false, docker: d = {} }) {
  const { memory = '8g', pids = 4096, shares = 256 } = d;
  const shared = containerShared(d, kind); // what the caps check's container has too (#144 N3)
  const a = ['run', '-d', '--init', '--pull', 'never', '--name', name, ...(asUser ? ['--user', '0:0'] : []), ...shared.hostname,
    '--label', `jobq.machine=${machine}`, '--label', `jobq.home=${home}`, '--label', `jobq.run=${run}`,
    `--cpus=${cpus}`, ...(cpuset ? [`--cpuset-cpus=${cpuText(cpuset)}`] : []), `--cpu-shares=${shares}`, `--memory=${memory}`, `--memory-swap=${memory}`, `--pids-limit=${pids}`, '--shm-size=1g',
    '--mount', `type=bind,src=${slot},dst=/src,readonly`, '--mount', `type=bind,src=${shDir},dst=/jobq,readonly`,
    '--mount', `type=bind,src=${keepDir},dst=/out`, '--mount', `type=bind,src=${ioDir},dst=/jobq-io`,
    ...(cacheDir ? ['--mount', `type=bind,src=${cacheDir},dst=/jobq-cache`] : []),
    ...(pairDir ? ['--mount', `type=bind,src=${pairDir},dst=/pair`] : []),
    ...shared.volumes];
  if (objects) a.push('--mount', `type=bind,src=${objects},dst=/jobq-objects,readonly`, ...(work ? ['--mount', `type=volume,src=${work},volume-label=jobq.machine=${machine},dst=${WORK}`] : []), '--mount', `type=volume,dst=${WORK}/node_modules`);
  if (github?.binary) a.push('--mount', `type=bind,src=${github.binary},dst=/jobq-tools/gh,readonly`);
  if (github?.configDir) a.push('--mount', `type=bind,src=${github.configDir},dst=/jobq-gh,readonly`);
  a.push('-e', `GH_CONFIG_DIR=${github?.configDir ? '/jobq-gh' : '/jobq/no-gh'}`);
  for (const [k, v] of Object.entries(env)) a.push('-e', `${k}=${v}`);
  a.push(image, ...shared.entry, 'bash', '/jobq/lead.sh');
  return a;
}
// A container's environment: only jobq's names for the run (the machine's own stay outside; its
// prelude maps them inside), JOBQ_TIMEOUT (minutes: its max + 5, else 12 h + 5), then the config's env,
// whose values may name them ($JOBQ_X or ${JOBQ_X}; one not set is empty).
export function dockerEnv(env, max, extra = {}) {
  const out = {
    ...Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('JOBQ_') || k === 'PLAYWRIGHT_SKIP_BROWSER_GC')),
    ...(env.JOBQ_CACHE ? { JOBQ_CACHE: '/jobq-cache' } : {}),
    ...(env.JOBQ_PAIR ? { JOBQ_PAIR: '/pair' } : {}),
    JOBQ_TIMEOUT: String(timeLimit(max)),
  };
  for (const [k, v] of Object.entries(extra)) if (!RUN_NAMES.includes(k.toUpperCase())) out[k] = String(v).replace(/\$\{?(JOBQ_\w+?)\}?(?=\W|$)/g, (_, n) => out[n] ?? '');
  return out;
}
// The image build, capped as a run is (the classic builder honours these; BuildKit would not).
export function imageBuildArgs({ tag, ctx, cpus = 4, memory = '8g', shares = 256 }) {
  return ['build', '-q', '--rm', '--force-rm', `--cpuset-cpus=0-${cpus - 1}`, `--cpu-quota=${cpus * 100_000}`, `--cpu-shares=${shares}`,
    `--memory=${memory}`, `--memory-swap=${memory}`, '-t', tag, ctx];
}

// An image's tag: its name and a hash of the files it is built from, with \r dropped.
export function imageTag(name, files) {
  const h = crypto.createHash('sha256');
  for (const f of files) h.update(fs.readFileSync(f, 'latin1').replace(/\r/g, ''), 'latin1');
  return `${name}:${h.digest('hex').slice(0, 12)}`;
}

// fn()s one after another; one that fails does not stop the ones after it.
export function serial() {
  let last = Promise.resolve();
  return (fn) => {
    const p = last.then(fn);
    last = p.catch(() => {});
    return p;
  };
}

// docker inspect -f CONTAINER_FMT <name>: a container is the run's only by the id saved at its start
// and its jobq.run label (a name may have gone to another container since, #91): one of runs.
export const CONTAINER_FMT = '{{.Id}}\t{{index .Config.Labels "jobq.run"}}\t{{.State.Running}}\t{{.State.ExitCode}}';
export function containerState(out, id, runs) {
  const [cid, label, running, exit] = String(out).trim().split('\t');
  if (!cid || cid !== id || ![runs].flat().includes(label)) return { ours: false };
  return { ours: true, running: running === 'true', exit: Number(exit) };
}
// A worker's home as a cleanup compares it with a container's jobq.home label: through any link,
// and in the folder's own case on Windows (realpath gives it) (#184).
export function homeLabel(home) {
  try {
    return fs.realpathSync.native(home);
  } catch {
    return path.resolve(home); // not there (moved): as written
  }
}

// A restarted worker's first step on a PC: the containers its home made (jobq.home, #168) are
// removed, but not those of the runs it picks up again (by full id, #91). Another worker's with the
// same machine name (another server's, on the same daemon) stay, and so does one with no jobq.home:
// from before #168, it could be any of theirs (#184).
export async function dockerCleanup(run, machine, home, keep = []) {
  const out = (await run('docker', ['ps', '-a', '--no-trunc', '--filter', `label=jobq.machine=${machine}`, '--format', '{{.ID}} {{.Label "jobq.home"}}'], { timeout: 60_000 })).out;
  const mine = homeLabel(home);
  const ids = out.split(/\r?\n/).map((l) => l.match(/^(\S+) (.+)$/)).filter((m) => m && homeLabel(m[2]) === mine).map((m) => m[1])
    .filter((id) => !keep.some((k) => k === id || k.startsWith(id)));
  if (ids.length) await run('docker', ['rm', '-f', ...ids], { timeout: 120_000 });
}

// A docker run's work volume (#296) goes with its slot. Only a folder removed from outside takes a
// slot away (jobq never does), so the worker looks once, at its start: each jobq-work-* volume of its
// machine, or with no machine label (made before #296; one worker per daemon), that is none of its
// slots' (a volume's name is its slot path's hash, workVolume) goes. Only a name of jobq's own
// pattern (workVolume's) is ever removed: no other volume on the daemon. A volume still in use fails
// only its own removal: said, never thrown. Only a folder that is not there (or a file in its place)
// holds no slots: one it cannot read (EACCES, a home mid-move) would make every live slot's volume look
// slotless, so the prune is skipped and says why (#301).
export async function pruneWorkVolumes(run, machine, checkouts, say = () => {}, { readdir = fs.readdirSync } = {}) {
  const ls = (d) => {
    try {
      return readdir(d);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
      throw e;
    }
  };
  const r = await run('docker', ['volume', 'ls', '--filter', 'name=jobq-work-', '--format', '{{.Name}}\t{{.Label "jobq.machine"}}'], { timeout: 60_000 });
  if (r.code !== 0) return say(`work volumes: ${r.out.trim().slice(-300)}`);
  // After the list: a slot made meanwhile (its folder comes before its volume) is one of them.
  let mine;
  try {
    mine = new Set(ls(checkouts).flatMap((o) => ls(path.join(checkouts, o)).filter((f) => /-s\d+$/.test(f)).map((f) => workVolume(path.join(checkouts, o, f)))));
  } catch (e) {
    return say(`work volumes: not pruned: ${e.message}`);
  }
  const gone = r.out.split(/\r?\n/).map((l) => l.split('\t')).filter(([name, m = '']) => WORK_VOLUME.test(name) && (m === machine || m === '') && !mine.has(name)).map(([name]) => name);
  if (!gone.length) return;
  const rm = await run('docker', ['volume', 'rm', ...gone], { timeout: 120_000 });
  say(rm.code === 0 ? `work volumes: removed ${gone.length} whose slot is gone` : `work volumes: ${rm.out.trim().slice(-500)}`);
}

// The folders with a lockfile: the checkout's top and one folder down.
function lockDirs(slot) {
  const dirs = [slot, ...fs.readdirSync(slot, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules').map((d) => path.join(slot, d.name))];
  const out = [];
  for (const dir of dirs) {
    const lock = ['package-lock.json', 'pnpm-lock.yaml'].find((f) => fs.existsSync(path.join(dir, f)));
    if (lock) out.push({ dir, rel: path.relative(slot, dir), lock, tool: lock === 'pnpm-lock.yaml' ? 'pnpm' : 'npm' });
  }
  return out;
}

// #292: what a slot's pnpm lockfiles name: { pm }, a package.json's packageManager pnpm@x.y.z (the
// lockfile folder's own, else the top one's; null when none names one), or null with no pnpm lockfile.
// ponytail: one pnpm a run (the first named); a shim per folder if a repo ever pins two.
const PNPM = /^pnpm@\d+\.\d+\.\d+([+-][\w.+-]*)?$/;
export function pnpmOf(slot) {
  const named = (dir) => {
    try { const v = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).packageManager; return PNPM.test(v) ? v : null; } catch { return null; }
  };
  const dirs = lockDirs(slot).filter((d) => d.tool === 'pnpm');
  return dirs.length ? { pm: dirs.map((d) => named(d.dir)).find(Boolean) ?? named(slot) } : null;
}

// npm ci / pnpm install where a lockfile changed since that slot's last good install, or its
// node_modules is missing.
export function installsOf(slot) {
  const out = [];
  for (const { dir, rel, lock, tool } of lockDirs(slot)) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, lock))).digest('hex');
    const hashFile = path.join(slot + '.locks', `${rel || '_root'}.hash`);
    fs.mkdirSync(path.dirname(hashFile), { recursive: true });
    const had = fs.existsSync(hashFile) ? fs.readFileSync(hashFile, 'utf8') : '';
    if (had !== hash || !fs.existsSync(path.join(dir, 'node_modules'))) out.push({ dir: posix(dir), tool, hash, hashFile: posix(hashFile) });
  }
  return out;
}

// A container starts with no packages: every lockfile folder installs in its copy at /jobq-work.
// The top one may take them from the image's own install (seed: the image's working folder).
export function containerInstalls(slot, seed) {
  return lockDirs(slot).map(({ rel, tool }) => ({ dir: rel ? `${WORK}/${posix(rel)}` : WORK, tool, seed: rel ? null : seed }));
}

// The token in a run's gh config (writeGhConfig's), or null.
export function ghConfigToken(dir) {
  try {
    return /^    oauth_token: (\S+)$/m.exec(fs.readFileSync(path.join(dir, 'hosts.yml'), 'utf8'))?.[1] ?? null;
  } catch {
    return null;
  }
}

// A push job's own gh config (gh reads it and needs to write nothing): its token and login in the
// multi-account hosts.yml, readable by its owner only. The run's end deletes it.
export function writeGhConfig(dir, { token, login }) {
  if (!/^[\w.-]+$/.test(token ?? '')) throw new Error('a GitHub token with unexpected characters');
  if (!/^[A-Za-z0-9-]+$/.test(login ?? '')) throw new Error('a GitHub login with unexpected characters');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'config.yml'), 'version: "1"\n');
  fs.writeFileSync(path.join(dir, 'hosts.yml'),
    `github.com:\n    users:\n        ${login}:\n            oauth_token: ${token}\n    oauth_token: ${token}\n    user: ${login}\n    git_protocol: https\n`, { mode: 0o600 });
}

// Test counts from a log's last lines: Playwright, vitest and dotnet (summed over projects).
export function parseCounts(text) {
  text = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''); // colours (vitest, dotnet)
  const c = {};
  const add = (k, n) => (c[k] = (c[k] ?? 0) + Number(n));
  const pw = [...text.matchAll(/^\s*(\d+) (passed|failed|flaky|skipped|did not run)\b/gm)];
  if (pw.length) {
    // Only the last summary: a log may hold several runs.
    const last = new Map();
    for (const m of pw) last.set(m[2], m[1]);
    for (const [k, n] of last) add(k === 'did not run' ? 'notRun' : k, n);
  }
  const vt = [...text.matchAll(/^\s*Tests\s+(.+?)\s+\((\d+)\)\s*$/gm)].pop();
  if (vt) for (const m of vt[1].matchAll(/(\d+) (passed|failed|skipped|todo)/g)) add(m[2] === 'todo' ? 'skipped' : m[2], m[1]);
  for (const m of text.matchAll(/(?:Passed|Failed)!\s+-\s+Failed:\s+(\d+), Passed:\s+(\d+), Skipped:\s+(\d+)/g)) {
    add('failed', m[1]);
    add('passed', m[2]);
    add('skipped', m[3]);
  }
  for (const m of text.matchAll(/Test summary: total: \d+, failed: (\d+), succeeded: (\d+), skipped: (\d+)/g)) {
    add('failed', m[1]);
    add('passed', m[2]);
    add('skipped', m[3]);
  }
  return Object.keys(c).length ? c : null;
}

// #444: the browser a run's Playwright did not find in the machine's browser folder (dir), by its folder
// there, or null. One missing from a folder of the job's own is the job's.
export function missingBrowser(text, dir) {
  if (!dir) return null;
  const root = posix(dir).replace(/\/*$/, '/');
  for (const [, p] of text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').matchAll(/Executable doesn't exist at (.+)/g))
    if (posix(p).startsWith(root)) return posix(p).slice(root.length).split('/')[0];
  return null;
}

// A run's log: spooled to a file and sent from the offset the server has acked, so nothing is sent
// twice or lost. The first LOG_HEAD bytes stream as they come; past that only the last LOG_TAIL
// bytes are kept, and they are added with a note when the run ends. Secrets are replaced with
// [secret], also one split across two writes (the last bytes wait for the next write).
export class LogSink {
  constructor(file, { secrets = [] } = {}) {
    this.file = file;
    this.size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    this.tail = [];
    this.tailSize = 0;
    this.cut = 0;
    this.carry = Buffer.alloc(0);
    this.mask(secrets);
  }
  mask(secrets) {
    this.values = secrets; // as given: step keys hide the same (#69)
    // Each secret's UTF-8 bytes as latin1 (one character a byte), found by one finder (mask.mjs, an
    // Aho–Corasick automaton). Leftmost-longest: of two that start at the same place the longer one is
    // hidden whole; one inside another (the token in a key file) is found where the outer one starts,
    // so all of it goes.
    this.secrets = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 8).map((s) => Buffer.from(s).toString('latin1')))];
    this.find = this.secrets.length ? finder(this.secrets) : null;
  }
  write(b) {
    if (!this.find) return this.put(b);
    const s = Buffer.concat([this.carry, b]).toString('latin1');
    // Held back, as it came (never redacted, so a secret around a shorter one still matches whole
    // once the rest arrives): from the start of the longest end that may still grow into a secret, or
    // from the start of the whole secret that runs across that place (the finds do not overlap: one
    // at most). So what is held is at most two secrets long. The rest is written now.
    const found = this.find.spans(s);
    let at = this.find.tail(s);
    const across = found.find(([i, j]) => i < at && j > at);
    if (across) at = across[0];
    this.carry = Buffer.from(s.slice(at), 'latin1');
    this.put(Buffer.from(this.find.replace(s.slice(0, at), '[secret]', found.filter(([, j]) => j <= at)), 'latin1'));
  }
  put(b) {
    if (this.size < LOG_HEAD) {
      const head = b.subarray(0, LOG_HEAD - this.size);
      fs.appendFileSync(this.file, head);
      this.size += head.length;
      b = b.subarray(head.length);
    }
    if (!b.length) return;
    this.tail.push(b);
    this.tailSize += b.length;
    while (this.tailSize - this.tail[0].length >= LOG_TAIL) {
      this.cut += this.tail[0].length;
      this.tailSize -= this.tail.shift().length;
    }
  }
  end() {
    // Nothing more comes: what is held is a secret's start (with any whole one before it); 8 or more
    // characters of it go, fewer cannot be told from ordinary text.
    if (this.carry.length) {
      const c = this.carry;
      this.carry = Buffer.alloc(0);
      this.put(c.length >= 8 ? Buffer.from('[secret]') : c);
    }
    if (!this.tail.length) return;
    let t = Buffer.concat(this.tail);
    if (t.length > LOG_TAIL) {
      this.cut += t.length - LOG_TAIL;
      t = t.subarray(t.length - LOG_TAIL);
    }
    const note = Buffer.from(this.cut ? `\n[jobq: ${(this.cut / 2 ** 20).toFixed(1)} MB of log cut here; the last ${(LOG_TAIL / 2 ** 20).toFixed(0)} MB follow]\n` : '');
    fs.appendFileSync(this.file, Buffer.concat([note, t]));
    this.size += note.length + t.length;
    this.tail = [];
    this.tailSize = 0;
  }
  // A note from the worker: written at once, even past the head (it ends the log).
  note(text) {
    this.write(Buffer.from(text));
    this.end();
  }
  chunk(from) {
    if (from >= this.size) return null;
    const b = Buffer.alloc(Math.min(LOG_CHUNK, this.size - from));
    const fd = fs.openSync(this.file, 'r');
    fs.readSync(fd, b, 0, b.length, from);
    fs.closeSync(fd);
    return { offset: from, b64: b.toString('base64') };
  }
  lastText(n = 64 << 10) {
    if (!this.size) return ''; // no output: no file
    const b = Buffer.alloc(Math.min(n, this.size));
    const fd = fs.openSync(this.file, 'r');
    fs.readSync(fd, b, 0, b.length, this.size - b.length);
    fs.closeSync(fd);
    return b.toString('utf8');
  }
}

// ps -A -o pid=,ppid=,pgid=,lstart=,args= (Linux and a Mac) as rows. lstart, the start time, is
// five words: with the pid it tells a process from a later one that got the same pid.
export function parsePs(out) {
  return out
    .split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s*(.*)$/))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), start: m[4].replace(/\s+/g, ' '), args: m[5] }));
}
// A job's processes: its group (the leader's pid is the group's id), and everything they started,
// also in groups of their own (Playwright's servers).
export function treeOf(rows, pgid) {
  const kids = new Map();
  for (const p of rows) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const seen = new Map();
  const todo = rows.filter((p) => p.pgid === pgid || p.pid === pgid);
  while (todo.length) {
    const p = todo.pop();
    if (seen.has(p.pid)) continue;
    seen.set(p.pid, p);
    todo.push(...(kids.get(p.pid) ?? []));
  }
  return [...seen.values()];
}

// A saved group id names the run's group only while a process recorded in it (pid and start
// time) is still alive in that group: once the group is empty its id may go to another process
// (a Mac's pids wrap at 99,999).
export function groupTrusted(rows, pgid, procs) {
  return rows.some((p) => p.pgid === pgid && procs.get(p.pid) === p.start);
}

// What a slot last ran, and when (#48): the commit in its .git/HEAD, and that file's time (checkout()
// touches it, as git leaves it alone for the same commit). Null for a slot with no finished checkout.
export function slotHead(s) {
  try {
    const head = path.join(s, '.git', 'HEAD');
    const last = fs.readFileSync(head, 'utf8').trim();
    return /^[0-9a-f]{40}$/.test(last) ? { last, at: fs.statSync(head).mtimeMs } : null;
  } catch {
    return null;
  }
}
// A run's slot as its beats give it (#48): its name, and what it last ran before this run.
const slotOf = (r) => (r.slot ? { slot: path.basename(r.slot).replace(/^.*-(s\d+)$/, '$1'), slotLast: r.slotLast ?? null } : {});

// Slot folders and the run ("id:attempt") that holds each. Only the holder frees one, and a run
// whose processes would not die keeps its slot (they may still write there) until a restart.
// A run takes a free slot of its repo with a checkout, so its installed packages are reused (#48): the
// one that last ran its commit, else the one used last; a new one only when every such slot is held.
// #407: a run never sees a file an earlier one wrote, ignored or not, however that one ended (#375): the
// checkout cleans all but node_modules (jobq's own installs, redone by their lockfile hashes). What is to
// last between runs goes in JOBQ_CACHE.
const CLEAN = ['-ffdxq', '-e', 'node_modules'];

export function slotTable(dir) {
  const held = new Map();
  return {
    take(repo, key, sha) {
      const [owner, name] = repo.split('/');
      if (!owner || !name || owner === '.' || owner === '..') throw new Error('invalid repo name');
      let names = [];
      try {
        names = fs.readdirSync(path.join(dir, owner)).filter((f) => f.startsWith(`${name}-s`) && /^\d+$/.test(f.slice(name.length + 2)));
      } catch {}
      const free = names.map((f) => path.join(dir, owner, f)).filter((s) => !held.has(s)).map((s) => ({ s, ...slotHead(s) })).filter((x) => x.last);
      const best = free.sort((a, b) => (b.last === sha) - (a.last === sha) || b.at - a.at)[0];
      if (best) return held.set(best.s, key), best.s;
      for (let n = 1; ; n++) {
        const s = path.join(dir, owner, `${name}-s${n}`);
        if (!held.has(s)) return held.set(s, key), s;
      }
    },
    hold: (s, key) => void held.set(s, key),
    free(s, key, { stuck = false } = {}) {
      if (held.get(s) !== key) return;
      if (stuck) held.set(s, `stuck:${key}`);
      else held.delete(s);
    },
    stuck: () => [...held.values()].filter((k) => k.startsWith('stuck:')).length,
  };
}

// ---- small helpers with the OS
const run = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    const t = setTimeout(() => p.kill('SIGKILL'), opts.timeout ?? 600_000);
    p.on('error', (e) => (clearTimeout(t), resolve({ code: -1, out: String(e) })));
    p.on('close', (code) => (clearTimeout(t), resolve({ code: code ?? -1, out })));
  });
// What ps says; null when it gives no answer in time (#440: a machine out of memory), which is "not known": taken
// for "nothing runs", it cost live runs. `by`: when the asker needs to go on (intervalMs), answer or not.
const psOut = async (args, by = Infinity) => {
  const timeout = Math.min(30_000, by - intervalMs());
  if (timeout <= 0) return null;
  const { code, out } = await run('ps', args, { timeout });
  return code === 0 ? out : null;
};
const psRows = async (by) => {
  const out = await psOut(['-A', '-o', 'pid=,ppid=,pgid=,lstart=,args='], by);
  return out === null ? null : parsePs(out);
};
const kill1 = (pid, sig) => {
  try {
    process.kill(pid, sig);
  } catch {}
};
// Windows: a plain run lives in a Job Object of its own, through winjob.cs (#159, #165): its CPU is the
// job's, a cancel ends the job, and a restarted worker finds it by name. Built with the .NET Framework's
// csc into the worker's home, once per version of the file; with no csc the worker runs no job, and says
// why in its beats until a retry builds it (#180).
const RETRY_BEATS = 12; // a worker that cannot run jobs tries again about once a minute (5-s beats)
const CPU_FAILS_SAID = 12; // failed winjob cpu looks in a row at one run before the worker says so (#217)
export const cscOf = (root = process.env.SystemRoot ?? 'C:\\Windows') => ['Framework64', 'Framework'].map((f) => path.join(root, 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find((f) => fs.existsSync(f));
// The build runs inside a beat (a retry): one that hangs is stopped, as csc takes about a second (#197).
export function winjobExe(home, root = process.env.SystemRoot ?? 'C:\\Windows', ms = 60_000) {
  const src = fileURLToPath(new URL('./winjob.cs', import.meta.url));
  const exe = path.join(home, `winjob-${crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex').slice(0, 12)}.exe`);
  fs.mkdirSync(home, { recursive: true });
  if (!fs.existsSync(exe)) {
    const csc = cscOf(root);
    if (!csc) throw new Error(`no csc.exe in ${path.join(root, 'Microsoft.NET')} (.NET Framework 4): plain Windows runs need it to build winjob`);
    try {
      execFileSync(csc, ['-utf8output', '-nologo', '-optimize', `-out:${exe}.tmp`, src], { windowsHide: true, stdio: 'pipe', timeout: ms });
    } catch (e) {
      if (e.code === 'ETIMEDOUT') throw new Error(`building winjob with ${csc} took over ${ms / 1000} s: stopped`);
      throw new Error(`building winjob with ${csc} failed: ${`${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || e.message}`);
    }
    fs.renameSync(`${exe}.tmp`, exe);
  }
  // Older builds go at every start; one a live run's holder still runs is busy, and stays until it is free.
  for (const f of fs.readdirSync(home)) {
    if (!/^winjob-\w+\.exe$/.test(f) || f === path.basename(exe)) continue;
    try {
      fs.rmSync(path.join(home, f), { force: true });
    } catch {}
  }
  return exe;
}
// Linux: every process whose environment carries the run's marker (found even when the leader is
// gone and its orphans were adopted by init).
function marked(runId) {
  const want = Buffer.from(`\0JOBQ_RUN=${runId}\0`);
  const out = [];
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      if (Buffer.concat([Buffer.from('\0'), fs.readFileSync(`/proc/${d}/environ`), Buffer.from('\0')]).includes(want)) out.push(Number(d));
    } catch {}
  }
  return out;
}
// A Mac (#87): the pids whose environment carries the run's marker, from `ps -E` (each line a pid,
// then the command with the environment after it; only this user's processes show theirs).
// ponytail: macOS shows no environment for a platform binary (/bin/sleep, perl), so a detached one is
// found only by its group or a beat; real daemons (java's Gradle and Kotlin, node) show theirs.
// Upgrade path: a per-run process group the job cannot leave, if one ever escapes this way.
export function markedIn(out, runId) {
  const want = ` JOBQ_RUN=${runId}`;
  return out.split('\n').flatMap((l) => {
    const i = l.indexOf(want);
    return i >= 0 && /^(\s|$)/.test(l.slice(i + want.length)) ? [Number(l.trim().split(/\s+/)[0])] : [];
  });
}
const markedPids = async (runId, by) => {
  if (process.platform === 'linux') return marked(runId);
  if (process.platform !== 'darwin') return [];
  const out = await psOut(['-A', '-E', '-ww', '-o', 'pid=,args='], by);
  return out === null ? null : markedIn(out, runId);
};
// #449: which settings file (prelude) its runs get: its name and a short fingerprint, never the text. None, or one it
// cannot read (its runs fail then, and say so): nothing.
export function settingsOf(file) {
  try {
    return { file: path.basename(file), sha: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 8) };
  } catch {
    return undefined;
  }
}
// Linux: CPU seconds used so far by these processes (and their waited-for children).
function cpuSeconds(pids) {
  let ticks = 0;
  for (const pid of pids) {
    try {
      const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
      ticks += Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14]);
    } catch {}
  }
  return ticks / 100;
}
export async function bootId() {
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {}
  if (process.platform === 'darwin') {
    const m = (await run('sysctl', ['-n', 'kern.boottime'], { timeout: 10_000 })).out.match(/sec = (\d+)/);
    if (m) return `mac-${m[1]}`;
  }
  return String(Math.round((Date.now() - os.uptime() * 1000) / 60_000)); // the boot's minute
}

// A run's secrets as state.json keeps them: their fingerprint, an HMAC keyed by the worker's token,
// never a value (#119 round 2 B1).
export const maskSig = (token, values) => crypto.createHmac('sha256', token).update(JSON.stringify([...new Set(values)].sort())).digest('hex');

// ---- the worker
export async function main(cfgFile) {
  const cfg = loadConfig(cfgFile);
  const gh = github(cfg);
  // What it offers (#114), checked as a job would see it: on the host in a job's env, or in the
  // docker worker's image (the one it last ran, else its newest).
  const capsImage = cfg.runner === 'docker'
    ? dockerCaps({
      list: () => run('docker', ['images', cfg.docker.image, '--format', '{{.Repository}}:{{.Tag}}'], { timeout: 60_000 }),
      probeTag: (tag) => dockerProbe({ tag, machine: cfg.machine, prelude: cfg.prelude, docker: cfg.docker }),
    })
    : null;
  // #401: the chip the config says browsers draw on here (chip, from the beat's reply), and the one a
  // browser was seen to draw on (drawn). Looked at when it is named and at the start, until seen once.
  let chip = null;
  let drawn = null;
  const lookHost = async () => {
    const draws = chip !== drawn ? chip : null;
    const r = await hostProbe({ bash: cfg.bash, prelude: cfg.prelude, env: jobEnv(process.env, cfg, { cost: 1, cap: 1, port: null, pair: null }), draws });
    if (draws && r?.caps.browser.ok) drawn = draws;
    return r;
  };
  const caps = capsWatcher({
    secrets: cfg.secrets,
    every: cfg.capsEvery,
    waiting: capsImage ? capsImage.waiting : 'checking',
    probe: capsImage ? capsImage.probe : lookHost,
  });
  const token = fs.readFileSync(cfg.tokenFile, 'utf8').trim();
  const say = (msg) => process.stdout.write(`${new Date().toISOString()} ${msg}\n`);
  secretValues(cfg.secrets, say); // once: which secret files no log hides
  for (const d of ['runs', 'slots']) fs.mkdirSync(path.join(cfg.home, d), { recursive: true });
  // A bash that does not run (a wrong path in the config) makes no shim: the worker still starts, and
  // each run fails with its holder's reason in its log (#177 S3).
  let bashDir = null;
  try {
    bashDir = posix(bashShim(cfg.home, cfg.bash));
  } catch (e) {
    say(`bash ${cfg.bash} does not run (${String(e.message).split('\n')[0]}): its runs fail`);
  }
  if (cfg.tmp) fs.mkdirSync(cfg.tmp, { recursive: true });

  // One worker per machine: a second start (the keeper's) leaves a live one alone, before any walk.
  const pidFile = path.join(cfg.home, 'worker.pid');
  const other = Number(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'));
  if (other && other !== process.pid) {
    let alive = false;
    try {
      process.kill(other, 0);
      const rows = WIN ? null : await psRows(); // no answer: its pid lives, so as far as is known it is one
      alive = rows === null || rows.some((p) => p.pid === other && p.args.includes('worker.mjs'));
    } catch {}
    if (alive) return say(`a worker runs already (pid ${other})`), 0;
  }
  fs.writeFileSync(pidFile, String(process.pid));

  // On Windows only this user (and SYSTEM) may read the worker's home, or the worker does not start:
  // its runs' io/out (their output unmasked) and push runs' gh configs until they report, and
  // state.json (their secrets' fingerprints), written anew on every save. And its token (#130).
  // runs: every run's output, unmasked (#140). The walk goes on beside the beats and the reports of
  // the runs it picks up (a first walk of a big home can take minutes; the server takes a machine
  // silent for 90 s for lost); no claim is made until it is done (review of #230, M2).
  const walked = WIN
    ? ownOnly(cfg.home, path.join(cfg.home, 'runs'), cfg.tokenFile).then((done) => say(`own-only: ${['home', 'runs', 'token'].map((n, i) => `${n} ${done[i]}`).join(', ')}`))
    : Promise.resolve();
  walked.catch((e) => (say(e.message), process.exit(1)));

  const api = async (method, p, body, timeout = 60_000) => {
    const r = await fetch(cfg.url + p, {
      method,
      headers: { 'x-jobq-token': token, ...(Buffer.isBuffer(body) ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout), // every call has a timeout: a closed port can hang in WSL
    });
    const text = await r.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { status: r.status, json };
  };
  // #353: the server's commit, fetched beside this app and swapped in at the first safe moment.
  const update = updater({
    app: path.dirname(fileURLToPath(import.meta.url)),
    from: JOBQ,
    say,
    fetchTar: async (sha) => {
      const r = await fetch(`${cfg.url}/api/jobq/${sha}.tar`, { headers: { 'x-jobq-token': token }, signal: AbortSignal.timeout(120_000) });
      if (!r.ok) {
        const why = (await r.json().catch(() => null))?.error;
        throw new Error(`the server answers ${r.status}${why ? `: ${why}` : ''}`);
      }
      return Buffer.from(await r.arrayBuffer());
    },
  });
  // Until the server answers 2xx or 4xx (a 4xx is final: the run is not the server's any more), or
  // `tries` tries: then { failed: the last error }.
  // Until the server takes it, at most `tries` times. One that got no answer counts only when a beat had its
  // answer since: with none, the server is out of reach, and what is sent waits as long as that lasts.
  let answered = 0; // beats
  const until = async (what, fn, tries = Infinity) => {
    let last = '';
    let from = null; // the beats answered when the first try that does not count yet began
    for (let i = 0, n = 0; i < tries; n++) {
      from ??= answered;
      let reached = false;
      try {
        const r = await fn();
        if (r.status < 500) return r;
        last = `${r.status} ${r.json?.error ?? ''}`.trim();
        reached = true;
      } catch (e) {
        last = e.cause?.code ?? e.message;
      }
      if (n % 12 === 0) say(`${what}: ${last}`);
      if (i + 1 < tries || !reached) await sleep(Math.min(cfg.beatMs, 5000));
      if (!reached && answered === from) continue;
      i++;
      from = null;
    }
    return { failed: last };
  };

  const warning = sourceWarning(cfg);
  if (warning) say('WARNING: CPU temperature: ' + warning);
  // Where a run's Playwright looks for its browsers, as its env says it (#444).
  const browsersDir = () => (cfg.runner === 'docker' ? [cfg.docker.env] : [cfg.env, process.env]).concat(caps.env()).map((e) => e?.PLAYWRIGHT_BROWSERS_PATH).find(Boolean);
  const vitals = makeVitals(cfg.vitals, { disk: cfg.home, smctemp: cfg.smctemp, temps: cfg.temps, browsers: cfg.runner === 'docker' ? undefined : browsersDir });
  let runner = cfg.runner;
  let uncapped = false;
  if (runner === 'systemd' && (await run('systemd-run', ['--user', '--scope', '--quiet', '--slice=jobq.slice', 'true'], { timeout: 30_000 })).code !== 0) {
    say('systemd-run --user does not work here: jobs run uncapped in their own process group');
    [runner, uncapped] = ['plain', true];
  }
  // This machine's cores, for the runs' CPU sets (#253): taskset on Linux, --cpuset-cpus over the
  // daemon's CPUs for docker. None on a Mac (no hard affinity) or for a Windows plain run.
  let cores = null;
  if (runner === 'docker') {
    const n = Number((await run('docker', ['info', '--format', '{{.NCPU}}'], { timeout: 60_000 })).out.trim().split(/\s+/).pop());
    if (Number.isInteger(n) && n > 0) cores = Array.from({ length: n }, (_, i) => [i]);
  } else if (process.platform === 'linux') {
    const all = linuxCores();
    if ((await run('taskset', ['-c', cpuText(all.flat().sort((a, b) => a - b)), 'true'], { timeout: 30_000 })).code === 0) cores = all;
  }
  if (!cores && (runner === 'docker' || process.platform === 'linux')) say('no CPU sets here (taskset or docker info did not answer): every run may use every CPU');
  // Why this worker cannot run jobs now, in its beats and claims (#180): the server leaves it out of the
  // plan and every waiting job says so. A Windows plain worker with no winjob; tried again every
  // RETRY_BEATS. buildWinjob gives why it failed, or null.
  let cannot = null;
  let winjob = null;
  const needsWinjob = WIN && runner === 'plain';
  const buildWinjob = () => {
    try {
      winjob = winjobExe(cfg.home, cfg.cscRoot);
      return null;
    } catch (e) {
      return e.message;
    }
  };
  const setCannot = (why) => {
    if (why && why !== cannot) say(`cannot run jobs: ${why}`);
    if (!why && cannot) say('winjob built: this worker runs jobs again');
    cannot = why;
  };
  if (needsWinjob) setCannot(buildWinjob());
  let beats = 0;
  // A Windows plain run's job: { s: CPU seconds, live: its processes }, null when it is gone (winjob
  // finds no such job: exit 2), or undefined when the query failed or timed out: that says nothing of
  // the job, and the next look asks again (#212), as the holder's own recheck does (#184).
  const jobOf = async (r) => {
    if (!winjob) return null;
    const { code, out } = await run(winjob, ['cpu', r.runId], { timeout: 30_000 });
    const m = code === 0 && out.match(/^([\d.]+) (\d+)/);
    if (code === 2 || m) r.cpuFails = 0;
    if (code === 2) return null;
    if (m) return { s: Number(m[1]), live: Number(m[2]) };
    // One failed look says nothing; a run of them is said once, so a broken winjob shows (#217).
    if ((r.cpuFails = (r.cpuFails ?? 0) + 1) === CPU_FAILS_SAID) say(`job ${r.id} attempt ${r.attempt}: winjob cpu has failed ${CPU_FAILS_SAID} times in a row (${cut(out.trim().split('\n')[0], 200) || `exit ${code}`})`);
    return undefined;
  };
  const uid = process.getuid?.();
  const cgroupOf = (unit) => `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/jobq.slice/${unit}.scope`;

  // ---- runs: "id:attempt" -> run; state.json lets a restarted worker report what it had.
  const runs = new Map();
  // Saved runs a worker that cannot build winjob cannot watch, stop or cap (#180 review): kept as they
  // were, in its beats and state.json, and taken back once winjob builds. Never reported lost: one
  // requeued would run twice, the first uncapped. A stop for one waits: the server sends it every beat.
  const waiting = new Map();
  const stopsSaid = new Set(); // kept runs whose waiting stop was said
  const slots = slotTable(path.join(cfg.home, 'checkouts'));
  const reposDir = path.resolve(cfg.home, 'repos'); // each repo's bare, made on first use (#87)
  let request = null; // the claim being asked for: kept until the server gives a definite answer
  const stateFile = path.join(cfg.home, 'state.json');
  const launching = new Set(); // launches between their leader's start and its save (#121 N5)
  let stopping = false; // a stop (TERM, INT, HUP) began: no claim is taken, no run launched (#121 N5)
  const boot = await bootId();
  const keyOf = (r) => `${r.id}:${r.attempt}`;
  let unsaved = null; // why the last save failed (#219)
  const save = () => {
    const list = [...runs.values()].map((r) => ({ id: r.id, attempt: r.attempt, runId: r.runId, dir: r.dir, slot: r.slot, slotLast: r.slotLast, cache: r.cache, bare: r.bare, ref: r.ref, pgid: r.pgid, cpus: r.cpus, waitAt: r.waitAt, shared: r.shared, met: r.met, metAt: r.metAt, seen: r.seen, unit: r.unit, container: r.container, containerId: r.containerId, procs: [...r.procs], pair: r.pair, launched: r.launched, push: r.push, stopWhy: r.stopWhy, peak: r.peak, used: r.used, maskSig: r.maskSig, blind: r.blind }));
    let e;
    try {
      fs.writeFileSync(stateFile + '.tmp', JSON.stringify({ boot, request, runs: [...list, ...waiting.values()] }));
      e = replaceFile(stateFile + '.tmp', stateFile);
    } catch (x) {
      e = x;
    }
    // A save never kills the worker: the last state.json stays, and the next save (the claim loop's, every
    // beat) tries again (#219).
    if (e && !unsaved) say(`state.json could not be replaced (${e.code ?? e.message}): the last one stays, and the next save tries again`);
    if (!e && unsaved) say('state.json saved again');
    unsaved = e;
  };
  // The secrets a run's log hides are read once, when it is claimed (secrets), and kept with it; a
  // log made again after a restart must hide the very same values (#119 round 2).
  const sigOf = (values) => maskSig(token, values);
  // A run's mark on this machine (JOBQ_RUN, its scope's name): its own, though another worker here
  // (another server's, a test's) may run a job with the same machine name, id and attempt (#163). A
  // run saved by a worker older than #163 has none: it was marked <machine>-<id>-<attempt>.
  const freshRunId = (c) => `${cfg.machine}-${c.id}-${c.attempt}-${crypto.randomBytes(6).toString('hex')}`;
  const runIdOf = (o) => o.runId ?? `${cfg.machine}-${o.id}-${o.attempt}`;
  const newRun = (o, secrets = secretValues(cfg.secrets)) => ({
    acked: 0, read: 0, peak: 0, vmax: {}, ended: false, exit: null, lost: false, stopWhy: null, ...o, secrets, maskSig: o.maskSig ?? sigOf(secrets),
    runId: runIdOf(o), procs: new Map(o.procs ?? []), sink: new LogSink(path.join(o.dir, 'log'), { secrets: [token, ...secrets] }),
  });

  // ---- a run's io (#91): the leader writes io/out and io/exit; the log is made from io/out alone, read
  // on from r.read, so a restarted worker that reads it again from 0 makes the same log (masking and
  // the head/tail cut depend only on the bytes). The worker's own notes go into io/out too.
  const ioOf = (r) => path.join(r.dir, 'io');
  function pull(r) {
    const f = path.join(ioOf(r), 'out');
    let fd;
    try {
      fd = fs.openSync(f, 'r');
    } catch {
      return;
    }
    try {
      const b = Buffer.alloc(1 << 20);
      for (let n; (n = fs.readSync(fd, b, 0, b.length, r.read)) > 0; ) {
        r.sink.write(Buffer.from(b.subarray(0, n)));
        r.read += n;
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  // A note from the worker in a run's log: before the leader starts or after it ends, never beside it.
  function note(r, text, { last = false } = {}) {
    if (!r.io) return last ? r.sink.note(text) : r.sink.write(Buffer.from(text)); // a run from before #91
    fs.appendFileSync(path.join(ioOf(r), 'out'), text);
    pull(r);
    if (last) r.sink.end();
  }
  // The leader writes its exit as digits (a .tmp moved in place). Anything else (empty: a crash before
  // its bytes reached the disk) says nothing of how the job ended: a failure, never a success (#121 N4).
  const exitOf = (r) => {
    try {
      const s = fs.readFileSync(path.join(ioOf(r), 'exit'), 'utf8').trim();
      return /^\d+$/.test(s) ? Number(s) : 1;
    } catch {
      return null;
    }
  };
  // Its CPU seconds: the larger of what the beats saw (they miss its last seconds) and what its leader
  // counted at its end (it misses what left it: a daemon such as a build server). Null: neither.
  const cpuTimeOf = (r) => {
    let times = 0;
    try {
      times = timesSeconds(fs.readFileSync(path.join(ioOf(r), 'exit.times'), 'utf8'));
    } catch {}
    return +Math.max(r.used ?? 0, times).toFixed(1) || null;
  };
  // Whether its leader still runs; every beat, and from a timer for a quick end.
  function watch(r) {
    r.watch = setInterval(() => {
      const x = exitOf(r);
      if (x !== null) end(r, x);
    }, 500);
  }

  // ---- a run's processes: the live tree, every process seen in it before (pid + start time, so a
  // reused pid is never hit), and on Linux whatever carries the run's marker.
  // Null: ps gave no answer, so it is not known (#440), said once until it answers again.
  let mute = false;
  async function livePids(r, by) {
    if (WIN || r.container) return [];
    const rows = await psRows(by);
    const own = rows && (await markedPids(r.runId, by));
    if (!!own === mute) say((mute = !own) ? 'ps gave no answer: what runs is not known, so every run counts as running until it does (#440)' : 'ps answers again');
    if (!own) return null;
    const byPid = new Map(rows.map((p) => [p.pid, p]));
    const live = new Map();
    // Its group: the one this worker made, or a saved one only as groupTrusted says.
    r.groupOk = !!r.pgid && (!!r.child || groupTrusted(rows, r.pgid, r.procs));
    if (r.groupOk) for (const p of treeOf(rows, r.pgid)) live.set(p.pid, p);
    for (const [pid, start] of r.procs) if (byPid.get(pid)?.start === start) live.set(pid, byPid.get(pid));
    for (const pid of own) if (byPid.has(pid)) live.set(pid, byPid.get(pid));
    live.delete(process.pid);
    for (const p of live.values()) r.procs.set(p.pid, p.start);
    return [...live.keys()];
  }
  // A run started before #168 has the label <id>-<attempt>.
  const inspect = async (r) => containerState((await run('docker', ['inspect', '-f', CONTAINER_FMT, r.container], { timeout: 60_000 })).out, r.containerId, [r.runId, `${r.id}-${r.attempt}`]);
  const alive = async (r, by) => {
    if (r.container) return !!r.containerId && (await inspect(r)).running === true;
    if (WIN && r.child) return r.child.exitCode === null && r.child.signalCode === null;
    if (WIN) {
      const job = await jobOf(r);
      return job === undefined || job?.live > 0; // a failed query: as far as is known, it still runs (#212)
    }
    if (r.unit && fs.existsSync(cgroupOf(r.unit))) return true;
    return (await livePids(r, by))?.length !== 0; // no answer: as far as is known, it still runs (#440)
  };
  async function signal(r, hard) {
    if (r.container) return void (r.containerId && (await run('docker', ['rm', '-f', r.containerId], { timeout: 120_000 })));
    if (WIN) return void (winjob && (await run(winjob, ['kill', r.runId], { timeout: 30_000 })));
    const sig = hard ? 'SIGKILL' : 'SIGTERM';
    if (r.unit) await run('systemctl', ['--user', 'kill', `--signal=${hard ? 'KILL' : 'TERM'}`, `${r.unit}.scope`], { timeout: 30_000 });
    // The tree is taken before the kill: a process whose parent dies is adopted elsewhere.
    const pids = (await livePids(r)) ?? []; // no answer: its group, if it is known to be its own
    if (r.child ? r.pgid : r.groupOk) kill1(-r.pgid, sig);
    for (const pid of pids) kill1(pid, sig);
  }
  // TERM, KILL after 10 s, and back only once nothing of the run is left (review 15). False: some
  // of it would not die.
  async function killAll(r) {
    if (!(await alive(r))) return true;
    await signal(r, false);
    for (const t0 = Date.now(); Date.now() - t0 < KILL_AFTER && (await alive(r)); ) await sleep(200);
    for (let i = 0; (await alive(r)) && i < 150; i++) {
      if (i % 25 === 0) await signal(r, true);
      await sleep(200);
    }
    if (!(await alive(r))) return true;
    say(`job ${r.id} attempt ${r.attempt}: some of its processes would not die; its slot stays taken`);
    return false;
  }

  // What a saved run's log hid, read again, or why it cannot be: the secrets as they are now must be
  // the ones it was claimed with (their fingerprint), and a push run's own GitHub login must still be
  // readable. Each read once (#119 round 2, N1).
  function maskAgain(o) {
    const secrets = secretValues(cfg.secrets);
    // Not read again once means never: its log is the one that worker kept, notes and all (#130).
    if (o.blind) return { secrets, why: 'its output was not read again at an earlier restart' };
    if (o.maskSig !== sigOf(secrets)) return { secrets, why: 'its secret files changed since it was claimed' };
    if (!o.push) return { secrets };
    const given = ghConfigToken(path.join(o.dir, 'sh', 'gh'));
    return given ? { secrets, given } : { secrets, why: 'its GitHub config is gone' };
  }
  // A saved run's log made again from its io/out (the log file the last worker wrote goes), hiding
  // what the last one hid: the same bytes, the same log, so the server's offset still fits. A run
  // whose mask cannot be made again (mask.why) is never read again from io/out: its log could hide
  // the wrong values. Its masked log stays as it was, and it is lost (#119 B1).
  function rebuilt(o, mask) {
    const io = fs.existsSync(path.join(o.dir, 'io')) && !mask.why;
    if (mask.why) say(`job ${o.id}: ${mask.why}, so its output cannot be read again with the same values hidden; its log stays as it was`);
    if (io) fs.rmSync(path.join(o.dir, 'log'), { force: true });
    const r = newRun({ ...o, io, blind: !!mask.why }, mask.secrets);
    if (mask.given) r.sink.mask([token, ...mask.secrets, mask.given]);
    if (io) pull(r);
    return r;
  }
  async function pickUp(o, mask) {
    const r = rebuilt(o, mask);
    r.cpuAt = { t: intervalMs(), s: 0 };
    if (o.slot) slots.hold(o.slot, keyOf(r));
    runs.set(keyOf(r), r);
    say(`job ${o.id} attempt ${o.attempt}: picked up again`);
    watch(r);
    // A cancel the last worker had begun: this one finishes it.
    if (r.stopWhy && exitOf(r) === null) void killAll(r);
  }

  // A restarted worker (#91): on the same boot it picks up every run its last one launched (the run
  // goes on, or ended meanwhile and left its exit); a run not yet launched, one from before #91, and
  // after a reboot every run, is reported lost.
  let old = null;
  let unread = null; // there but not read: nothing in it is picked up, and nothing is swept (#130)
  try {
    old = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!Array.isArray(old?.runs ?? [])) (unread = 'its runs are not a list'), (old = null);
  } catch (e) {
    if (e.code !== 'ENOENT') unread = cut(e.message.split('\n')[0], 200);
  }
  if (unread) {
    try {
      fs.copyFileSync(stateFile, stateFile + '.unread'); // the next save writes state.json anew
    } catch {}
    say(`state.json could not be read (${unread}): nothing in it is picked up, and no run folder or container is removed; kept as state.json.unread`);
  }
  request = typeof old?.request === 'string' ? old.request : null; // a claim asked for just before
  const sameBoot = old?.boot === boot;
  const again = (o) => sameBoot && o.launched && fs.existsSync(path.join(o.dir, 'io'));
  async function takeBack(o) {
    if (!fs.existsSync(o.dir)) fs.mkdirSync(o.dir, { recursive: true });
    if (needsWinjob && !winjob && again(o)) {
      waiting.set(`${o.id}:${o.attempt}`, o);
      return say(`job ${o.id} attempt ${o.attempt}: left by the last worker, kept as it was until winjob builds`);
    }
    // Picked up only if its leader still runs or it ended meanwhile (its exit is there); a leader
    // gone with no exit (killed with its group) is lost, and nothing of it is adopted. The leader
    // first, then the exit: the leader writes its exit before it ends, so one that ends between the
    // two looks has left it.
    const look = newRun(o, []);
    const gone = again(o) && !(await alive(look)) && !fs.existsSync(path.join(o.dir, 'io', 'exit'));
    const mask = fs.existsSync(path.join(o.dir, 'io')) ? maskAgain(o) : { secrets: secretValues(cfg.secrets) };
    // Its look is the run's first: a failed cpu query counts toward the 12 said (#217).
    if (again(o) && !gone && !mask.why) return pickUp({ ...o, cpuFails: look.cpuFails }, mask);
    const r = rebuilt({ ...o, ended: true, lost: true, container: null }, mask);
    // Only on the same boot: after a reboot its pids mean nothing. By its recorded processes and
    // its marker, never by a command line.
    if (sameBoot && (!WIN || winjob)) r.stuck = !(await killAll(r));
    note(r, sameBoot ? '\n[jobq: the worker restarted; this run was ended]\n' : '\n[jobq: the worker restarted after a reboot; this run was lost]\n', { last: true });
    if (o.slot) slots.hold(o.slot, keyOf(r));
    runs.set(keyOf(r), r);
    say(`job ${o.id} attempt ${o.attempt}: left by the last worker${!sameBoot ? ' before a reboot' : gone ? ', its leader gone with no exit' : mask.why ? `, ${mask.why}` : ''}, reported lost`);
  }
  for (const o of old?.runs ?? []) await takeBack(o);
  // After the take-back: only the containers of the runs picked up stay. One of a run reported lost
  // (stopped with no exit, or its secrets changed while it runs) goes too (#121 N1).
  if (runner === 'docker' && !unread) await dockerCleanup(run, cfg.machine, cfg.home, [...runs.values()].filter((r) => !r.lost).map((r) => r.containerId).filter(Boolean));
  // Not awaited: a slow daemon must not hold back the first beat (a re-attached run's beat is due).
  if (runner === 'docker') void pruneWorkVolumes(run, cfg.machine, path.join(cfg.home, 'checkouts'), say).catch((e) => say(`work volumes: ${e.message}`));
  // A run folder state.json does not list (the worker died between making it and saving, or
  // between saving its report and removing it) is nobody's: it goes, secrets and all (N2).
  // A folder is told by where it is, not by how its path is written: a home through a link, or in
  // another case on Windows, is the same home (#130). Its real path names its real case too.
  const where = (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const listed = new Set((old?.runs ?? []).map((o) => where(o.dir)));
  // Only what is named as a run's (<id>-<attempt>): the folder's own-only mark stays (review of #230, M1).
  if (!unread)
    for (const n of fs.readdirSync(path.join(cfg.home, 'runs')).filter((n) => /^\d+-\d+$/.test(n))) {
      const d = path.join(cfg.home, 'runs', n);
      if (!listed.has(where(d))) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
    }
  save();

  // Serialize new users with eviction. Jobs already using a repo (including
  // reattached jobs) remain in runs through killAll and the final report.
  const cacheAccess = serial();
  const caches = makeCaches(); // what each idle cache held when last walked (#151)
  let pausedSaid = false; // said once while a run that would not die pauses the tidy
  const tidy = () => cacheAccess(() => {
    if (slots.stuck()) {
      if (!pausedSaid) say('cache tidy paused: a run would not die');
      pausedSaid = true;
      return { removed: 0 };
    }
    pausedSaid = false;
    return caches.tidy(cfg, new Set([...runs.values(), ...waiting.values()].map((r) => r.cache)), say);
  });
  // Not awaited: it walks every idle cache, and the first beat must not wait for it (a re-attached
  // run's beat is due within the server's lost window, #147 review). A new job's cache waits for it
  // through cacheAccess. After the own-only walk, which goes over the cache too: beside it, a rmdir
  // met the walk's icacls (EBUSY, #246).
  void walked.then(tidy).then((r) => say(`cache tidy at start: ${r?.removed ?? 0} removed`)).catch((e) => say(`cache tidy at start: ${e.message}`));

  const git = (args, o) => run('git', args, { timeout: 600_000, ...o });
  // A job gets its commit's bytes on every machine: no line-end conversion, whatever the machine's
  // git config or attributes say (Git for Windows: autocrlf, text=auto with core.eol native). Each
  // slot's own config says so before its checkout, so the job's own git agrees too.
  const LF = ['core.autocrlf=false', 'core.eol=lf'];

  // ---- preparing: the commit in a slot worktree; the installs its lockfiles need
  async function checkout(r, c) {
    const bare = path.join(reposDir, ...c.repo.split('/')) + '.git';
    r.bare = bare;
    if (c.mirror) {
      // A PC: the server's mirror is a local folder; fetch the one commit from it into a bare repo of our own.
      if (!fs.existsSync(bare)) await git(['init', '-q', '--bare', bare]);
      const f = await git(['--git-dir', bare, 'fetch', '-q', '--upload-pack', 'git -c uploadpack.allowAnySHA1InWant=true upload-pack', c.mirror, c.sha]);
      if (f.code !== 0) throw new Error(`fetch from the mirror failed: ${f.out.trim()}`);
    } else r.ref = c.ref;
    r.slot = slots.take(c.repo, keyOf(r), c.sha);
    r.slotLast = slotHead(r.slot)?.last ?? null; // on the page and in jobq status (#48)
    fs.mkdirSync(path.dirname(r.slot), { recursive: true });
    save();
    // A ref per slot at the commit it holds, in the repo whose objects it borrows: else a gc there (git
    // runs one by itself after fetches) drops them, since the slot's own refs are not the repo's (#100).
    const held = await git(['--git-dir', bare, 'update-ref', `refs/slots/${path.basename(path.dirname(r.slot))}/${path.basename(r.slot)}`, c.sha]);
    if (held.code !== 0) throw new Error(`checkout of ${c.sha} failed: ${held.out.trim()}`);
    // A private index, refs and config per slot. The bare mirror supplies objects only.
    const checkoutGit = async (...args) => {
      const result = await git(args);
      if (result.code !== 0) throw new Error(`checkout of ${c.sha} failed: ${result.out.trim()}`);
    };
    if (!fs.existsSync(path.join(r.slot, '.git'))) await checkoutGit('init', '-q', r.slot);
    // A slot checked out before its line-end settings (its files may be converted): drop its index,
    // so the checkout below writes every file again.
    if ((await git(['-C', r.slot, 'config', '--local', '--get', 'core.eol'])).out.trim() !== 'lf') fs.rmSync(path.join(r.slot, '.git', 'index'), { force: true });
    for (const c of LF) await checkoutGit('-C', r.slot, 'config', '--local', ...c.split('='));
    const objects = path.join(r.slot, '.git/objects/info');
    fs.mkdirSync(objects, { recursive: true });
    fs.writeFileSync(path.join(objects, 'alternates'), posix(path.resolve(bare, 'objects')) + '\n');
    await checkoutGit('-C', r.slot, 'config', '--replace-all', 'remote.origin.url', `https://github.com/${c.repo}.git`);
    await checkoutGit('-C', r.slot, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
    await checkoutGit('-C', r.slot, 'checkout', '-q', '-f', '--detach', c.sha);
    await checkoutGit('-C', r.slot, 'clean', ...CLEAN);
    noRefs(path.join(r.slot, '.git'));
    const now = new Date();
    fs.utimesSync(path.join(r.slot, '.git', 'HEAD'), now, now); // used now, also for the same commit (slotHead)
  }
  const imageSteps = serial();
  const runImage = (slot, r) =>
    imageSteps(async () => {
      const files = cfg.docker.imageFiles.map((f) => path.join(slot, f));
      const tag = imageTag(cfg.docker.image, files);
      if ((await run('docker', ['image', 'inspect', tag], { timeout: 60_000 })).code === 0) return tag;
      note(r, `[jobq] building the image ${tag} (once per lockfile; a few minutes)\n`);
      const ctx = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-image-'));
      for (const f of files) fs.writeFileSync(path.join(ctx, path.basename(f)), fs.readFileSync(f, 'latin1').replace(/\r/g, ''), 'latin1');
      const tmp = `${tag}-tmp-${process.pid}`;
      const b = await run('docker', imageBuildArgs({ tag: tmp, ctx, memory: cfg.docker.memory }), { env: { ...process.env, DOCKER_BUILDKIT: '0' }, timeout: 3_600_000 });
      fs.rmSync(ctx, { recursive: true, force: true });
      const ok = b.code === 0 && (await run('docker', ['tag', tmp, tag])).code === 0;
      await run('docker', ['rmi', tmp]);
      if (!ok) throw new Error(`the image build failed: ${b.out.trim().slice(-2000)}`);
      // Disk stays bounded: the 2 newest images, no dangling layers (by the image's label), no build cache older than a week.
      const older = (await run('docker', ['images', cfg.docker.image, '--format', '{{.Repository}}:{{.Tag}}'])).out.split('\n').filter(Boolean).slice(2);
      if (older.length) await run('docker', ['rmi', ...older]);
      if (cfg.docker.imageLabel) await run('docker', ['image', 'prune', '-f', '--filter', `label=${cfg.docker.imageLabel}`]);
      await run('docker', ['builder', 'prune', '-f', '--filter', 'until=168h']);
      return tag;
    });

  // Whom a run's job runs as (#102): docker.user ("worker": this worker's own), else its image's USER
  // (asked once per tag); null for root, as before. On a Linux host only the worker's own: an image
  // with another USER is refused before its container starts (review of #281).
  const users = new Map();
  async function runUser(tag) {
    if (cfg.docker.user) return cfg.docker.user === 'worker' ? ownUser() : cfg.docker.user;
    if (!users.has(tag)) {
      const i = await run('docker', ['image', 'inspect', '-f', '{{.Config.User}}', tag], { timeout: 60_000 });
      if (i.code !== 0) throw new Error(`could not inspect the image ${tag}: ${i.out.trim()}`);
      users.set(tag, imageUser(i.out));
    }
    const u = users.get(tag);
    if (u && process.platform === 'linux') throw new Error(`the image runs as ${u}: set docker.user "worker" on a Linux host`);
    return u;
  }

  // An image's working folder (its WORKDIR), where its own install is: a container's seed.
  const seeds = new Map();
  async function imageSeed(tag) {
    if (!seeds.has(tag)) {
      const i = await run('docker', ['image', 'inspect', '-f', '{{.Config.WorkingDir}}', tag], { timeout: 60_000 });
      if (i.code !== 0) throw new Error(`could not inspect the image ${tag}: ${i.out.trim()}`);
      const d = i.out.trim();
      seeds.set(tag, d && d !== '/' ? d : null);
    }
    return seeds.get(tag);
  }

  // ---- running
  async function start(c) {
    const dir = path.join(cfg.home, 'runs', `${c.id}-${c.attempt}`);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const d of ['sh', 'keep']) fs.mkdirSync(path.join(dir, d), { recursive: true });
    // io/out is the job's output as it wrote it, secrets and all, until the run reports: only the
    // worker's user reads it (#119 B2).
    fs.mkdirSync(path.join(dir, 'io'), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(dir, 'io'), 0o700);
    // Its CPU set (#253): from the sets of the runs going on now, so one that ended gave its back. An
    // exclusive run has every CPU: nothing else starts beside it. A CI hold has none, by the plan's own
    // rule (noSet, #312): its process only waits, and the runner's own job does the work outside its tree.
    const cpus = cores && !c.exclusive && !noSet(c) ? cpuSet(Math.ceil(c.cap), cores, [...runs.values()].filter((x) => x.cpus && !x.ended).map((x) => x.cpus)) : null;
    const r = newRun({ id: c.id, attempt: c.attempt, runId: freshRunId(c), dir, cache: c.repo ? cacheDir(cfg.home, c.repo) : null, pair: c.pair ?? null, io: true, push: !!c.needs?.includes('gh-push'), cpus });
    if (r.pair != null) fs.mkdirSync(path.join(cfg.home, 'pairs', String(r.pair)), { recursive: true });
    runs.set(keyOf(r), r);
    save();
    say(`job ${c.id} attempt ${c.attempt}: ${c.kind} (${c.cap} cores${cpus ? `, CPUs ${cpuText(cpus)}` : ''}) ${cut(c.cmd, 120)}`);
    try {
      // A CI hold has no commit; every other job, a gate too, runs in a checkout of its own.
      let cwd = dir;
      let installs = [];
      let pnpm = null;
      for (const n of c.needs ?? []) {
        const m = /^secrets:(.+)$/.exec(n);
        if (m && !(Object.hasOwn(cfg.secrets, m[1]) && fs.existsSync(cfg.secrets[m[1]]))) throw new Error(`this machine has no ${n}`);
      }
      const inDocker = runner === 'docker';
      if (c.repo) {
        await checkout(r, c); // the repo checked first: no cache folder for one this worker does not serve (#151)
        await cacheAccess(() => caches.prepare(r.cache));
        cwd = r.slot;
        if (!inDocker) installs = installsOf(r.slot), pnpm = pnpmOf(r.slot);
      }
      const sh = path.join(dir, 'sh');
      fs.writeFileSync(path.join(sh, 'cmd.sh'), c.cmd + '\n');
      fs.writeFileSync(path.join(sh, 'keep.txt'), (c.keep ?? []).join('\n') + ((c.keep ?? []).length ? '\n' : ''));
      fs.writeFileSync(path.join(sh, 'trace.sh'), traceScript());
      const at = (f) => (inDocker ? `/jobq/${f}` : posix(path.join(sh, f)));
      if (cfg.prelude) fs.copyFileSync(cfg.prelude, path.join(sh, 'prelude.sh')); // where a container sees it too
      if (r.stopWhy) throw Object.assign(new Error(`stopped before it started (${r.stopWhy})`), { stopped: true });
      // One more beat first: a cancel that came during the checkout stops it here.
      await beat();
      if (r.stopWhy) throw Object.assign(new Error(`stopped before it started (${r.stopWhy})`), { stopped: true });
      const image = inDocker ? await runImage(r.slot, r) : null;
      if (image && capsImage.use(image)) void caps.check();
      if (inDocker && c.repo) installs = containerInstalls(r.slot, await imageSeed(image));
      const push = !!c.needs?.includes('gh-push');
      r.user = image ? await runUser(image) : null;
      const as = r.user && { id: r.user, home: '/tmp/jobq-home', own: [WORK, `${WORK}/node_modules`], deep: [WORK, ...namedVolumes(cfg.docker)], mounts: mountPoints(cfg.docker) }; // a lasting work copy (#48) may hold another user's files
      fs.writeFileSync(path.join(sh, 'lead.sh'), leadScript({ script: at('run.sh'), out: inDocker ? '/jobq-io/out' : posix(path.join(dir, 'io', 'out')), exit: inDocker ? '/jobq-io/exit' : posix(path.join(dir, 'io', 'exit')), limit: timeLimit(c.max) * 60, as, ...(WIN && !inDocker ? { stop: `${sq(posix(winjob))} kill ${sq(r.runId)}` } : {}) }));
      const traced = !selfTraced(c.cmd);
      if (!traced) fs.mkdirSync(path.join(dir, 'io'), { recursive: true }), fs.writeFileSync(path.join(dir, 'io', 'trace'), noTrace(SELF_TRACED));
      fs.writeFileSync(path.join(sh, 'run.sh'), runScript({ container: inDocker, sha: c.sha, tools: inDocker ? '/jobq-tools' : posix(gh.dir), bashDir: inDocker ? null : bashDir, push, prelude: cfg.prelude ? at('prelude.sh') : null, installs, pnpm, pmDir: posix(path.join(sh, 'pm')), pmCache: r.cache, cmdFile: at('cmd.sh'), keepFile: at('keep.txt'), keepDir: inDocker ? '/out' : posix(path.join(dir, 'keep')), trace: traced ? { file: inDocker ? '/jobq-io/trace' : posix(path.join(dir, 'io', 'trace')), init: at('trace.sh') } : null }));
      if (push && inDocker && !fs.existsSync(gh.linux)) throw new Error('GitHub CLI missing from container tools');
      // A push job's gh reads a config of its own run; every other job's points at a folder that does not exist.
      let ghDir = null;
      if (push) {
        const credential = await gh.credential();
        r.sink.mask([token, ...r.secrets, credential.token]);
        writeGhConfig((ghDir = path.join(sh, 'gh')), credential);
      }
      if (r.stopWhy) throw Object.assign(new Error('stopped before launch'), { stopped: true });
      await launch(r, c, cwd, image, ghDir);
    } catch (e) {
      note(r, `\n[jobq] ${e.message}\n`);
      end(r, e.stopped ? 143 : 1);
    }
  }

  async function launch(r, c, cwd, image, ghDir) {
    if (stopping) return; // the stop has saved and goes: the next worker finds the run claimed, never launched (#121 N5)
    const script = posix(path.join(r.dir, 'sh', 'lead.sh'));
    // JOBQ_RUN marks every process of the run.
    // A tool the checks found on its default path (#114) is named for the job, unless its env names it
    // (as caps.sh reads it: an empty value names nothing).
    const found = Object.fromEntries(Object.entries(caps.env()).filter(([k]) => !process.env[k]));
    const env = { ...jobEnv(runner === 'docker' ? process.env : { ...process.env, ...found }, cfg, c), JOBQ_RUN: r.runId };
    env.GH_CONFIG_DIR = ghDir ?? path.join(r.dir, 'no-gh');
    let p;
    if (runner === 'docker') {
      r.container = `jobq-${r.runId}`; // its own on the daemon, as its mark is (#168)
      const denv = dockerEnv(env, c.max, { ...caps.env(), ...cfg.docker.env });
      const pairDir = r.pair != null ? path.join(cfg.home, 'pairs', String(r.pair)) : null;
      const args = dockerArgs({ asUser: !!r.user, github: { binary: fs.existsSync(gh.linux) ? gh.linux : null, configDir: ghDir }, name: r.container, machine: cfg.machine, home: path.resolve(cfg.home), run: r.runId, image, cpus: c.cap, cpuset: r.cpus, slot: r.slot, objects: path.join(r.bare, 'objects'), work: workVolume(r.slot), shDir: path.join(r.dir, 'sh'), ioDir: ioOf(r), keepDir: path.join(r.dir, 'keep'), pairDir, cacheDir: r.cache, env: denv, kind: c.kind, docker: cfg.docker });
      save(); // its name first: a worker that dies now still finds it, and removes it
      const d = await run('docker', args, { timeout: 600_000 });
      // Its id: the 64-hex line docker run prints, whatever else comes with it (a warning) (#121 N3).
      const id = d.code === 0 ? d.out.split(/\r?\n/).map((l) => l.trim()).findLast((l) => /^[0-9a-f]{64}$/.test(l)) : undefined;
      if (!id) {
        // With no --rm, a container the daemon made before it failed stays: it goes by its name (#121 N2).
        // A docker run stopped at its time limit can still be under way at the daemon, so this rm can
        // come before its container exists. One made after it carries the machine's label, and goes at
        // the worker's next start (the docker cleanup), not before (review of #226).
        await run('docker', ['rm', '-f', r.container], { timeout: 120_000 });
        note(r, `\n[jobq] could not start its container: ${d.code === 0 ? 'docker run printed no container id: ' : ''}${d.out.trim().slice(-2000)}\n`);
        return end(r, 125);
      }
      r.containerId = id;
    } else {
      // Its own session: nothing of the worker's (a stop, its service's end) reaches it (#91). On
      // Windows, detached also keeps it out of the job libuv puts a child in, which dies with the worker.
      if (runner === 'systemd') r.unit = `jobq-${r.runId}`;
      p = runner === 'systemd'
        ? spawn('systemd-run', systemdArgs({ unit: r.unit, cap: c.cap, bash: cfg.bash, script, cpus: r.cpus }), { cwd, env, detached: true, stdio: 'ignore' })
        : WIN
          ? holder(r, cwd, env, script)
          : r.cpus // taskset sets it and execs the bash: the leader's pid stays the one spawned
            ? spawn('taskset', ['-c', cpuText(r.cpus), cfg.bash, script], { cwd, env, detached: true, stdio: 'ignore' })
            : spawn(...yielding(cfg, [cfg.bash, script]), { cwd, env, detached: true, stdio: 'ignore' });
      r.child = p;
      r.pgid = WIN ? null : p.pid;
      p.on('error', (e) => (note(r, `\n[jobq] could not start: ${e.message}\n`), end(r, 127)));
    }
    // Its leader by pid and start time, so a restarted worker tells it from a later process with that
    // pid; then it is launched, and saved. A stop during the look waits for it: saved before, the next
    // worker took the run for one never launched, lost it, and on a Mac (no marker) its leader ran on
    // beside the job's next attempt (#121 N5).
    const step = (async () => {
      if (p && !WIN) {
        const row = (await psRows())?.find((x) => x.pid === p.pid);
        if (row) r.procs.set(row.pid, row.start);
      }
      r.launched = true;
      r.cpuAt = { t: intervalMs(), s: 0 };
      save();
    })();
    launching.add(step);
    await step.finally(() => launching.delete(step));
    watch(r);
    if (r.stopWhy) void killAll(r);
  }

  // A Windows plain run's holder (winjob run), its stderr kept beside the run: the reason it gives
  // when it cannot start the run (exit 127) or loses it.
  function holder(r, cwd, env, script) {
    const err = fs.openSync(path.join(r.dir, 'holder.err'), 'w');
    try {
      return spawn(winjob, ['run', r.runId, cfg.bash, script], { cwd, env, detached: true, stdio: ['ignore', 'ignore', err], windowsHide: true });
    } finally {
      fs.closeSync(err);
    }
  }
  const holderSays = (r) => {
    try {
      return fs.readFileSync(path.join(r.dir, 'holder.err'), 'utf8').trim().slice(-2000);
    } catch {
      return '';
    }
  };

  // Each run finishes on its own: a slow upload holds up no other run's report.
  function end(r, exit) {
    if (r.ended) return;
    clearInterval(r.watch);
    r.ended = true;
    r.exit = exit;
    finish(r).catch((e) => {
      say(`job ${r.id}: ${e.message}`);
      r.finished = true;
    });
  }
  // What a run left when its leader ended (#87), as "<name> <pid>". jobq's own processes are never
  // named: lead.sh and run.sh, their forks (the lead's watchdog, the trace's reader, which lives while
  // a leftover holds the trace's pipe) and their children (the watchdog's sleep, the reader's head).
  async function leftOf(r) {
    const pids = await livePids(r);
    const rows = pids?.length ? await psRows() : null;
    if (!rows) return [];
    const ours = [path.join(r.dir, 'sh', 'lead.sh'), path.join(r.dir, 'sh', 'run.sh')];
    const jobq = new Set(rows.filter((p) => ours.some((f) => p.args.includes(f))).map((p) => p.pid));
    const name = new Map(rows.map((p) => [p.pid, path.basename(p.args.split(' ')[0])]));
    const kid = new Map(rows.map((p) => [p.pid, p.ppid]));
    return pids.filter((pid) => !jobq.has(pid) && !jobq.has(kid.get(pid))).map((pid) => `${name.get(pid) ?? '?'} ${pid}`);
  }
  // The kept files, piece by piece: a piece that fails is sent again, the ones before it are not.
  // Null once the server has them all, else why not.
  async function sendFiles(r, tgz) {
    let still = 0; // pieces that brought it no further
    for (let at = 0; at < tgz.length; ) {
      const piece = tgz.subarray(at, at + UPLOAD_PIECE);
      const up = await until(`job ${r.id} files`, () => api('PUT', `/api/jobs/${r.id}/files?machine=${cfg.machine}&attempt=${r.attempt}&at=${at}&of=${tgz.length}`, piece, 60_000 + Math.ceil((piece.length / UPLOAD_RATE) * 1000)), UPLOAD_TRIES);
      if (up.failed) return `after ${UPLOAD_TRIES} tries: ${up.failed}`;
      if (up.status !== 200 || !Number.isInteger(up.json?.have)) return `(${up.status} ${up.json?.error ?? 'no answer to a piece'})`;
      if (up.json.have <= at && ++still >= UPLOAD_TRIES) return `(the server still has ${up.json.have} of ${tgz.length} bytes after ${UPLOAD_TRIES} pieces)`;
      at = up.json.have;
    }
    return null;
  }
  // After the leader: the rest of its processes, the kept files, the counts; done once the log is in.
  async function finish(r) {
    // #87: what the job left running when its leader ended (a daemon, a server) is stopped, and named.
    const left = r.container || WIN ? [] : await leftOf(r);
    r.stuck = !(await killAll(r));
    r.over = !r.stuck && !r.lost; // nothing of it runs any more: the next beat gives its cores back
    if (left.length) note(r, `[jobq] left running: ${left.join(', ')}; ${r.stuck ? 'not all of it would stop' : 'stopped'}\n`);
    if (r.containerId) await run('docker', ['rm', '-f', r.containerId], { timeout: 120_000 }); // ended, its exit read: it goes
    if (r.io) pull(r); // the last output
    r.sink.end();
    if (!r.lost) {
      r.counts = parseCounts(r.sink.lastText());
      if (r.exit !== 0) r.noBrowser = missingBrowser(r.sink.lastText(Infinity), browsersDir());
      const keep = path.join(r.dir, 'keep');
      if (fs.existsSync(keep) && fs.readdirSync(keep).length) {
        const t = await run('tar', ['-czf', '../keep.tgz', '.'], { cwd: keep, timeout: 600_000 });
        if (t.code !== 0) note(r, `[jobq] could not pack the kept files: ${t.out.trim()}\n`, { last: true });
        else {
          const tgz = fs.readFileSync(path.join(r.dir, 'keep.tgz'));
          // A few tries of a piece, then the job reports without its files.
          const why = await sendFiles(r, tgz);
          if (why) note(r, `[jobq] gave up uploading the kept files ${why}\n`, { last: true });
        }
      }
    }
    r.finished = true; // the beats send done once the server has the whole log
  }

  async function report(r) {
    const body = r.lost ? { machine: cfg.machine, attempt: r.attempt, lost: true } : { machine: cfg.machine, attempt: r.attempt, exit: r.exit, peak: r.peak || null, cpuS: cpuTimeOf(r), counts: r.counts, ...(r.noBrowser && { noBrowser: r.noBrowser }), vitals: r.vmax, waits: waitsOf(r.seen ?? {}), ...(r.wait ?? {}) };
    // Its steps (#69), masked as its log is and named only as its command names them (#187); io/trace
    // goes with io once the server has the report.
    if (!r.lost) {
      let cmd = '';
      try {
        cmd = fs.readFileSync(path.join(r.dir, 'sh', 'cmd.sh'), 'utf8').replace(/\n$/, '');
      } catch {}
      body.steps = readTrace(path.join(r.dir, 'io', 'trace'), { secrets: r.sink.values, cmd });
    }
    const res = await until(`job ${r.id} done`, () => api('POST', `/api/jobs/${r.id}/done`, body));
    say(`job ${r.id} attempt ${r.attempt}: ${r.lost ? 'lost' : `exit ${r.exit}`} -> ${res.json?.state ?? res.status}`);
    // What holds a secret goes first (its unmasked output, a push run's gh config): a crash after
    // this finds the run in state.json with no io, reports it again (the server has it) and never
    // reads it again (#119 round 2, N2).
    for (const d of ['io', path.join('sh', 'gh')]) fs.rmSync(path.join(r.dir, d), { recursive: true, force: true, maxRetries: 5 });
    runs.delete(keyOf(r));
    save(); // out of state.json before its folder goes: a restart never finds a run half gone
    if (r.slot) slots.free(r.slot, keyOf(r), { stuck: r.stuck });
    if (r.cache) await tidy();
    if (r.ref && r.bare) await git(['--git-dir', r.bare, 'update-ref', '-d', r.ref]);
    // Its folder, a push job's own gh config (sh/gh) with it: kept until now, so a worker restarted
    // before this report still hides that token when it reads the run's output again (#119 B1).
    fs.rmSync(r.dir, { recursive: true, force: true, maxRetries: 5 });
    // The fixed TMPDIR keeps no leftovers once no job runs (nothing of a finished run stays), and no
    // process that would not die may still use it.
    if (cfg.tmp && !slots.stuck() && ![...runs.values()].some((x) => !x.finished && !x.lost))
      for (const f of fs.readdirSync(cfg.tmp)) fs.rmSync(path.join(cfg.tmp, f), { recursive: true, force: true, maxRetries: 3 });
    save();
  }

  // ---- beats: every run until its result is in, each with its next piece of log
  let beating = null;
  let echo = null; // the last loopback round trip not read yet (#401), and the one under way
  let echoing = null;
  // Its CPU wait so far (#260), from its systemd scope: kept as r.wait, so its report carries the last.
  const waitOf = (r) => {
    if (!r.launched || r.ended || !r.unit) return null;
    const now = scopeWait(cgroupOf(r.unit));
    if (!now) return null;
    now.t = intervalMs();
    r.waitAt ??= now;
    r.shared = setShared(r, runs.values());
    addMet(r, runs.values(), now.t);
    const w = waitSince(r.waitAt, now);
    if (w) r.wait = { ...w, shared: r.shared, met: r.met ?? null };
    return r.wait ?? null;
  };
  const cpuOf = async (r, by) => {
    if (!r.launched || r.ended) return null;
    const t = intervalMs();
    let s = null;
    const scope = r.unit && cgroupOf(r.unit);
    if (scope) {
      try {
        s = Number(fs.readFileSync(path.join(scope, 'cpu.stat'), 'utf8').match(/usage_usec (\d+)/)[1]) / 1e6;
      } catch {}
    } else if (r.container) {
      const st = await run('docker', ['stats', '--no-stream', '--format', '{{.CPUPerc}}', r.container], { timeout: 20_000 });
      const pct = parseFloat(st.out);
      return Number.isFinite(pct) ? usedAt(r, +(pct / 100).toFixed(2), t) : null;
    } else if (WIN) s = (await jobOf(r))?.s ?? null;
    else if (process.platform === 'linux') {
      const pids = await livePids(r, by);
      if (pids) s = cpuSeconds(pids);
    } else {
      const pids = new Set(await livePids(r, by));
      const out = await psOut(['-A', '-o', 'pid=,%cpu='], by);
      if (!pids.size || out === null) return null;
      const rows = out.split('\n').map((l) => l.trim().split(/\s+/));
      return usedAt(r, +(rows.filter((x) => pids.has(Number(x[0]))).reduce((a, x) => a + Number(x[1]), 0) / 100).toFixed(2), t);
    }
    if (s === null) return null;
    return coresSince(r, s, t);
  };
  async function beatOnce() {
    if (cannot && needsWinjob && ++beats % RETRY_BEATS === 0) {
      const why = buildWinjob();
      // The kept runs first, each out of waiting only once it is in runs (a save between keeps it; takeBack
      // puts it in runs with no await after, so no save sees it in both); the claims, still told it
      // cannot, take no slot of theirs meanwhile.
      if (!why) for (const [k, o] of waiting) await takeBack(o), waiting.delete(k);
      setCannot(why);
    }
    const v = vitals();
    if (uncapped) v.uncapped = true;
    // #268: the CPUs its runs' sets come from, so the plan counts CPUs too and never starts a run that would share one.
    if (cores) v.setCpus = cores.flat().length;
    const ms = echo;
    echo = null;
    if (runs.size) echoing ??= loopbackMs().then((x) => ((echo = x), (echoing = null)));
    const jobs = [];
    // The server takes a machine for silent after 90 s and gives its runs to others: a slow ps holds up no beat (#440).
    const by = intervalMs() + 40_000;
    for (const r of runs.values()) {
      if (r.launched && !r.ended) {
        pull(r);
        // Its leader gone and no exit: killed whole. By this worker or the last (a cancel): 143; by
        // anything else, it cannot be told how it ended, so lost. A container says its own exit.
        if (exitOf(r) === null && !(await alive(r, by)) && exitOf(r) === null) {
          const st = r.container ? await inspect(r) : null;
          if (st?.ours && !st.running) end(r, st.exit);
          else if (r.stopWhy) end(r, 143);
          else if (WIN && r.child?.exitCode === 127) {
            note(r, `\n[jobq] could not start: ${holderSays(r)}\n`);
            end(r, 127);
          } else {
            r.lost = true;
            note(r, `\n[jobq] the run ended with no exit status (${(WIN && holderSays(r)) || 'killed from outside jobq'}): reported lost\n`);
            end(r, null);
          }
        }
      }
      const cpu = await cpuOf(r, by);
      const wait = waitOf(r);
      if (r.launched && !r.ended) r.seen = seeWaits(r.seen ?? {}, intervalMs(), r.unit ? scopeStalls(cgroupOf(r.unit)) : null, { gpu: v.gpuLoad, gpu_mem: v.gpuMemPct, gpu_clock: v.gpuClockPct, loop: ms });
      if (cpu !== null) r.peak = Math.max(r.peak, cpu);
      if (!r.ended) for (const [k, x] of [['cpuTemp', v.cpuTemp], ['gpuTemp', v.gpuTemp]]) if (x != null) r.vmax[k] = Math.max(r.vmax[k] ?? x, x);
      if (!r.ended && v.throttled) r.vmax.throttled = true;
      jobs.push({ id: r.id, attempt: r.attempt, ...(cpu !== null ? { cpu } : {}), ...(r.over ? { over: true } : r.cpus ? { cpus: cpuText(r.cpus) } : {}), ...(wait ?? {}), ...slotOf(r), log: r.sink.chunk(r.acked) ?? undefined });
    }
    for (const o of waiting.values()) jobs.push({ id: o.id, attempt: o.attempt });
    save(); // the processes seen in this beat, for a restarted worker
    const updating = update.status([...runs.values()].filter((r) => !r.launched).length);
    const res = await api('POST', '/api/beat', { machine: cfg.machine, jobq: JOBQ, ...(updating && { updating }), setup, settings: settingsOf(cfg.prelude), busy: v.busy, vitals: v, github: gh.status(), caps: caps.status(), ...(drawn && { drawn }), jobs, ...(cannot ? { cannot } : {}) });
    answered++;
    if (res.status !== 200) throw new Error(`beat: ${res.status} ${res.json?.error ?? ''}`);
    if (res.json.githubLogin) void gh.login();
    if ((res.json.drawsOn ?? null) !== chip) {
      chip = res.json.drawsOn ?? null;
      if (chip) void caps.check();
      else drawn = null;
    }
    for (const [k, size] of Object.entries(res.json.acked ?? {})) if (runs.has(k)) runs.get(k).acked = size;
    for (const s of res.json.stop ?? []) {
      const r = runs.get(`${s.id}:${s.attempt}`);
      // A kept run cannot be stopped yet: the server asks again each beat, and it is stopped once taken back.
      if (!r && waiting.has(`${s.id}:${s.attempt}`) && !stopsSaid.has(`${s.id}:${s.attempt}`)) {
        stopsSaid.add(`${s.id}:${s.attempt}`);
        say(`job ${s.id} attempt ${s.attempt}: stop (${s.why}) waits until winjob builds`);
      }
      if (!r || r.stopWhy) continue;
      r.stopWhy = s.why;
      // Not the server's run any more: nothing of its log or result is wanted.
      if (s.why === 'stale' || s.why === 'unknown') r.abandoned = true;
      say(`job ${s.id} attempt ${s.attempt}: stop (${s.why})`);
      save(); // a worker started again finishes this stop (#91)
      if (r.launched && !r.ended) void killAll(r);
    }
    for (const r of [...runs.values()]) if ((r.finished || r.lost) && (r.acked >= r.sink.size || r.abandoned) && !r.reporting) (r.reporting = true), report(r).catch((e) => ((r.reporting = false), say(`job ${r.id}: ${e.message}`)));
    // Last, so nothing here holds up a stop or an ack. An older server lists no pairs: nothing goes.
    if (Array.isArray(res.json.pairs)) prunePairs(path.join(cfg.home, 'pairs'), res.json.pairs, new Set([...runs.values()].map((r) => r.pair).filter((x) => x != null)), { say });
    update.offer(res.json.jobq); // an older server names none: nothing to follow
    if (!stopping && !waiting.size && restartable([...runs.values()], launching.size) && update.swap()) void quit('update');
  }
  // Beats never overlap: a call made while one is under way waits for it.
  // #324: its setup, for the server's paces: platform, runner, WSL, CPUs, memory (the kernel's version
  // moves with every upgrade, not the pace).
  const wsl = (() => { try { return /microsoft/i.test(fs.readFileSync('/proc/sys/kernel/osrelease', 'utf8')); } catch { return false; } })();
  const setup = `${process.platform} ${cfg.runner}${wsl ? ' wsl' : ''} ${os.cpus().length}c ${Math.round(os.totalmem() / 1024 ** 3)}G`;
  const beat = () => (beating ??= beatOnce().catch((e) => say(e.message)).finally(() => (beating = null)));

  // ---- claims: a request id is kept (in state.json too) until the server gives a definite answer,
  // so a lost reply gets the same claim back, even across a restart: the worker never gives up on a claim.
  // It claims while its machine is off too: the server gives an off machine only its CI holds.
  async function claims() {
    await walked.catch(() => new Promise(() => {})); // none before the home is private (a refusal ends the worker)
    while (!stopping) {
      if (!request && update.holdsClaims()) {
        await sleep(cfg.beatMs);
        continue;
      }
      if (!request) {
        request = crypto.randomUUID();
        save();
      }
      let r;
      try {
        r = await api('POST', '/api/claim', { machine: cfg.machine, request, repos: posix(reposDir), ...(cannot ? { cannot } : {}) }); // the server may not have its beat yet
        // Answered after the stop began: the request stays saved, and the next worker gets the same claim (#121 N5).
        if (stopping) return void say('claim answered after the stop began: left for the next worker, which asks again with the same request');
      } catch (e) {
        say(`claim: ${e.cause?.code ?? e.message}; trying the same claim again`);
        await sleep(cfg.beatMs);
        continue;
      }
      if (r.status === 200 || r.status === 204 || r.status === 503 || (r.status >= 400 && r.status < 500)) request = null; // definite
      if (r.status === 200) {
        start(r.json); // saves, with no request pending
        continue; // another may fit
      }
      save();
      if (r.status >= 400) say(`claim: ${r.status} ${r.json?.error ?? ''}`);
      await sleep(cfg.beatMs);
    }
  }

  // A stop leaves the runs running (#91): the next worker picks them up.
  const quit = async (sig) => {
    stopping = true;
    say(`${sig}: the runs go on; the next worker picks them up`);
    while (launching.size) await Promise.allSettled([...launching]); // one begun meanwhile too (#121 N5)
    save();
    process.exit(0);
  };
  process.on('SIGTERM', () => quit('SIGTERM'));
  process.on('SIGINT', () => quit('SIGINT'));
  if (!WIN) process.on('SIGHUP', () => quit('SIGHUP')); // its ssh session went (the keeper's start uses setsid, so no HUP there)

  say(`worker for ${cfg.machine} (${runner}${uncapped ? ', uncapped' : ''}) on ${cfg.url}`);
  claims();
  for (;;) {
    await beat();
    await sleep(cfg.beatMs);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) {
    process.stderr.write('usage: node worker.mjs <config.json>\n');
    process.exit(2);
  }
  main(process.argv[2]).then((code) => code !== undefined && process.exit(code));
}
