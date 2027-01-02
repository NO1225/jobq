// The queue's server: the HTTP API, the database, the code
// mirror, the lost-machine and max-time checks, and the keeper that starts workers over ssh.
// Run: node --no-warnings=ExperimentalWarning server.mjs   (env: JOBQ_DATA, JOBQ_CONFIG, JOBQ_LISTEN, JOBQ_KEEPER)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { plan, pick, makeEstimator, held, portBase, shapes, runningEnd, lacks, eligible, setCpus, noSet, PRIORITIES, KINDS, CI_CORES, IDLE_CORES } from './plan.mjs';
import { shell, view } from './page.mjs';
import { cmdProblem, maxOf, maxWhy } from './kinds.mjs';
import { checkSteps } from './steps.mjs';
import { GITHUB_STATES, LOGIN_STATES } from './github.mjs';
import { CHECKS, knownNeed } from './caps.mjs';
import { ownOnly } from './ownonly.mjs';
import { CPU_TEXT, overlap, cpuList, cpuText } from './cpus.mjs';
import { JOBQ, shaOf } from './version.mjs';
import { MACHINE_NAME, MACHINE_NAME_TEXT } from './machinename.mjs';
import { MEMORY, memoryShort } from './vitals.mjs';
import { alerter } from './alert.mjs';

const ONLINE = 30_000; // a machine heard from this recently is online
export const PACE_REF_AWAY = 3 * 86_400_000; // the pace reference moves after its machine is off or silent this long (#316)
const LOST = 90_000; // a machine silent this long (since its last word or the server's start) has lost its jobs
const PLAN_KEEP = 3_000; // the plan everybody reads is at most this old
// What a run's beats say of it: no plan depends on it, so none is made again for it.
const SEEN_ONLY = new Set(['stall', 'stall_full', 'cpu_throttled', 'shared', 'shared_by', 'slot', 'slot_last', 'left', 'files']);
const ROUTINE = /^\/api\/(beat|claim)$|\/files$/; // what the workers send all the time: what changes a job there goes through setJob
const KICK_EVERY = 60_000; // the keeper tries one machine's ssh start at most this often
const CLAIM_GRACE = 30_000; // a run claimed this recently may be missing from its worker's beat
const LOG_CHUNK = 256 << 10; // the most log bytes one beat may carry
const OSES = ['any', 'linux', 'mac', 'windows'];
// Jobs on a machine. 'lost': its machine went silent and the job may not run twice (a gate, a CI
// hold, a mobile build, a pinned job), so it waits for its worker to say whether it still runs.
const ACTIVE = ['preparing', 'running', 'stopping', 'lost'];
const ENDED_BADLY = ['failed', 'cancelled', 'no-commit'];
// The kinds that may not run twice (with pinned jobs): never requeued, also by off --now. One list.
const NEVER_TWICE = { gate: 'gates', ci: 'CI holds', mobile: 'mobile builds' };
const OFF_NOW_KEEPS = `${Object.values(NEVER_TWICE).join(', ')} and pinned jobs`; // the page's and the CLI's words
// A job states its needs and limits, never a machine (#68); a setup proof is POST /api/machines/:name/probe.
const MACHINE_GONE = 'machine: a job names no machine (#68): it states what it needs (needs) and its limits (cores, minutes, max); a setup proof is POST /api/machines/<name>/probe';
const GPU_PAGES_REQUIRED = 'gpuPages: required with needs gpu or prefers gpu, your own estimate of the browser pages it draws at once (#339)';
const SIZE_REQUIRED = 'cores and minutes: both are required, your own estimate of the job\'s peak cores and its minutes';
const neverTwice = (j) => Object.hasOwn(NEVER_TWICE, j.kind) || !!j.pin;
const SESSION = /^[0-9a-f]{16}$/; // a caller's session, hashed by the CLI (#431)
// What the page may not do (it has no token): one rule for the routes and for state().
const cancelRefusal = (j) =>
  j.kind === 'ci' ? [403, 'a CI hold is cancelled by its runner']
  : j.kind === 'gate' && j.state !== 'queued' ? [409, 'a gate on a machine is stopped with a token (jobq cancel), not from the page']
  : null;
// Every CI job waits for its hold in lane ci: pausing it would hold them all.
const pausable = (lane) => lane !== 'ci';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);
// #87: any repo, by its name alone, so a repo's folders stay where they belong: an owner starts with a
// letter, digit or _; a name may start with . (.github) but is never . or ..
const REPO = /^[A-Za-z0-9_][\w.-]*\/(?!\.\.?$)[\w.-]+$/;
const REPO_RULE = 'repo: owner/name, of letters, digits and _ . -; the owner starts with a letter, digit or _, and the name is not . or ..';
// A pushed machine's repos folder, from its claim: it goes into the push URL, so no quote, space or ..
const REPOS_DIR = /^(?:[A-Za-z]:)?\/(?!(?:.*\/)?\.\.(?:\/|$))[\w.\/-]*$/;
const REPOS_RULE = 'repos: where this machine keeps its repos (<home>/repos), an absolute path of letters, digits and _ . / - with no .. (#87)';
const FIRST_USE = `sh -c 'git init -q --bare "$1" >/dev/null && exec git-receive-pack "$1"' -`;

// git with a timeout: { code, out, err }. It returns soon after git exits, even if a hung ssh.exe
// still holds its pipes (Windows kills no children), and ssh gives up on a dead link by itself.
// It never prompts (#231): a login it would ask for fails at once and says so (no terminal, no
// Credential Manager window, no askpass window: a hidden one would wait until the timeout).
const GIT_SSH = 'ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=4';
const GIT_ENV = { GIT_SSH_COMMAND: GIT_SSH, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: 'jobq-no-prompt' };
// signal: a server's close (#266) stops it with all it started: on Windows a killed git leaves its
// children (a remote helper, an upload-pack's shell) running, in its cwd, the mirror.
export function git(args, timeout = 120_000, signal = null) {
  return new Promise((resolve) => {
    const p = spawn('git', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, ...GIT_ENV } });
    const stop = () => (process.platform === 'win32' ? spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) : p.kill());
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    let timedOut = false;
    const t = setTimeout(() => ((timedOut = true), p.kill()), timeout);
    let late = null;
    const finish = (r) => {
      clearTimeout(t);
      clearTimeout(late);
      signal?.removeEventListener('abort', stop);
      p.stdout.destroy();
      p.stderr.destroy();
      resolve(r);
    };
    // 'close' waits for every holder of the pipes; after 'exit' give the output a moment, no more.
    p.on('exit', (code) => (late = setTimeout(() => finish({ code: code ?? -1, out, err, timedOut }), 1000)));
    p.on('close', (code) => finish({ code: code ?? -1, out, err, timedOut }));
    p.on('error', (e) => finish({ code: -1, out, err: String(e) }));
  });
}

// The config (local/config.json): { origin?, owners?, ci: { cmd },
//   tokens: [{ name, role: submit|worker|ci, machine? }],
//   machines: [{ name, os, budget, browserMax, gateBrowsers? (#401), gpuPages? (#339), drawsOn? (#401), never?, push?, loadMax?, speed?, ssh?, start? }] }
// Any repo runs (#87): none is listed. origin: where a repo's commits come from, <origin><owner>/<name>.git
// (https://github.com/); owners: if given, only their repos. push: the git URL base of a machine its
// commits are pushed to (ssh://<host>; the path is the worker's own, from its claim); none: the worker
// reads the server's mirror (a worker on this machine).
export function loadConfig(file) {
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (c.repos !== undefined) throw new Error('repos: jobq runs any repo (#87): no config lists them; remove it');
  c.origin ??= 'https://github.com/';
  if (c.owners !== undefined && !(Array.isArray(c.owners) && c.owners.every((o) => typeof o === 'string'))) throw new Error('owners: a list of GitHub owners');
  for (const m of c.machines) {
    if (!MACHINE_NAME.test(m.name)) throw new Error(`bad machine name ${m.name}: ${MACHINE_NAME_TEXT}`);
    if (m.repos !== undefined) throw new Error(`machine ${m.name}: repos: jobq runs any repo (#87): give the machine push: "ssh://<host>" if its commits are pushed to it, else nothing`);
    if (m.push !== undefined && typeof m.push !== 'string') throw new Error(`machine ${m.name}: push: a git URL base (ssh://<host>)`);
    // What a machine offers, its worker finds (#114); config may only take a capability away.
    if (m.needs !== undefined) throw new Error(`machine ${m.name}: needs: what a machine offers is found by its worker now (#114); config may only take one away: never: [...]`);
    // ["gpu"], or with why: { "gpu": "a first canvas takes seconds (#401)" }.
    m.neverWhy = Array.isArray(m.never) ? {} : m.never ?? {};
    m.never = Array.isArray(m.never) ? m.never : Object.keys(m.neverWhy);
    const bad = m.never.find((n) => !knownNeed(n));
    if (bad) throw new Error(`machine ${m.name}: never: ${bad} is not a need any machine offers`);
    m.browserMax ??= 1;
    if (!Number.isInteger(m.browserMax) || m.browserMax < 1) throw new Error(`${m.name}: browserMax must be 1 or more (a machine with no browser lacks the browser need)`);
    if (m.gateBrowsers !== undefined && !(Number.isInteger(m.gateBrowsers) && m.gateBrowsers >= 0)) throw new Error(`${m.name}: gateBrowsers: the most browser jobs beside a landing, 0 or more (leave it out for no limit, #401)`);
    // #339: the browser pages its GPU draws at once, measured; unset, none (its tile says so).
    if (m.gpuPages !== undefined && !(Number.isInteger(m.gpuPages) && m.gpuPages >= 1)) throw new Error(`${m.name}: gpuPages: the browser pages its GPU draws at once, 1 or more (leave it out until measured)`);
    // #401: browsers draw on another chip than the machine's usual one, for a while: a job that measures
    // the GPU (needs it) does not go there, one that only prefers it does, on this chip.
    if (m.drawsOn !== undefined) {
      const { chip, why } = m.drawsOn ?? {};
      if (![chip, why].every((x) => typeof x === 'string' && x.trim())) throw new Error(`${m.name}: drawsOn: { "chip": "<part of its name>", "why": "<why, since when>" }`);
      m.neverWhy.gpu = `draws on ${chip}, not its usual chip: ${why}`;
      if (!m.never.includes('gpu')) m.never.push('gpu');
    } else if (m.never.includes('gpu')) delete m.gpuPages; // none for a job that only prefers one either (#401)
  }
  // How long kept files stay: { "days": 14, "repos": ["owner/repo"] } (repos: these only; left out: every one).
  // Without it they stay for good.
  if (c.keptFiles !== undefined) {
    const { days, repos, ...more } = c.keptFiles ?? {};
    if (!(Number.isFinite(days) && days >= 1) || Object.keys(more).length || (repos !== undefined && !(Array.isArray(repos) && repos.length && repos.every((r) => /^[\w.-]+\/[\w.-]+$/.test(r)))))
      throw new Error('keptFiles: { "days": 14, "repos": ["owner/repo"] }: 1 day or more; repos: only theirs go (leave it out for every repo)');
  }
  c.tokens ??= [];
  // #87 PR C: lane is gone, and with it its holds' token and kinds rules.
  if (c.kinds !== undefined) throw new Error("kinds: lane is gone (#87), and these were its holds' kinds: remove it");
  for (const t of c.tokens) {
    if (t.role === 'hold') throw new Error(`token ${t.name}: role hold: lane is gone (#87): remove the token, and its value in tokens.json`);
    if (!['submit', 'worker', 'ci'].includes(t.role)) throw new Error(`token ${t.name}: bad role ${t.role}`);
    if (t.role !== 'submit' && !c.machines.some((m) => m.name === t.machine)) throw new Error(`token ${t.name}: no machine ${t.machine}`);
  }
  return c;
}

// tick(missing(), away) every `every` ms; away: how long the server itself did not run since the last one (a
// busy drive, a sleeping computer), by the clock the beats are kept in: a monotonic one may stand still in a sleep.
export function ticker(tick, { every = 5_000, now = Date.now, missing = () => [] } = {}) {
  let last = now();
  return setInterval(() => {
    const t = now();
    const away = t - last - every;
    last = t;
    tick(missing(), away);
  }, every);
}

// The jobs whose kept files go: ended over `days` ago, of one of `repos` (none named: any), not marked to
// stay (files 2, `jobq files keep`). The oldest first.
export function oldFiles(db, { days, repos }, t) {
  return db.prepare('SELECT id, repo, lane, key, ended FROM jobs WHERE files = 1 AND ended < ? ORDER BY ended').all(t - days * 86_400_000).filter((j) => !repos || repos.includes(j.repo));
}

// Each time the event loop could not run for over `over` ms, one line: how long, and the requests under
// way (#231). After the stall: nothing runs during one.
export function stallWatch({ over = 2_000, every = 500, log = console.log, inFlight = () => [] } = {}) {
  let last = performance.now();
  const t = setInterval(() => {
    const at = performance.now();
    const late = at - last - every;
    last = at;
    if (late > over) log(`event loop stalled ${(late / 1000).toFixed(1)} s; in flight: ${inFlight().join(', ') || 'none'}`);
  }, every);
  t.unref();
  return () => clearInterval(t);
}

// #240: a commit the mirror lacks is fetched in tries of FETCH.ms, FETCH.waits apart (about 6.5 min
// in all); its job ends no-commit when none brings it. docs/ and the reason give these numbers.
export const FETCH = { ms: 120_000, waits: [10_000, 30_000] };

// #353: `git archive <sha>` of this server's own checkout, what a worker updates itself from.
const APP = path.dirname(fileURLToPath(import.meta.url));
export const gitArchive = (sha, dir = APP) => new Promise((resolve, reject) => {
  const p = spawn('git', ['-C', dir, 'archive', '--format=tar', sha], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const out = [];
  let err = '';
  p.stdout.on('data', (d) => out.push(d));
  p.stderr.on('data', (d) => (err += d));
  p.on('error', reject);
  p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`git archive: ${err.trim() || code}`))));
});
// What a worker's beat says of its update (#353), as kept: anything else is dropped.
const UPDATE_PHASES = ['fetching', 'waiting', 'failed'];
const updatingOf = (u) => {
  if (!u || typeof u !== 'object' || shaOf(u.to) === 'unknown' || !UPDATE_PHASES.includes(u.phase)) return null;
  return { to: u.to, phase: u.phase, ...(Number.isInteger(u.setups) && u.setups >= 0 ? { setups: u.setups } : {}), ...(typeof u.error === 'string' ? { error: u.error.slice(0, 200) } : {}), ...(Number.isInteger(u.retryAt) ? { retryAt: u.retryAt } : {}) };
};

// jobq: the commit this server runs (#297), what each worker's is compared with. jobqTar: its archive (#353).
// #359: an idle keep-alive socket outlives the event loop's stalls (3–10 s in server.log). With Node's
// 5 s, a stall on Windows let libuv run the close before it read the request already waiting on that
// socket: the client got ECONNRESET. A client (fetch) closes a socket idle this long itself, first.
export const KEEP_ALIVE_MS = 65_000;
export const httpServer = (handler) => Object.assign(http.createServer(handler), { keepAliveTimeout: KEEP_ALIVE_MS });

// #418: an address may come minutes after the server's start (Tailscale's, after a logon). It is tried
// again until it is there, and the server serves on its others meanwhile. Any other error ends the server.
export function listenOn(server, port, host, { retryMs = 5_000, say = console.log } = {}) {
  let said = false;
  const go = () => server.listen(port, host);
  server.on('listening', () => say(`jobq listening on ${host}:${port}`));
  server.on('error', (e) => {
    if (e.code !== 'EADDRNOTAVAIL') throw e;
    if (!said) say(`${host}:${port} is not there yet: tried again every ${retryMs / 1000} s; until then no machine counts as silent`);
    said = true;
    setTimeout(go, retryMs);
  });
  go();
  return server;
}

// The addresses nobody can come by now: not listened on yet, or gone from this machine since (Tailscale's
// tray app ended: the server still listens, and hears nothing until the address is back).
export const missing = (servers, nets = os.networkInterfaces()) => {
  const here = new Set(Object.values(nets).flat().map((n) => n.address));
  return servers.filter(({ host, server }) => !server.listening || (net.isIP(host) && host !== '0.0.0.0' && host !== '::' && !here.has(host))).map(({ host, port }) => `${host}:${port}`);
};

export function createServer({ data, config, now = Date.now, keeper = false, log = console.log, fetchMs = FETCH.ms, fetchWaits = FETCH.waits, slowMs = 5_000, jobq = JOBQ, jobqTar = gitArchive }) {
  for (const d of ['logs', 'files', 'mirrors']) fs.mkdirSync(path.join(data, d), { recursive: true });
  const db = new DatabaseSync(path.join(data, 'jobq.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY, by TEXT, lane TEXT, kind TEXT, os TEXT, needs TEXT, priority TEXT, key TEXT,
      repo TEXT, sha TEXT, cmd TEXT, shape TEXT, fallback TEXT, keep TEXT, pin TEXT, exclusive INTEGER,
      cores REAL, minutes REAL, max REAL, state TEXT, stop TEXT, reason TEXT, machine TEXT,
      attempt INTEGER DEFAULT 0, losses INTEGER DEFAULT 0, port INTEGER, reserved REAL, cap REAL,
      est_ms INTEGER, est_p90 INTEGER, submitted INTEGER, started INTEGER, ended INTEGER, exit INTEGER,
      counts TEXT, vitals TEXT, peak REAL, files INTEGER DEFAULT 0, front INTEGER,
      hold INTEGER DEFAULT 0, lane_pid INTEGER, lane_start TEXT);
    CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state);
    CREATE TABLE IF NOT EXISTS runs (job INTEGER, attempt INTEGER, machine TEXT, port INTEGER,
      alive INTEGER, claimed INTEGER, ended INTEGER, request TEXT, PRIMARY KEY (job, attempt));
    CREATE INDEX IF NOT EXISTS runs_request ON runs(machine, request);
    CREATE TABLE IF NOT EXISTS history (shape TEXT, fallback TEXT, kind TEXT, machine TEXT, ms INTEGER, peak REAL, at INTEGER);
    CREATE TABLE IF NOT EXISTS machines (name TEXT PRIMARY KEY, on_ INTEGER DEFAULT 0, last_beat INTEGER,
      busy REAL, busy_at INTEGER, vitals TEXT, outside REAL DEFAULT 0, outside_waiting REAL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS lanes (name TEXT PRIMARY KEY, paused INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS steps (job INTEGER, attempt INTEGER, i INTEGER, key TEXT, start_ms INTEGER, ms INTEGER, exit INTEGER, n INTEGER,
      PRIMARY KEY (job, attempt, i));
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);`);
  // Columns added after a database was made (lane holds, #13).
  const addColumns = (table, cols) => {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [name, type] of cols) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  };
  addColumns('jobs', [['hold', 'INTEGER DEFAULT 0'], ['lane_pid', 'INTEGER'], ['lane_start', 'TEXT'], ['after', 'INTEGER'], ['same', 'INTEGER'], ['cores_source', 'TEXT'], ['time_source', 'TEXT'], ['fetching', 'INTEGER'], ['cpus', 'TEXT'], ['stall', 'REAL'], ['shared', 'INTEGER'], ['cpu_throttled', 'REAL'], ['slot', 'TEXT'], ['slot_last', 'TEXT'], ['stall_full', 'REAL'], ['prefers', 'TEXT'], ['gpu_pages', 'INTEGER'], ['gpu', 'INTEGER'], ['left', 'TEXT'], ['beat', 'TEXT'], ['shared_by', 'TEXT'], ['drains', 'TEXT'], ['fills', 'TEXT'], ['after_end', 'INTEGER'], ['session', 'TEXT'], ['avoid', 'TEXT'], ['over', 'INTEGER']]); // over: when its command ended, its kept files still on their way; avoid: the machine whose browser folder lacked its browser (#444); session: who sent it, a hash (#431); // after_end: `after` only has to end, whatever its result (#393); drains, fills: #385; fetching: since when its commit is fetched (#240)
  addColumns('machines', [['outside', 'REAL DEFAULT 0'], ['outside_waiting', 'REAL DEFAULT 0'], ['caps', 'TEXT'], ['jobq', 'TEXT'], ['jobq_since', 'INTEGER'], ['off_since', 'INTEGER'], ['setup', 'TEXT'], ['setup_at', 'INTEGER'], ['updating', 'TEXT'], ['short_since', 'INTEGER'], ['short_until', 'INTEGER']]); // short: of memory, #446; setup: #324; updating: #353
  // #316: since when a machine is off (the pace reference moves after PACE_REF_AWAY); one off before
  // this was kept, from now.
  db.prepare('UPDATE machines SET off_since = ? WHERE on_ = 0 AND off_since IS NULL').run(now());
  // A worker on another jobq than this server (#297): since its first beat so, or since this server
  // started on another commit than the one it was last seen on; one on this server's commit is not.
  db.prepare('UPDATE machines SET jobq_since = CASE WHEN jobq = ? THEN NULL ELSE COALESCE(jobq_since, ?) END WHERE jobq IS NOT NULL').run(jobq, now());
  addColumns('runs', [['reported', 'INTEGER DEFAULT 0'], ['setup', 'TEXT']]); // ended by its worker's report (done()), #96
  // Columns of retired rules: gate_ended fed the gate hold (#125, no hidden rules).
  const dropColumns = (table, cols) => {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const name of cols) if (have.has(name)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`);
  };
  dropColumns('machines', ['gate_ended']);
  // #87 PR C: a lane hold a server before it took and that still waits never runs: its lane is gone.
  // The hold, lane_pid and lane_start columns stay for the rows of holds that ran.
  db.prepare("UPDATE jobs SET state = 'cancelled', reason = 'a lane hold: lane is gone (#87): jobq submit runs work now', ended = ? WHERE hold = 1 AND state = 'queued'").run(now());
  // Every finished run, whole (#69): its job, full command, commit and exit. Older rows have none.
  addColumns('history', [['job', 'INTEGER'], ['cmd', 'TEXT'], ['sha', 'TEXT'], ['exit', 'INTEGER'], ['idle_ms', 'INTEGER'], ['steps', 'TEXT'], ['cap', 'REAL'], ['stall', 'REAL'], ['shared', 'INTEGER'], ['overbooked', 'INTEGER'], ['stall_full', 'REAL'], ['cpu_throttled', 'REAL'], ['setup', 'TEXT'], ['shared_by', 'TEXT'], ['cpu_s', 'REAL'], ['waits', 'TEXT']]);
  // #285: a run from before #282 that the overbook started is marked once, as its claim marks it since.
  db.exec("UPDATE history SET overbooked = 1 WHERE overbooked IS NULL AND job IN (SELECT id FROM jobs WHERE cores_source = 'overbook')");
  for (const m of config.machines) db.prepare('INSERT OR IGNORE INTO machines (name) VALUES (?)').run(m.name);
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  let serverStart = now(); // and, while an address of its own is missing, the last tick (#418); and when it last came back from standing still itself
  let notThere = null; // those addresses, for jobq status
  const alertFile = path.join(data, 'alert.txt');
  const alert = alerter({ now, say: log, where: () => (fs.existsSync(alertFile) ? fs.readFileSync(alertFile, 'utf8').trim() : null) });
  // Why jobq stands still, in words without an address or a name; null when it does not. A machine that is switched
  // off stands still on purpose, and one is given its time after the server's start.
  function stands(t) {
    if (notThere) return "the server's own address is gone, so no machine reaches it";
    const on = config.machines.map((m) => mrow(m.name)).filter((r) => r.on_);
    if (!on.length || on.some((r) => t - Math.max(r.last_beat ?? 0, serverStart) < LOST)) return null;
    const { waiting, running } = open();
    return waiting + running ? 'no machine answers' : null;
  }
  const open = () => {
    const n = (...states) => db.prepare(`SELECT COUNT(*) n FROM jobs WHERE state IN (${inList(states)})`).get().n;
    return { waiting: n('queued'), running: n('preparing', 'running', 'stopping') };
  };

  // Tokens: their roles are in the config, their values in <data>/tokens.json ({ "<name>": "<value>" }).
  // A token is only read from the x-jobq-token header; it is never logged, echoed or stored.
  const values = JSON.parse(fs.readFileSync(path.join(data, 'tokens.json'), 'utf8'));
  const digest = (t) => crypto.createHash('sha256').update(t).digest();
  const tokens = config.tokens.filter((t) => typeof values[t.name] === 'string' && values[t.name].length >= 16).map((t) => ({ ...t, d: digest(values[t.name]) }));
  const caller = (req) => {
    const t = req.headers['x-jobq-token'];
    if (typeof t !== 'string' || !t) return null;
    const d = digest(t);
    let who = null;
    for (const x of tokens) if (crypto.timingSafeEqual(d, x.d)) who = x;
    return who;
  };
  const role = (req, ...roles) => {
    const who = caller(req);
    if (!who) throw new HttpError(401, 'token missing or wrong');
    if (!roles.includes(who.role)) throw new HttpError(403, `a ${who.role} token cannot do this`);
    return who;
  };

  // Login challenges live only in memory. A worker must renew its capability on every beat.
  const github = new Map();
  const caps = new Map(); // machine -> { name: { ok, why, lostAt? } }, its worker's last report (#114)
  // Checks by the names jobq knows (gh-push is the login's, never a check): { name: { ok, why } }, and
  // a failing one's lostAt (#175), so a restart keeps when it went.
  function knownChecks(c) {
    const out = {};
    for (const [n, v] of Object.entries(c && typeof c === 'object' ? c : {})) if (knownNeed(n) && n !== 'gh-push' && v && typeof v === 'object') out[n] = { ok: v.ok === true, why: typeof v.why === 'string' ? v.why.slice(0, 200) : '', ...(Number.isFinite(v.lostAt) && { lostAt: v.lostAt }) };
    return out;
  }
  // What each machine last reported, kept in its row (#155): { checks: { name: { ok, why } }, push:
  // { ok, why } } (gh-push's result only, never a login's state or code). A restart does not forget
  // it: until a machine's first beat after the start, it stands in, as of that machine's last beat
  // before the start (a claim or a report since moves last_beat, not what was reported). A row that
  // does not read is left out, said once; a check no longer known is dropped.
  const storedRows = db.prepare('SELECT name, caps, last_beat FROM machines WHERE caps IS NOT NULL').all();
  const storedJson = new Map(storedRows.map((r) => [r.name, r.caps]));
  const stored = new Map();
  for (const r of storedRows) {
    try {
      const v = JSON.parse(r.caps);
      const push = v.push && typeof v.push === 'object' ? { ok: v.push.ok === true, why: typeof v.push.why === 'string' ? v.push.why : '' } : null;
      stored.set(r.name, { checks: knownChecks(v.checks), push, at: r.last_beat });
    } catch {
      log(`${r.name}: its stored capabilities do not read: left out until its next beat`);
    }
  }
  // A login the page asked for: { at, sent }. Sent with the worker's next beat, it stays requested
  // until the beat after (its login started, or it did not: offered again); older than the offline
  // window, never seen, it is dropped (#109).
  const loginRequests = new Map();
  // What a machine offers (#114): what its worker found, and gh-push while its login works (#97),
  // less what its config takes away. capWhy: each missing one, and why.
  const capsSaid = new Set(); // machines whose worker is older than #114, said once each
  // Why a GitHub login cannot push, by its state (one that can is ok, workflow, or pending keeping its push).
  const PUSH_WHY = { login: 'not logged in to GitHub', repo: 'its GitHub login lacks repo scope', missing: 'gh missing or broken', checking: 'its GitHub login is being checked', pending: 'its GitHub login is under way' };
  // A machine's checks and gh-push: its beats' since the start, else as it last reported them (#155).
  const checksOf = (name) => caps.get(name) ?? stored.get(name)?.checks ?? {};
  function pushOf(name) {
    const g = github.get(name);
    if (!g) return stored.get(name)?.push ?? null;
    return { ok: g.canPush, why: g.canPush ? '' : PUSH_WHY[g.state] };
  }
  // #401: the chip a machine's config says its browsers draw on, until its worker saw one draw there:
  // no browser job before, never another chip or software in silence.
  const settings = new Map(); // machine -> its settings file's name and fingerprint (#449), as its last beat has it
  const drawn = new Map(); // machine -> the chip its worker saw a browser draw on
  const unseen = (m) => m.drawsOn && drawn.get(m.name) !== m.drawsOn.chip;
  function capabilities(m) {
    const found = Object.entries(checksOf(m.name)).filter(([, c]) => c.ok).map(([n]) => n);
    if (pushOf(m.name)?.ok) found.push('gh-push');
    return found.filter((n) => !m.never.includes(n) && !(n === 'browser' && unseen(m)));
  }
  // Every capability a machine could offer: each a worker checks, every secrets folder any worker
  // reported, gh-push. Every tile lists them all.
  const capNames = () => [...new Set([...CHECKS, ...config.machines.flatMap((m) => Object.keys(checksOf(m.name))), 'gh-push'])];
  // Why a machine lacks each one it does not offer: the one source of a waiting job's reason and of
  // its tile's (#114, #83). Never by config; gh-push, its login's state; a check, its own reason or
  // not reported; a secrets folder another worker has, not set up here.
  function capWhy(m) {
    const c = checksOf(m.name);
    const push = pushOf(m.name);
    const have = capabilities(m);
    const why = {};
    for (const n of capNames()) {
      if (have.includes(n)) continue;
      why[n] = m.never.includes(n) ? `never, by config${m.neverWhy?.[n] ? `: ${m.neverWhy[n]}` : ''}`
        : n === 'browser' && c[n]?.ok && unseen(m) ? `no browser seen to draw on ${m.drawsOn.chip} yet (its worker looks)`
        : n === 'gh-push' ? (push ? push.why : 'not reported')
        : c[n] ? c[n].why : CHECKS.includes(n) ? 'not reported' : 'not set up on this worker';
    }
    return why;
  }
  // For the page: every capability, offered or not and why (no hidden rules).
  function capList(m) {
    const why = capWhy(m);
    const lost = checksOf(m.name);
    return capNames().map((name) => ({ name, ok: !(name in why), why: why[name] ?? '', ...(lost[name]?.lostAt && !m.never.includes(name) && { lostAt: lost[name].lostAt }) }));
  }
  // A beat's capabilities: { name: { ok, why } }, names it knows only. A worker older than #114 sends
  // none: it offers nothing until it is updated (its config's list is gone), said once, and a job
  // waiting on it says that.
  function capsOf(m, c) {
    if (c === undefined || c === null || typeof c !== 'object') {
      if (!capsSaid.has(m.name)) {
        capsSaid.add(m.name);
        log(`${m.name}: its worker is older than #114 (no capabilities in its beats): it offers none until it is updated`);
      }
      return Object.fromEntries(CHECKS.map((n) => [n, { ok: false, why: 'its worker is older than #114' }]));
    }
    return knownChecks(c);
  }
  const byName = new Map(config.machines.map((m) => [m.name, m]));
  const samples = new Map(); // "id:attempt" -> [{ at, cores }], the last 5 min of CPU use (memory only)
  // "id:attempt" -> { since, longest, whole, sampled }: when its current near-idle stretch began (null:
  // busy), its longest one so far, and whether any CPU sample came (#156). Memory only: after a restart a
  // stretch starts again, so the page's flag can come late, never early; whole is false then. A run not
  // watched whole, or with no sample at all (a plain Windows run, #159), teaches no window.
  const idle = new Map();
  const kicked = new Map(); // machine -> the keeper's last start
  // machine -> { n: pushes failed in a row, until: left out of the plan until then }
  const pushFails = new Map();
  const PUSH_FAILS = 3;
  const PUSH_OUT = 5 * 60_000;
  const leftOut = (name, t) => (pushFails.get(name)?.until ?? 0) > t;
  // machine -> why its worker cannot run jobs now, from its last beat or claim (#180): out of the plan,
  // said. A claim carries it too: the server may not have heard a beat of this worker yet.
  const cannot = new Map();
  const noteCannot = (m, b) => {
    if (typeof b.cannot === 'string' && b.cannot.trim()) cannot.set(m.name, b.cannot.trim().slice(0, 200));
    else cannot.delete(m.name);
    return cannot.has(m.name);
  };
  let estCache = null;
  // Every run's steps, a failed run's too (#139): its passing steps price them, its failures a retry's share.
  const stepRows = () => db.prepare('SELECT s.job, s.attempt, j.cmd, j.kind, r.machine, s.key, s.ms, s.exit, s.n, s.start_ms AS start, r.ended - r.claimed AS run, j.cap, r.ended AS at, r.setup FROM steps s JOIN jobs j ON j.id = s.job JOIN runs r ON r.job = s.job AND r.attempt = s.attempt ORDER BY s.job, s.attempt, s.i').all();
  const seeds = Object.fromEntries(config.machines.map((m) => [m.name, m.speed ?? 1]));
  const buildEstimator = (ref) => makeEstimator(db.prepare('SELECT shape, fallback, at, kind, machine, ms, peak, idle_ms, cmd, cmd IS NOT NULL AS recorded, job, cap, overbooked, setup FROM history WHERE exit IS NULL OR exit = 0 ORDER BY at, rowid').all(), seeds, stepRows(), ref && { machine: ref.machine, scale: ref.scale });
  // #316 item 3: the pace reference, kept here (settings: pace_ref { machine, scale, since, was, why }):
  // a stated minute is `scale` × its machine's time. It moves only when that machine is gone from the
  // config, or off or silent PACE_REF_AWAY: to the on, online machine with the most runs (else any in
  // the config), and the scale becomes that machine's pace in the old one's stated minutes, so every
  // stated minute keeps its meaning. Said in the log and on the page.
  const getRef = () => { const r = db.prepare("SELECT value FROM settings WHERE key = 'pace_ref'").get(); return r ? JSON.parse(r.value) : null; };
  const days = PACE_REF_AWAY / 86_400_000;
  const refAway = (ref, t) => {
    if (!byName.has(ref.machine)) return `${ref.machine} not in the config`;
    const r = mrow(ref.machine);
    if (!r?.on_ && t - (r?.off_since ?? t) >= PACE_REF_AWAY) return `${ref.machine} off ${days} days`;
    if (t - Math.max(r?.last_beat ?? 0, serverStart) >= PACE_REF_AWAY) return `${ref.machine} silent ${days} days`;
    return null;
  };
  const refPick = (t, not) => {
    const runs = new Map(db.prepare("SELECT machine, count(*) AS n FROM history WHERE kind != 'ci' AND (exit IS NULL OR exit = 0) GROUP BY machine").all().map((r) => [r.machine, r.n]));
    const live = config.machines.filter((m) => m.name !== not && mrow(m.name)?.on_ && t - (mrow(m.name).last_beat ?? 0) < ONLINE);
    const pool = live.length ? live : config.machines.filter((m) => m.name !== not);
    return [...pool].sort((x, y) => (runs.get(y.name) ?? 0) - (runs.get(x.name) ?? 0))[0]?.name ?? null;
  };
  let refAt = -Infinity;
  const paceRef = (t) => {
    const ref = getRef();
    if (ref && t - refAt < 60_000) return ref;
    refAt = t;
    const why = ref ? refAway(ref, t) : 'the machine with the most runs';
    if (!why) return ref;
    const to = refPick(t, ref?.machine);
    if (!to) return ref;
    const scale = (ref && buildEstimator(ref).paces().machines[to]?.pace) || seeds[to] || 1;
    const next = { machine: to, scale, since: t, was: ref?.machine ?? null, why };
    db.prepare("INSERT INTO settings (key, value) VALUES ('pace_ref', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(next));
    estCache = null;
    log(`pace reference: ${ref ? `${ref.machine} → ` : ''}${to} (${why}): --minutes = ${scale} × ${to}'s time`);
    return next;
  };
  const estimator = () => {
    const ref = paceRef(now());
    return (estCache ??= buildEstimator(ref));
  };

  // An active job's expected time (#308), priced now as a queued job is: the estimator's keys, today's
  // history. Its est_ms, est_p90 and time_source stay the record of what its claim used (to judge estimates).
  // #341: a job that prints `jobq-left: <n> <text>` is priced from its passes left: n × a pass's time, as
  // measured between its lines, else its own estimate for one pass.
  const expected = (j) => {
    const d = estimator().duration(j, j.machine, j.cap);
    const l = j.left && JSON.parse(j.left);
    if (!l || j.started == null) return { est_ms: d.ms, est_p90: d.p90, time_source: d.source };
    const done = l.n0 - l.n;
    const pass = done > 0 ? (l.at - l.at0) / done : null;
    const at = (per) => l.at - j.started + l.n * per;
    return { est_ms: at(pass ?? d.ms), est_p90: at(pass ?? d.p90), time_source: pass ? `${l.n} left × ${Math.round(pass / 60_000)} min a pass, as its passes ran` : `${l.n} left × ${d.source}`, left: { n: l.n, text: l.text } };
  };
  const J = (r) => r && { ...r, needs: JSON.parse(r.needs), prefers: JSON.parse(r.prefers ?? '[]'), gpuPages: r.gpu_pages ?? 0, keep: JSON.parse(r.keep), exclusive: !!r.exclusive, files: !!r.files, hold: !!r.hold, counts: r.counts && JSON.parse(r.counts), vitals: r.vitals && JSON.parse(r.vitals), beat: r.beat && JSON.parse(r.beat), drains: r.drains && JSON.parse(r.drains), fills: r.fills && JSON.parse(r.fills), shared_by: r.shared_by && JSON.parse(r.shared_by), session: undefined };
  const getJob = (id) => J(db.prepare('SELECT * FROM jobs WHERE id = ?').get(id));
  const getRun = (id, attempt) => db.prepare('SELECT * FROM runs WHERE job = ? AND attempt = ?').get(id, attempt);
  const mrow = (name) => db.prepare('SELECT * FROM machines WHERE name = ?').get(name);
  let planned = null; // thePlan's, until the queue changes
  // Every write to the jobs that does not go through setJob: it drops the plan too, whoever writes.
  const writeJobs = (sql, ...args) => {
    const r = db.prepare(sql).run(...args);
    if (r.changes) planned = null;
    return r;
  };
  const setJob = (id, f) => {
    const k = Object.keys(f);
    db.prepare(`UPDATE jobs SET ${k.map((x) => `${x} = ?`).join(', ')} WHERE id = ?`).run(...k.map((x) => f[x] ?? null), id);
    if (!k.every((x) => SEEN_ONLY.has(x))) planned = null;
  };
  // A dead run's idle stretch goes with it (#156); one that beats again is tracked anew, not whole.
  const killRun = (id, attempt) => (idle.delete(`${id}:${attempt}`), db.prepare('UPDATE runs SET alive = 0, ended = ? WHERE job = ? AND attempt = ? AND alive = 1').run(now(), id, attempt));
  const partOf = (id, attempt) => path.join(data, 'files', `${id}-${attempt}.part`); // kept files still on their way
  const logFile = (id, attempt) => path.join(data, 'logs', `${id}-${attempt}.log`);
  const logSize = (id, attempt) => {
    try {
      return fs.statSync(logFile(id, attempt)).size;
    } catch {
      return 0;
    }
  };
  const inList = (xs) => xs.map((x) => `'${x}'`).join(',');
  // A lane's name: one rule for submit and the lane controls.
  const LANE = '[A-Za-z0-9._-]{1,40}';

  // The machines the planner may use: heard from lately; with what is on them. An off machine
  // still runs CI holds (its runner's CI job waits on one), and nothing else (plan's eligible).
  function planMachines(t) {
    const out = [];
    for (const m of config.machines) {
      const r = mrow(m.name);
      if (!(t - (r.last_beat ?? 0) < ONLINE) || leftOut(m.name, t) || cannot.has(m.name)) continue;
      const on = activeOn(m.name);
      // The last busy reading, plus what was claimed since it (two claims between beats must not
      // both pass the load test on one stale figure).
      const since = on.filter((j) => j.started >= (r.busy_at ?? 0)).reduce((a, j) => a + j.reserved, 0);
      // #268: a machine whose runs have CPU sets says how many CPUs they come from (its worker's beat).
      const v = (r.vitals && JSON.parse(r.vitals)) ?? {};
      const sets = { cpus: v.setCpus ?? null };
      out.push({
        name: m.name, off: !r.on_, os: m.os, budget: m.budget, browserMax: m.browserMax, gateBrowsers: m.gateBrowsers ?? null, gpuPages: m.gpuPages ?? 0, needs: capabilities(m), why: capWhy(m), short: r.short_until,
        loadMax: m.loadMax ?? null, busy: (r.busy ?? 0) + since,
        overbook: m.overbook ?? null, threads: v.threads ?? null, ...sets,
        running: on.map((j) => ({
          id: j.id, kind: j.kind, lane: j.lane, priority: j.priority, browser: browserOf(j), gpu: gpuOf(j), exclusive: j.exclusive && !j.over, fills: j.fills,
          end: runningEnd(j.started, expected(j).est_p90, t), cores: heldNow(j, t),
          // Its set's CPUs, or what one of its cap takes (a run not given one yet, one from before #253); a
          // lane or CI hold has none.
          cpus: noSet(j) || j.over ? 0 : j.cpus ? cpuList(j.cpus).length : setCpus(sets, j.cap ?? j.reserved),
        })),
      });
    }
    return out;
  }
  const activeOn = (name) => db.prepare(`SELECT * FROM jobs WHERE machine = ? AND state IN (${inList(ACTIVE)})`).all(name).map(J);
  // The cores a running job holds in the plan now (lane's 5-minute rule).
  // A run whose command has ended (over) holds nothing: only its kept files are still on their way.
  const heldNow = (j, t) => (j.over ? 0 : held(j, j.reserved, samples.get(`${j.id}:${j.attempt}`) ?? [], t));
  const browserOf = (j) => !j.over && j.needs.includes('browser');
  const gpuOf = (j) => (j.over ? 0 : j.gpu ?? 0);
  // A running job near idle for its window (#156): since when, for the page and jobq status to say. Shown only, never acted on.
  // Never a CI hold: its process only sleeps while the runner's own job (outside its tree) does the work.
  const noCpu = (j, t) => {
    const s = j.state === 'running' && !j.over && j.kind !== 'ci' && idle.get(`${j.id}:${j.attempt}`);
    return s?.since != null && t - s.since >= estimator().idleWindow(j) ? { noCpuSince: s.since } : {};
  };
  // A paused lane's waiting jobs stay queued: the planner and the claims never see them.
  const pausedLanes = () => new Set(db.prepare('SELECT name FROM lanes WHERE paused = 1').all().map((r) => r.name));
  const waitingAll = () => db.prepare("SELECT * FROM jobs WHERE state = 'queued' ORDER BY submitted, id").all().map(J);
  // Why a waiting job is held out of the plan, or null: its lane paused, or its commit not in the mirror
  // yet (#240). The planner, the claims and the page all read it here.
  const heldWhy = (j, paused, t = now()) =>
    paused.has(j.lane) ? 'lane paused' : j.fetching != null ? `waits for its commit from GitHub (for ${Math.max(0, Math.round((t - j.fetching) / 1000))} s)` : null;
  // The jobs the planner may start.
  const queued = (paused = pausedLanes()) => waitingAll().filter((j) => !heldWhy(j, paused)).map(firstsOf);
  // A follower (#47): whether its --after job is done (its --after-end job: ended, #393), and where its --same-machine job runs or ran.
  const firstsOf = (j) => {
    if (j.after == null && j.same == null) return j;
    const a = j.after != null ? db.prepare('SELECT state FROM jobs WHERE id = ?').get(j.after) : null;
    const s = j.same != null ? db.prepare('SELECT state, machine FROM jobs WHERE id = ?').get(j.same) : null;
    return { ...j, afterDone: a?.state === 'done' || (!!j.after_end && ENDED_BADLY.includes(a?.state)), sameOn: s && s.state !== 'queued' ? s.machine : null };
  };
  // The one machine a waiting job can run on, or null (#49, the page's tiles): its own pin, or up its
  // same-machine chain the pin of a job there or the machine of the first that started. Not the
  // planner's sameOn, whose null means "its first has not started".
  const boundTo = (j) => {
    for (let x = j; x; x = x.same != null ? getJob(x.same) : null) {
      if (x.pin) return x.pin;
      if (x.state !== 'queued') return x.machine ?? null; // j itself waits: only a first can have started
      // The walk ends: `same` always names an older job, so the chain cannot loop.
    }
    return null;
  };
  // Why a machine is out of the plan, and for an offline one since when (#47, #61).
  const awayWords = (m, t) => {
    const r = mrow(m);
    const gone = t - Math.max(r?.last_beat ?? 0, serverStart);
    return !byName.has(m) ? 'not in the config'
      : cannot.has(m) && gone < ONLINE ? `cannot run jobs: ${cannot.get(m)}`
      : leftOut(m, t) ? `pushes to it fail: tried again in ${Math.max(1, Math.ceil((pushFails.get(m).until - t) / 60_000))} min`
      : !r?.on_ ? 'off'
      : `offline ${gone >= 90 * 60_000 ? `${Math.round(gone / 3_600_000)} h` : `${Math.max(1, Math.round(gone / 60_000))} min`}`;
  };
  // A follower waiting for its machine says why that machine is out of the plan.
  const away = (p, t) => {
    if (!p?.waitsFor) return p;
    const { waitsFor: m, ...rest } = p;
    const why = awayWords(m, t);
    return { ...rest, reason: `${p.reason} (${why})`, why: p.why.map((x) => (x.kind === 'away' ? { ...x, state: why } : x)) };
  };
  // The plan with each waiting job's place: where, when and why not now (the page, a job's place).
  // The machines out of the plan (offline, pushes failing, off) go in with why (#123): the planner
  // names each that could run a job, by its own rule; no rule is hidden.
  const places = (t, paused) => {
    const ms = planMachines(t);
    const on = new Set(ms.filter((m) => !m.off).map((m) => m.name));
    const out = config.machines.filter((m) => !on.has(m.name)).map((m) => ({ name: m.name, os: m.os, needs: capabilities(m), why: capWhy(m), state: awayWords(m.name, t) }));
    const r = plan(queued(paused), ms, estimator(), t, lastStart(), out);
    return { ...r, where: new Map([...r.placed, ...r.unplaced.map((p) => away(p, t))].map((p) => [p.id, p])) };
  };
  // One plan for everybody who asks (the page, jobq status, each waiting jobq every 2 s): made again
  // when the queue changed (setJob, writeJobs, a request that changes something) or a machine did
  // (offers), and at the latest PLAN_KEEP after the last. A plan of 47 waiting jobs takes a tenth of a second; one for each asker filled the
  // server's only thread, and the kept files' uploads ran out of time behind it.
  // The claims plan for themselves: they act on it, so theirs is of this moment.
  const thePlan = (t, paused = pausedLanes()) => {
    if (!planned || Math.abs(t - planned.at) >= PLAN_KEEP) planned = { at: t, ...places(t, paused) };
    return planned;
  };
  // The first of a same-machine chain: its pair folder's name (every job is the first of its own).
  const rootOf = (j) => {
    let id = j.id;
    for (let s = j.same; s != null; s = db.prepare('SELECT same FROM jobs WHERE id = ?').get(s)?.same) id = s;
    return id;
  };
  // p and every job it follows (after or same), up to the chain's roots, each once.
  const upChain = (p) => {
    const out = [];
    const seen = new Set();
    for (const todo = [p]; todo.length; ) {
      const x = todo.pop();
      if (!x || seen.has(x.id)) continue;
      seen.add(x.id);
      out.push(x);
      for (const id of [x.after, x.same]) if (id != null) todo.push(getJob(id));
    }
    return out;
  };
  // Why a first that ended stops its followers.
  const endedWhy = (p) =>
    p.state === 'no-commit' ? `#${p.id}'s commit never came from GitHub (${p.reason})`
      : p.state === 'failed' ? `#${p.id} failed (${p.exit != null && p.exit >= 0 ? `exit ${p.exit}` : p.reason ?? 'no exit'})`
      : /^superseded by #\d+$/.test(p.reason ?? '') ? `#${p.id} was ${p.reason}` : `#${p.id} was cancelled`;
  // Followers whose first ended other than done are cancelled, down a chain (#47); not one that only
  // waits for its end (--after-end, #393): of a first that never ran, it takes over that one's wait.
  const cascade = () => {
    while (writeJobs(`UPDATE jobs SET after = p.after FROM jobs p WHERE p.id = jobs.after AND jobs.after_end = 1 AND jobs.state = 'queued' AND p.state IN (${inList(ENDED_BADLY)}) AND p.started IS NULL AND p.after IS NOT NULL`).changes);
    for (;;) {
      const rows = db.prepare(`SELECT f.id fid, p.* FROM jobs f JOIN jobs p ON p.id = f.same OR (p.id = f.after AND f.after_end IS NULL) WHERE f.state = 'queued' AND p.state IN (${inList(ENDED_BADLY)})`).all();
      if (!rows.length) return;
      for (const r of rows) setJob(r.fid, { state: 'cancelled', reason: endedWhy(r), ended: now() });
    }
  };
  // When each lane last started a job at each priority (lanes take turns, plan.mjs order()).
  const lastStart = () => Object.fromEntries(db.prepare('SELECT priority, lane, MAX(started) t FROM jobs WHERE started IS NOT NULL GROUP BY priority, lane').all().map((r) => [`${r.priority}\0${r.lane}`, r.t]));
  const placeOf = (id, t = now()) => {
    const held = getJob(id) && heldWhy(getJob(id), pausedLanes(), t);
    if (held) return { id, reason: held };
    return thePlan(t).where.get(id) ?? null;
  };

  // ---- endings
  // A stopping job whose run ended without a result of its own: what it was stopped for.
  const settleStop = (j) => {
    const t = now();
    if (j.stop === 'requeue') setJob(j.id, { state: 'queued', machine: null, port: null, started: null, stop: null });
    else if (j.stop === 'max') setJob(j.id, { state: 'failed', ended: t, reason: maxWhy(j.max) });
    else setJob(j.id, { state: 'cancelled', ended: t, reason: j.reason ?? 'cancelled' });
  };
  // Its run is known to be dead, with no result (a worker restarted, or its beat no longer has it).
  function gone(j, why) {
    if (j.stop) return settleStop(j);
    if (neverTwice(j)) return setJob(j.id, { state: j.kind === 'ci' ? 'cancelled' : 'failed', ended: now(), reason: why });
    requeueLost(j, why);
  }
  // Its machine went silent: the run may still be alive.
  function silent(j) {
    idle.delete(`${j.id}:${j.attempt}`); // no reading while silent (#156): if it returns, its stretch starts again, not whole
    if (j.stop) return settleStop(j);
    if (neverTwice(j)) return j.state === 'lost' ? null : setJob(j.id, { state: 'lost', reason: 'lost, waiting for its worker' });
    requeueLost(j, 'machine lost');
  }
  function requeueLost(j, why) {
    const losses = j.losses + 1;
    if (losses >= 2) setJob(j.id, { state: 'failed', losses, ended: now(), reason: `${why} twice` });
    else setJob(j.id, { state: 'queued', losses, machine: null, port: null, started: null, reason: why });
  }

  // #444: a job that ended red because the machine's browser folder lacks its browser tested nothing: it
  // goes once to another machine that is on and can run it (setJob's avoid). Null, or why it ends red.
  const againWhy = (j) => (j.avoid ? `again: the ${j.avoid} had no browser for it` : null);
  function elsewhere(j, m, browser) {
    const why = `the ${m.name} had no ${browser}`;
    if (j.avoid) return `${why}, and before it the ${j.avoid} had no browser for it`;
    // A pair stays on one machine (#47), and what may not run twice does not.
    if (neverTwice(j) || j.same != null || db.prepare('SELECT 1 FROM jobs WHERE same = ?').get(j.id)) return why;
    if (!planMachines(now()).some((x) => x.name !== m.name && eligible(j, x))) return `${why}; no other machine that is on can run it`;
    setJob(j.id, { state: 'queued', avoid: m.name, machine: null, port: null, started: null, reason: `${why}: it goes to another machine` });
    return null;
  }

  // A push that was under way when the server stopped died with it, and its worker never got the
  // claim's reply: back to the queue (or to what a stop asked for), even a never-twice job.
  tx(() => {
    for (const j of db.prepare("SELECT * FROM jobs WHERE state = 'preparing'").all().map(J)) {
      killRun(j.id, j.attempt);
      if (j.stop) settleStop(j);
      else setJob(j.id, { state: 'queued', machine: null, port: null, started: null, reason: null });
    }
  });

  // ---- the code mirror: one bare clone per repo on this PC
  // #266: its git, in a request or in the background, is the server's own: its close stops it and
  // waits for it, so nothing of a closed server holds the mirror (Windows refuses a folder a live
  // process has a file of open). What a stopped fetch came to is not written: the next start fetches again.
  const closing = new AbortController();
  const mgit = (args, ms) => git(args, ms, closing.signal);
  const mirrorLocks = new Map();
  const serial = (repo, fn) => {
    const p = (mirrorLocks.get(repo) ?? Promise.resolve()).then(fn, fn);
    mirrorLocks.set(repo, p.catch(() => {}));
    return p;
  };
  const mirrorOf = (repo) => path.join(data, 'mirrors', repo.replace('/', '__') + '.git');
  const urlOf = (repo) => `${config.origin}${repo}.git`;
  // A mirror step that took long is said, with its time and how git ended (#231); a trip to origin
  // always (min 0), so its times can be read from the log (#257).
  const timed = async (repo, what, p, min = slowMs) => {
    const t0 = performance.now();
    const r = await p;
    const s = (performance.now() - t0) / 1000;
    if (s * 1000 >= min) log(`mirror ${repo}: ${what} took ${s.toFixed(1)} s (${r.timedOut ? 'timed out' : `exit ${r.code}`}${r.code ? `: ${(r.err.trim().split('\n').pop() ?? '').slice(0, 200)}` : ''})`);
    return r;
  };
  // #257: a trip to origin asks gh's credential helper alone, the machine's own login (gh auth login):
  // the empty value clears every helper git found before it (the system's Git Credential Manager took
  // 6.8 s of a 14.2 s fetch), for these calls only. With no login gh answers nothing, and git, which
  // may not prompt, fails at once (NO_LOGIN).
  const ORIGIN = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'];
  const fromOrigin = (repo, what, args, ms) => timed(repo, what, mgit([...ORIGIN, ...args], ms), 0);
  const NO_LOGIN = /could not read Username|terminal prompts disabled/;
  const noLogin = (r) => (NO_LOGIN.test(r.err) ? `gh is not logged in on ${os.hostname()} (or is not installed): gh auth login` : null);
  // Its heads keep what it fetched reachable there (a gc keeps them): fetched after a new commit, in
  // the background, one at a time per repo; a submit never waits for them.
  // Its limit: a commit pushed while one runs waits for the next new commit's refresh to be a head here.
  const refreshing = new Map(); // repo -> its refresh under way
  const refreshHeads = (repo, m) => {
    if (refreshing.has(repo)) return;
    refreshing.set(repo, fromOrigin(repo, 'fetch of its heads', ['-C', m, 'fetch', '--quiet', 'origin', '+refs/heads/*:refs/heads/*'], 300_000).finally(() => refreshing.delete(repo)));
  };
  // Whether the mirror has the commit; a repo's first submit clones it, one at a time (#231).
  const has = async (m, sha) => (await mgit(['-C', m, 'cat-file', '-e', `${sha}^{commit}`])).code === 0;
  const known = async (repo, sha) => {
    const m = mirrorOf(repo);
    if (fs.existsSync(m) && (await has(m, sha))) return true;
    await serial(repo, async () => {
      if (fs.existsSync(m)) return;
      const r = await fromOrigin(repo, 'clone', ['clone', '--bare', '--quiet', urlOf(repo), m], 600_000);
      if (r.code !== 0) throw new HttpError(502, `could not clone ${repo}: ${noLogin(r) ?? r.err.trim().slice(0, 300)}`);
    });
    return has(m, sha);
  };
  // #240: a commit the mirror lacks is fetched after the submit's answer, by itself and once however
  // many jobs wait for it: null when it came, else why it did not. git names a commit origin lacks
  // ("not our ref"); any other failure says git's own last line; a fetch past its limit tries again.
  const NOT_ON_ORIGIN = /not our ref|couldn't find remote ref/;
  // git's own reason: its first fatal or error line (its last is often advice, "and the repository exists.").
  const gitWhy = (r) => { const ls = r.err.split('\n').map((l) => l.trim()).filter(Boolean); return (ls.find((l) => /^(fatal|error):/.test(l)) ?? ls.pop() ?? '').slice(0, 300); };
  const fetchCommit = async (repo, sha) => {
    const m = mirrorOf(repo);
    const s = sha.slice(0, 9);
    for (let i = 0; ; i++) {
      const f = await fromOrigin(repo, `fetch of ${s}`, ['-C', m, 'fetch', '--quiet', '--no-write-fetch-head', 'origin', sha], fetchMs);
      if (f.code === 0 && (await has(m, sha))) return (refreshHeads(repo, m), null);
      if (f.code !== 0 && NOT_ON_ORIGIN.test(f.err)) return `${s} is not on origin: push first (a WIP commit is fine)`;
      if (!f.timedOut) return noLogin(f) ?? `the mirror could not fetch ${s} from origin: ${gitWhy(f) || `exit ${f.code}, no commit`}`;
      if (i === fetchWaits.length) return `the mirror could not fetch ${s} from origin in ${fetchWaits.length + 1} tries of ${fetchMs / 1000} s: submit again`;
      await sleep(fetchWaits[i], null, { signal: closing.signal }).catch(() => {});
      if (closing.signal.aborted) return 'the server closed';
    }
  };
  // What a fetch came to, for every job still waiting on that commit: placed as usual, or no-commit
  // (exit 75: not run, submit again). A key-cancelled job's fetch still fills the mirror.
  // Its limit (#255): a submit whose known() ran just before a fetch of the same commit ended starts a
  // second fetch, because the map has dropped the first by then. That fetch is cheap: the commit is in
  // the mirror by then, so git has nothing to bring. A has() check here would close it.
  const fetches = new Map();
  const fetchFor = (repo, sha) => {
    const k = `${repo}\0${sha}`;
    if (fetches.has(k)) return;
    fetches.set(k, fetchCommit(repo, sha)
      .catch((e) => `the mirror could not fetch ${sha.slice(0, 9)} from origin: ${e.message}`)
      .then((why) => {
        fetches.delete(k);
        if (closing.signal.aborted || !db.isOpen) return; // a server closed meanwhile (a restart): the next one fetches it again
        tx(() => {
          for (const { id } of db.prepare("SELECT id FROM jobs WHERE state = 'queued' AND repo = ? AND sha = ? AND fetching IS NOT NULL").all(repo, sha))
            setJob(id, why ? { state: 'no-commit', exit: 75, ended: now(), reason: why, fetching: null } : { fetching: null });
          if (why) cascade();
        });
      }));
  };

  // A run's CPU wait (#260) from its worker: stall, the share of its time a task of it waited for a CPU;
  // throttled, the share of its quota periods it was throttled in; shared, what its CPUs met (#317): 1
  // another run's set ('set', or true from a worker before #317), 2 a run with no set ('unset'), 0
  // none. Null where its machine measures none (no PSI: plain, docker, a Mac, Windows).
  const share = (v) => typeof v === 'number' && v >= 0 && v <= 1;
  // #299 (18 Dec): the runs with no CPU set beside it and for how long (its worker's met: ms by job id),
  // with their kinds, the longest first: [{ id, kind, ms }], at most 5.
  const kindOfJob = db.prepare('SELECT kind FROM jobs WHERE id = ?');
  const metOf = (m) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
    const xs = Object.entries(m).filter(([id, ms]) => /^\d{1,9}$/.test(id) && Number.isFinite(ms) && ms > 0).map(([id, ms]) => ({ id: +id, kind: kindOfJob.get(+id)?.kind ?? null, ms: Math.round(ms) }));
    return xs.length ? JSON.stringify(xs.sort((a, b) => b.ms - a.ms).slice(0, 5)) : null;
  };
  const waitOf = (x) => (share(x?.stall) ? { stall: +x.stall.toFixed(3), stall_full: share(x.full) ? +x.full.toFixed(3) : null, cpu_throttled: share(x.throttled) ? +x.throttled.toFixed(3) : null, shared: x.shared === 'unset' ? 2 : x.shared === true || x.shared === 'set' ? 1 : 0, shared_by: metOf(x.met) } : null);
  // A run's slot (#48) from its worker's beats (one right after its checkout): its name, and the commit
  // it last ran (null: a new slot).
  const slotOf = (x) => (typeof x?.slot === 'string' && /^s\d{1,4}$/.test(x.slot) && (x.slotLast === null || (typeof x.slotLast === 'string' && /^[0-9a-f]{40}$/.test(x.slotLast))) ? { slot: x.slot, slot_last: x.slotLast } : null);

  // #268: the runs on its machine whose sets share a CPU with this one's: [{ id, cpus }]. The plan never
  // starts one that would; one that does was placed before its machine said how its sets are cut, or
  // came back from before (a re-attached run).
  const sharesWith = (r, all) => {
    if (!r.cpus) return [];
    const mine = cpuList(r.cpus);
    return all.filter((x) => x.id !== r.id && x.machine === r.machine && x.cpus).map((x) => ({ id: x.id, cpus: cpuText(cpuList(x.cpus).filter((c) => mine.includes(c))) })).filter((x) => x.cpus);
  };

  // ---- submit
  const cmdOk = (cmd) => {
    const why = cmdProblem(cmd);
    if (why) throw bad(why);
    return cmd;
  };
  // pin: the machine a setup proof names (#68); no other submit names one.
  function validate(b, pin = null) {
    if (typeof b !== 'object' || !b || Array.isArray(b)) throw bad('a JSON object, please');
    const s = (v, re, name) => {
      if (typeof v !== 'string' || !re.test(v)) throw bad(`${name}: ${v === undefined ? 'missing' : 'not valid'}`);
      return v;
    };
    const opt = (v, re, name, dflt) => (v === undefined || v === null ? dflt : s(v, re, name));
    const num = (v, lo, hi, name) => {
      if (v === undefined || v === null) return 0;
      if (typeof v !== 'number' || !(v >= lo && v <= hi)) throw bad(`${name}: a number from ${lo} to ${hi}`);
      return v;
    };
    const list = (v, re, max, name) => {
      if (v === undefined || v === null) return [];
      if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string' && re.test(x))) throw bad(`${name}: not valid`);
      return v;
    };
    const j = {
      lane: s(b.lane, new RegExp(`^${LANE}$`), 'lane'),
      kind: s(b.kind, new RegExp(`^(${KINDS.filter((k) => k !== 'ci').join('|')})$`), 'kind (a CI hold comes from its runner\'s hook)'),
      os: opt(b.os, new RegExp(`^(${OSES.join('|')})$`), 'os', 'any'),
      priority: opt(b.priority, new RegExp(`^(${PRIORITIES.join('|')})$`), 'priority', 'normal'),
      needs: list(b.needs, /^[a-z0-9][a-z0-9:._-]{0,40}$/, 10, 'needs'),
      key: opt(b.key, /^(?!ci-)[\w.:/-]{1,100}$/, 'key (ci-… keys are the CI holds\')', null),
      repo: b.repo === undefined || REPO.test(b.repo) ? s(b.repo, REPO, 'repo') : (() => { throw bad(REPO_RULE); })(),
      sha: s(b.sha, /^[0-9a-f]{40}$/, 'sha (all 40 characters)'),
      cmd: cmdOk(b.cmd),
      keep: list(b.keep, /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[^\0\\]{1,200}$/, 20, 'keep'),
      pin,
      exclusive: b.exclusive === true,
      cores: num(b.cores, 0, 64, 'cores'),
      minutes: num(b.minutes, 0, 1440, 'minutes'),
      max: num(b.max, 0, 1440, 'max'),
      prefers: list(b.prefers, /^gpu$/, 1, 'prefers (gpu: a GPU when one is free, never waiting for one)'),
      gpuPages: num(b.gpuPages, 0, 64, 'gpuPages'),
      session: opt(b.session, SESSION, 'session', null),
    };
    // The submitter sizes every job (#66): history replaces its minutes once the job's shape has some, and may lower its cores (#396).
    if (b.machine !== undefined) throw bad(MACHINE_GONE);
    const unknown = j.needs.find((n) => !knownNeed(n));
    if (unknown) throw bad(`needs: ${unknown} is not a need any machine offers (${[...CHECKS, 'gh-push', 'secrets:<name>'].join(', ')})`);
    // #412: WebKit is a browser, so its job takes a browser place too.
    if (j.needs.includes('webkit') && !j.needs.includes('browser')) j.needs.push('browser');
    if (!(j.cores > 0 && j.minutes > 0)) throw bad(SIZE_REQUIRED);
    // #339: a job that wants the GPU says how many browser pages it draws at once, its own estimate.
    const gpu = j.needs.includes('gpu') || j.prefers.includes('gpu');
    if (gpu && !(Number.isInteger(j.gpuPages) && j.gpuPages >= 1)) throw bad(GPU_PAGES_REQUIRED);
    if (!gpu && j.gpuPages) throw bad('gpuPages: only with needs gpu or prefers gpu');
    if (pin && (b.same != null || j.exclusive)) throw bad('machine probe: its machine is named: not with --same-machine or --exclusive');
    if (b.exclusive !== undefined && typeof b.exclusive !== 'boolean') throw bad('exclusive: true or false');
    const owner = j.repo.split('/')[0];
    if (config.owners && !config.owners.includes(owner)) throw bad(`repo: ${owner} is not one of this queue's owners (${config.owners.join(', ')})`);
    if (j.exclusive && !(j.max > 0)) throw bad('exclusive: give it --max (minutes), so nothing waits on it forever');
    // Pairs (#47): an earlier job, not a CI hold (its caller fixes its machine), not one that failed.
    // --after-end (#393) is an after whose first may end anyhow, so also one that already ended.
    if (b.after != null && b.afterEnd != null) throw bad('after-end: not with --after: one job to follow');
    if (b.afterEnd != null && b.afterEnd === b.same) throw bad('after-end: not the --same-machine job: this one would be cancelled when that one fails; use --after');
    for (const [k, name] of [['after', 'after'], ['afterEnd', 'after-end'], ['same', 'same-machine']]) {
      const v = b[k];
      if (v === undefined || v === null) continue;
      if (!Number.isInteger(v) || v < 1) throw bad(`${name}: a job id`);
      let p = getJob(v);
      if (!p) throw bad(`${name}: no job #${v}`);
      if (k === 'afterEnd') for (let by; (by = p.reason?.match(/^superseded by #(\d+)$/)?.[1]); ) p = getJob(+by); // its replacement's end (#393)
      if (p.kind === 'ci') throw bad(`${name}: #${v} is a CI hold: its machine is its caller's`);
      if (k !== 'afterEnd' && ENDED_BADLY.includes(p.state)) throw bad(`${name}: ${endedWhy(p)}`);
      // Its key would replace a job it waits on, directly or up its chain: the pair would cancel itself.
      const same = j.key && upChain(p).find((x) => x.key === j.key && x.state !== 'done' && !ENDED_BADLY.includes(x.state));
      if (same) throw bad(`key: #${same.id} has it too: this job would replace the one it follows; give it a key of its own`);
      j[k] = p.id;
    }
    if (j.same) {
      const p = getJob(j.same);
      const m = p.state !== 'queued' && p.machine ? byName.get(p.machine) : null;
      const lack = m && lacks(j, { ...m, needs: capabilities(m), why: capWhy(m) });
      if (lack) throw bad(`same-machine: #${p.id} ${ACTIVE.includes(p.state) ? 'runs' : 'ran'} on the ${m.name}, which ${lack}`);
    }
    return j;
  }

  // One transaction: the new job and what its key supersedes.
  function insert(j, by) {
    const t = now();
    return tx(() => {
      const ahead = db.prepare("SELECT COUNT(*) n FROM jobs WHERE state = 'queued' AND lane = ? AND priority = ?").get(j.lane, j.priority).n;
      // Its keys by the rule of its submit: a record for reading the database. Nothing prices by them:
      // the estimator keys a job, and a history row, from its command (#308).
      const sh = shapes(j.cmd);
      const id = Number(
        writeJobs('INSERT INTO jobs (by, lane, kind, os, needs, priority, key, repo, sha, cmd, shape, fallback, keep, pin, exclusive, cores, minutes, max, state, submitted, after, same, fetching, prefers, gpu_pages, after_end, session) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', by, j.lane, j.kind, j.os, JSON.stringify(j.needs), j.priority, j.key, j.repo, j.sha, j.cmd, sh.shape, sh.fallback, JSON.stringify(j.keep), j.pin, j.exclusive ? 1 : 0, j.cores, j.minutes, j.max, 'queued', t, j.after ?? j.afterEnd ?? null, j.same ?? null, j.fetching ?? null, JSON.stringify(j.prefers ?? []), j.gpuPages || null, j.afterEnd ? 1 : null, j.session ?? null).lastInsertRowid,
      );
      const superseded = [];
      if (j.key) {
        for (const o of db.prepare(`SELECT id, state FROM jobs WHERE key = ? AND id != ? AND state IN ('queued', ${inList(ACTIVE)})`).all(j.key, id)) {
          superseded.push(o.id);
          // Who waits for its end waits for its replacement's (#393): two landings never run at once. No loop:
          // a job that follows one of these, up any chain, was refused with this key (validate).
          writeJobs("UPDATE jobs SET after = ? WHERE after = ? AND after_end = 1 AND state = 'queued'", id, o.id);
          if (o.state === 'queued') setJob(o.id, { state: 'cancelled', reason: `superseded by #${id}`, ended: t });
          else if (o.state !== 'stopping') setJob(o.id, { state: 'stopping', stop: 'cancel', reason: `superseded by #${id}` });
        }
      }
      return { id, ahead, superseded };
    });
  }

  // Queued at once (#240): a commit the mirror lacks is fetched after the answer, and its job waits.
  async function submit(b, who, pin = null) {
    const { repo, sha } = validate(b, pin);
    const there = await known(repo, sha);
    const j = validate(b, pin); // again: the jobs it follows may have changed meanwhile
    const r = insert({ ...j, fetching: there ? null : now() }, who.name);
    if (!there) fetchFor(j.repo, j.sha);
    return { ...r, state: 'queued', ...(there ? {} : { fetching: true }), place: placeOf(r.id) };
  }

  // A CI hold, built by the server: pinned to the ci token's machine,
  // top priority, 6 cores, keyed by its runner so the next start supersedes a leftover hold.
  function ciHold(b, who) {
    const arg = (v, name) => {
      if (typeof v !== 'string' || !/^[\w.-]{1,60}$/.test(v)) throw bad(`${name}: not valid`);
      return v;
    };
    const runner = arg(b?.runner, 'runner');
    const cmd = [config.ci?.cmd ?? '/usr/local/libexec/jobq/jobq-ci-hold.sh', arg(b.repo ?? 'ci', 'repo'), arg(b.job ?? 'job', 'job')].join(' ');
    const r = insert({ lane: 'ci', kind: 'ci', os: 'any', priority: 'top', needs: [], key: `ci-${runner}`, repo: null, sha: null, cmd, keep: [], pin: who.machine, exclusive: false, cores: CI_CORES, minutes: 0, max: 0 }, who.name);
    return { ...r, state: 'queued', place: placeOf(r.id) };
  }

  // Another lane's job is not cancelled by a slip (#431: a loop over loosely matched job numbers stopped a
  // landing). Who asks (b): its lane (from), else the lanes its session has sent jobs for, as nearly no cancel
  // names one. A person at a shell has neither, and is asked nothing; nor is a session that sends the
  // landings and names no lane: it looks after everybody's jobs.
  function notYours(j, b) {
    const sent = b.from || !b.session ? [] : db.prepare("SELECT lane, MAX(kind = 'gate') gate FROM jobs WHERE session = ? GROUP BY lane").all(b.session);
    const mine = b.from ? [b.from] : sent.some((l) => l.gate) ? [] : sent.map((l) => l.lane);
    if (!mine.length || mine.includes(j.lane)) return null;
    const whose = `not cancelled: #${j.id} is lane ${j.lane}'s ${j.kind === 'gate' ? 'landing' : `job (${j.kind})`}, and you are lane ${mine.join(', ')}`;
    if (j.kind === 'gate') return `${whose}. Only lane ${j.lane} stops its landing: ask it.`;
    return b.lane === j.lane ? null : `${whose}. On purpose: jobq cancel ${j.id} --lane ${j.lane}`;
  }

  // who: a token's caller, or { role: 'page' } (open on the private network; never a CI hold, its runner's).
  // b: who asks, from the CLI (notYours). An older CLI sends nothing.
  function cancel(id, who, b = {}) {
    const lane = new RegExp(`^${LANE}$`);
    for (const [k, re] of [['from', lane], ['lane', lane], ['session', SESSION]]) if (b[k] != null && !(typeof b[k] === 'string' && re.test(b[k]))) throw bad(`${k}: not valid`);
    return tx(() => {
      const j = getJob(id);
      if (!j) throw new HttpError(404, 'no such job');
      if (who.role === 'ci' && !(j.kind === 'ci' && j.by === who.name)) throw new HttpError(403, 'a ci token cancels only its own hold');
      const no = who.role === 'page' && cancelRefusal(j);
      if (no) throw new HttpError(...no);
      const others = who.role === 'submit' && notYours(j, b);
      if (others) throw new HttpError(403, others);
      const reason = who.role === 'page' ? 'cancelled on the page' : 'cancelled';
      if (j.state === 'queued') setJob(id, { state: 'cancelled', reason, ended: now() });
      else if (ACTIVE.includes(j.state) && j.state !== 'stopping') setJob(id, { state: 'stopping', stop: 'cancel', reason });
      return { id, state: getJob(id).state };
    });
  }

  // ---- workers
  // A beat says the vitals as they are now (null when it has none worth keeping); other calls keep them.
  const seen = (name, busy, vitals) =>
    db
      .prepare('UPDATE machines SET last_beat = ?, busy = COALESCE(?, busy), busy_at = CASE WHEN ? IS NULL THEN busy_at ELSE ? END, vitals = CASE WHEN ? THEN ? ELSE vitals END WHERE name = ?')
      .run(now(), busy ?? null, busy ?? null, now(), vitals === undefined ? 0 : 1, vitals ? JSON.stringify(vitals) : null, name);
  const workerOf = (req, name) => {
    const who = role(req, 'worker');
    if (who.machine !== name) throw new HttpError(403, `this token is not ${name}'s`);
    return byName.get(name);
  };
  const intOf = (v, name) => {
    if (!Number.isInteger(v) || v < 0) throw bad(`${name}: not valid`);
    return v;
  };

  // The plan's pick and the claim in one transaction; the push after it ('preparing': still
  // cancellable); then 'running' only if nothing stopped it meanwhile.
  // What a worker is told to run for one run of a job.
  const replyOf = (j, run, m) => {
    const to = j.repo && m.push;
    return {
      id: j.id, attempt: run.attempt, repo: j.repo, sha: j.sha, ref: to ? `refs/jobq/${j.id}-${run.attempt}` : null,
      mirror: j.repo && !to ? mirrorOf(j.repo) : null, kind: j.kind,
      cmd: j.cmd, cost: j.reserved, cap: j.cap, gpu: !!j.gpu, ...(m.drawsOn && { drawsOn: m.drawsOn.chip }),
      needs: j.needs, keep: j.keep, max: j.max, exclusive: j.exclusive, port: run.port, pair: rootOf(j),
    };
  };

  // A claim is safe to repeat: a retry with the same request id gets the same claim (or waits for
  // it while the first try is still pushing), so a lost reply never orphans a job.
  const claiming = new Map(); // "machine\0request" -> the claim under way
  function claimOnce(m, request, repos) {
    if (request == null) return claim(m, null, repos);
    if (typeof request !== 'string' || !/^[\w-]{8,64}$/.test(request)) throw new HttpError(400, 'request: 8-64 letters, digits, - or _');
    const k = `${m.name}\0${request}`;
    if (claiming.has(k)) return claiming.get(k);
    const run = db.prepare('SELECT * FROM runs WHERE machine = ? AND request = ?').get(m.name, request);
    if (run) {
      seen(m.name);
      const j = getJob(run.job);
      // Gone since (stopped, lost, requeued): there is no claim to give back.
      return Promise.resolve(j.attempt === run.attempt && run.alive && ['running', 'stopping'].includes(j.state) ? replyOf(j, run, m) : null);
    }
    const p = claim(m, request, repos).finally(() => claiming.delete(k));
    claiming.set(k, p);
    return p;
  }

  // repos: where the worker keeps its repos (#87), for a machine its commits are pushed to.
  async function claim(m, request, repos) {
    const t0 = now();
    const got = tx(() => {
      seen(m.name);
      cascade(); // a follower whose first just failed must not start
      const t = now();
      const est = estimator();
      const p = pick(queued(), planMachines(t), est, t, m.name, lastStart());
      // #385: a drain's bound is the exclusive job's start as first planned on that machine, kept here for
      // good (also over a restart, and a plan that moved it elsewhere and back): later plans only read it.
      for (const d of p.drains) {
        const x = getJob(d.id);
        if (!x.drains?.[d.machine]) setJob(d.id, { drains: JSON.stringify({ ...x.drains, [d.machine]: d.drain }) });
      }
      if (!p.job) return null;
      const { job: j, place } = p;
      // #282: an overbook that cut its cores sizes it; one at its full cost (CPU sets) is sized as usual.
      const cut = place.overbooked && place.cores < Math.min(est.cores(j), m.budget);
      const coresFrom = cut ? 'overbook' : j.exclusive ? 'exclusive' : est.coresFrom(j);
      const attempt = j.attempt + 1;
      const port = portBase(db.prepare('SELECT port FROM runs WHERE machine = ? AND alive = 1').all(m.name).map((r) => r.port));
      // An overbooked start is capped at the cores it was given, as lane does (#13 N5), and so is one
      // sized by its submitter's estimate (#66: its workers follow what it asked for): the cap is what the
      // plan reserved (#268), never more than the ask (#396).
      const cap = j.kind === 'ci' ? CI_CORES : place.cores;
      db.prepare('INSERT INTO runs (job, attempt, machine, port, alive, claimed, request, setup) VALUES (?,?,?,?,1,?,?,(SELECT setup FROM machines WHERE name = ?))').run(j.id, attempt, m.name, port, t, request, m.name);
      setJob(j.id, { state: 'preparing', machine: m.name, attempt, started: t, port, reserved: place.cores, cap, cpus: null, over: null, files: 0, slot: null, slot_last: null, left: null, est_ms: place.ms, est_p90: place.p90, cores_source: coresFrom, time_source: place.source, stop: null, gpu: place.gpu ?? 0,
        beat: place.beat ? JSON.stringify(place.beat) : null, // #370: the machine it beat, with its start and end
        drains: null, fills: place.fills ? JSON.stringify(place.fills) : null }); // #385: the drain it fits in
      return { j, attempt };
    });
    if (!got) return null;
    const t1 = now();
    const { j, attempt } = got;
    idle.set(`${j.id}:${attempt}`, { since: null, longest: 0, whole: true, sampled: false }); // after the commit: a rollback leaves none
    const to = j.repo && m.push ? `${m.push}${repos.startsWith('/') ? '' : '/'}${repos}/${j.repo}.git` : null;
    const ref = `refs/jobq/${j.id}-${attempt}`;
    // ponytail: the push makes the machine's bare on first use (git init on one that exists changes
    // nothing); a receive-pack run by a shell, so ssh:// and file:// only. A pull from GitHub (#70) would end it.
    const pushed = to ? await mgit(['-C', mirrorOf(j.repo), 'push', '--quiet', `--receive-pack=${FIRST_USE}`, to, `${j.sha}:${ref}`]) : { code: 0 };
    const t2 = now();
    // #265: a slow claim says which of its two parts was slow, by the server's clock; its plan time
    // includes the wait for the database.
    if (t2 - t0 >= slowMs) log(`claim #${j.id} on ${m.name}: plan ${((t1 - t0) / 1000).toFixed(1)} s, push ${to ? `${((t2 - t1) / 1000).toFixed(1)} s (exit ${pushed.code})` : 'none'}`);
    if (pushed.code !== 0) {
      const f = pushFails.get(m.name) ?? { n: 0, until: 0 };
      f.n += 1;
      if (f.n >= PUSH_FAILS) Object.assign(f, { n: 0, until: t2 + PUSH_OUT });
      pushFails.set(m.name, f);
    } else pushFails.delete(m.name);
    const out = tx(() => {
      const now_ = getJob(j.id);
      const mine = now_.attempt === attempt && now_.machine === m.name;
      // 'lost' too: a tick must not catch a preparing job, but if one did, the push is what was slow.
      const waiting = now_.state === 'preparing' || now_.state === 'lost';
      if (pushed.code !== 0 || !mine || !waiting) {
        killRun(j.id, attempt);
        if (mine && now_.state === 'stopping') settleStop(now_);
        else if (mine && waiting) setJob(j.id, { state: 'queued', machine: null, port: null, started: null, reason: null });
        return null; // a throw here would roll the requeue back: thrown below, after the commit
      }
      setJob(j.id, { state: 'running', reason: againWhy(j) });
      return replyOf(getJob(j.id), getRun(j.id, attempt), m);
    });
    if (pushed.code !== 0) throw new HttpError(503, `could not push the commit to ${m.name}: ${pushed.err.trim().slice(0, 300)}`);
    return out;
  }

  // A beat's GitHub state: none, or one it cannot read, is "missing" (every worker runs #97, #101).
  // A login under way keeps gh-push only where the machine could push just before it (a workflow
  // login asking for more scope): decided here, from what it had (before), never from the beat (#100).
  function githubOf(g, before) {
    const state = GITHUB_STATES.includes(g?.state) ? g.state : 'missing';
    const code = state === 'pending' && typeof g?.code === 'string' && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(g.code) ? g.code : undefined;
    const canPush = state === 'ok' || state === 'workflow' || (state === 'pending' && before === true);
    // A plain machine whose jobs' gh finds a login in the OS keyring (#100 item 4): only a true is taken.
    return { state, code, canPush, ...(g?.keyring === true ? { keyring: true } : {}) };
  }
  // #446: a machine that says it is short of memory takes no new job until MEMORY.quietMs after it last said so. Each
  // closing and opening is a line in the log, with its time: how often it happens is counted there.
  function memoryBeat(name, vitals, t) {
    const { short_since: since, short_until: until } = mrow(name);
    const at = new Date(t - new Date(t).getTimezoneOffset() * 60_000).toISOString().slice(0, 16).replace('T', ' ');
    if (memoryShort(vitals)) {
      if (since == null) log(`${at} ${name} is short of memory: takes no new job`);
      db.prepare('UPDATE machines SET short_since = ?, short_until = ? WHERE name = ?').run(since ?? t, t + MEMORY.quietMs, name);
    } else if (since != null && until <= t) {
      log(`${at} ${name} has memory again after ${Math.round((t - since) / 60_000)} min: takes jobs`);
      db.prepare('UPDATE machines SET short_since = NULL, short_until = NULL WHERE name = ?').run(name);
    }
  }
  // #324: the worker's setup (its runtime, CPUs, memory). Its first: its unstamped runs and history are
  // that setup (no change known). A new one: since when, and the estimator learns its pace anew.
  function setupBeat(name, setup, t) {
    if (typeof setup !== 'string' || !/^[\w .-]{1,60}$/.test(setup)) return; // a worker before #324: none
    const was = db.prepare('SELECT setup FROM machines WHERE name = ?').get(name)?.setup ?? null;
    if (was === setup) return;
    if (was === null) for (const table of ['runs', 'history']) db.prepare(`UPDATE ${table} SET setup = ? WHERE machine = ? AND setup IS NULL`).run(setup, name);
    db.prepare('UPDATE machines SET setup = ?, setup_at = ? WHERE name = ?').run(setup, was === null ? null : t, name);
    if (was !== null) log(`${name}: setup ${was} -> ${setup}: its pace learns anew (#324)`);
    estCache = null;
  }
  // What the plan reads of a machine beside its runs and its load: is it there, may it take a job, what
  // it offers. A beat that changes any of it drops the plan (thePlan); its load alone may be PLAN_KEEP old.
  const offers = (m, t) => {
    const r = mrow(m.name);
    return JSON.stringify([t - (r.last_beat ?? 0) < ONLINE, cannot.has(m.name), r.short_since != null, capabilities(m), capWhy(m)]);
  };
  // A beat lists every run the worker has alive: { id, attempt, cpu?, log?: { offset, b64 } }.
  function beat(m, b) {
    return tx(() => {
      const t = now();
      const vitals = fields(b.vitals, MACHINE_VITALS);
      const offered = offers(m, t);
      seen(m.name, typeof b.busy === 'number' ? b.busy : null, vitals);
      const runs = shaOf(b.jobq); // a worker from before #297 says none: unknown
      db.prepare('UPDATE machines SET jobq = ?, jobq_since = CASE WHEN ? = ? THEN NULL ELSE COALESCE(jobq_since, ?) END WHERE name = ?').run(runs, runs, jobq, t, m.name);
      const updating = updatingOf(b.updating);
      db.prepare('UPDATE machines SET updating = ? WHERE name = ?').run(updating && JSON.stringify(updating), m.name);
      setupBeat(m.name, b.setup, t);
      memoryBeat(m.name, vitals, t);
      github.set(m.name, githubOf(b.github, pushOf(m.name)?.ok === true));
      settings.set(m.name, /^[\w.-]{1,60}$/.test(b.settings?.file) && /^[0-9a-f]{8}$/.test(b.settings?.sha) ? { file: b.settings.file, sha: b.settings.sha } : null);
      noteCannot(m, b);
      // A check that was ok and now fails is news (#175): when it went, kept while it stays failed.
      drawn.set(m.name, typeof b.drawn === 'string' ? b.drawn : null);
      const was = checksOf(m.name);
      const found = capsOf(m, b.caps);
      for (const [n, c] of Object.entries(found)) if (!c.ok && (was[n]?.ok || was[n]?.lostAt)) c.lostAt = was[n].lostAt ?? t;
      caps.set(m.name, found);
      const keep = JSON.stringify({ checks: caps.get(m.name), push: pushOf(m.name) });
      if (keep !== storedJson.get(m.name)) {
        db.prepare('UPDATE machines SET caps = ? WHERE name = ?').run(keep, m.name);
        storedJson.set(m.name, keep);
      }
      if (offers(m, t) !== offered) planned = null;
      const request = loginRequests.get(m.name);
      let githubLogin = false;
      if (request) {
        if (request.sent || t - request.at >= ONLINE || !LOGIN_STATES.includes(github.get(m.name).state)) loginRequests.delete(m.name);
        else githubLogin = request.sent = true;
      }
      const listed = new Set();
      const stop = [];
      const acked = {};
      for (const x of Array.isArray(b.jobs) ? b.jobs : []) {
        const id = x?.id;
        const attempt = x?.attempt;
        if (!Number.isInteger(id) || !Number.isInteger(attempt)) continue;
        const run = getRun(id, attempt);
        if (!run || run.machine !== m.name) {
          stop.push({ id, attempt, why: 'unknown' });
          continue;
        }
        listed.add(`${id}:${attempt}`);
        const j = getJob(id);
        const current = j.attempt === attempt;
        // Its worker reported its end (done()): final, whatever its attempt. A beat built before that
        // report's reply still lists it: its log is acked, nothing else (#96, #126). A run ended any
        // other way may be live.
        if (run.reported) {
          acked[`${id}:${attempt}`] = logSize(id, attempt);
          continue;
        }
        if (!run.alive) db.prepare('UPDATE runs SET alive = 1, ended = NULL WHERE job = ? AND attempt = ?').run(id, attempt);
        if (current && j.state === 'queued' && j.machine === null) setJob(id, { state: 'running', machine: m.name, port: run.port, started: run.claimed, losses: Math.max(0, j.losses - 1), reason: againWhy(j) }); // requeued after a loss, not claimed again: it is the original
        else if (current && j.state === 'lost') setJob(id, { state: 'running', reason: againWhy(j) });
        else if (!(current && ['running', 'stopping'].includes(j.state) && j.machine === m.name)) {
          stop.push({ id, attempt, why: 'stale' }); // a newer copy runs, or the job is over: kill this one
          continue;
        }
        if (typeof x.cpu === 'number') {
          const k = `${id}:${attempt}`;
          samples.set(k, [...(samples.get(k) ?? []).filter((p) => p.at >= t - 5 * 60_000), { at: t, cores: x.cpu }]);
          const s = idle.get(k) ?? idle.set(k, { since: null, longest: 0, whole: false }).get(k);
          s.sampled = true;
          if (x.cpu < IDLE_CORES) s.since ??= t;
          else if (s.since != null) (s.longest = Math.max(s.longest, t - s.since)), (s.since = null);
        }
        // Its command has ended: its cores, CPUs and browser place are free again, though its kept files
        // are still on their way.
        if (x.over === true && !j.over) setJob(id, { over: t, cpus: null });
        // Its CPU set, as its worker gave it (#253): on the page and in jobq status.
        if (typeof x.cpus === 'string' && x.cpus.length <= 400 && CPU_TEXT.test(x.cpus) && x.cpus !== j.cpus) setJob(id, { cpus: x.cpus });
        // Its CPU wait so far (#260), where its machine measures one: on the page.
        const wait = waitOf(x);
        if (wait) setJob(id, wait);
        const slot = slotOf(x); // on the page and in jobq status (#48)
        if (slot && (slot.slot !== j.slot || slot.slot_last !== j.slot_last)) setJob(id, slot);
        const size = logSize(id, attempt);
        if (x.log && x.log.offset === size && typeof x.log.b64 === 'string') {
          const bytes = Buffer.from(x.log.b64, 'base64');
          if (bytes.length <= LOG_CHUNK) fs.appendFileSync(logFile(id, attempt), bytes);
          // #341: its last `jobq-left:` line in this chunk (one cut across two chunks is missed; the next counts).
          const m = bytes.length <= LOG_CHUNK && [...bytes.toString('utf8').matchAll(/^jobq-left: (\d{1,6})(?: (.{0,120}))?\r?$/gm)].at(-1);
          if (m && j.attempt === attempt) {
            const was = j.left && JSON.parse(j.left);
            const n = Number(m[1]);
            const text = (m[2] ?? '').replace(TERMINAL, '').trim();
            const same = was && n <= was.n0;
            setJob(id, { left: JSON.stringify({ n, text, at: t, n0: same ? was.n0 : n, at0: same ? was.at0 : t }) });
          }
        }
        acked[`${id}:${attempt}`] = logSize(id, attempt);
      }
      // Runs the worker no longer has are dead (a run just claimed may not be listed yet).
      for (const r of db.prepare('SELECT * FROM runs WHERE machine = ? AND alive = 1 AND claimed < ?').all(m.name, t - CLAIM_GRACE)) {
        if (listed.has(`${r.job}:${r.attempt}`)) continue;
        const j = getJob(r.job);
        if (j.attempt === r.attempt && j.state === 'preparing') continue; // its push is still going: the worker has not got it yet
        killRun(r.job, r.attempt);
        if (j.attempt === r.attempt && ACTIVE.includes(j.state)) gone(j, 'its worker no longer runs it');
      }
      for (const j of db.prepare("SELECT id, attempt, stop FROM jobs WHERE machine = ? AND state = 'stopping'").all(m.name)) stop.push({ id: j.id, attempt: j.attempt, why: j.stop });
      // The pair folders to keep here (#47): those of chains a job still waits or runs in, whose
      // first ran here (or runs: then it is listed by its own run too).
      const pairs = new Set();
      for (const r of db.prepare(`SELECT id, same, machine, state FROM jobs WHERE state IN ('queued', ${inList(ACTIVE)}) AND (same IS NOT NULL OR machine = ?)`).all(m.name)) {
        const root = rootOf(r);
        if (root === r.id ? r.machine === m.name && db.prepare(`SELECT 1 FROM jobs WHERE same = ? AND state IN ('queued', ${inList(ACTIVE)})`).get(r.id) : getJob(root)?.machine === m.name) pairs.add(root);
      }
      return { ...(githubLogin && { githubLogin }), ...(m.drawsOn && { drawsOn: m.drawsOn.chip }), ...(shaOf(jobq) !== 'unknown' && { jobq }), stop, acked, pairs: [...pairs].sort((a, b) => a - b) };
    });
  }

  // A worker's object, kept to the fields with a valid value (the page draws them); null if none.
  const count = (v) => Number.isInteger(v) && v >= 0;
  const fields = (o, ok) => {
    if (!o || typeof o !== 'object') return null;
    const out = Object.fromEntries(Object.entries(ok).filter(([k, f]) => f(o[k])).map(([k]) => [k, o[k]]));
    return Object.keys(out).length ? out : null;
  };
  const bool = (v) => typeof v === 'boolean';
  const MACHINE_VITALS = {
    busy: Number.isFinite, threads: Number.isFinite, memUsedPct: Number.isFinite, memPressure: Number.isFinite, memStall: Number.isFinite, diskFreeGB: Number.isFinite, browsersGB: Number.isFinite,
    setCpus: (v) => Number.isInteger(v) && v >= 1 && v <= 4096,
    cpuTempWhy: (v) => typeof v === 'string' && v.length > 0 && v.length <= 120,
    swapMB: (v) => Number.isFinite(v) && v >= 0, swapGrowing: bool,
    cpuTemp: Number.isFinite, gpuTemp: Number.isFinite, gpuLoad: Number.isFinite, gpuMemPct: Number.isFinite, gpuClockPct: Number.isFinite,
    fans: (v) => Array.isArray(v) && v.every(Number.isFinite), throttled: bool, uncapped: bool,
  };

  // #401: what else a run waited for, as its worker's waitsOf names them.
  const level = (v) => Number.isFinite(v) && v >= 0;
  const WAITS = { io: share, io_full: share, memory: share, memory_full: share, gpu: level, gpu_max: level, gpu_mem: level, gpu_mem_max: level, gpu_clock: level, gpu_clock_min: level, loop: level, loop_max: level };

  // The run's whole process group is dead: its result, or { lost: true }.
  function done(m, id, b) {
    const attempt = intOf(b.attempt, 'attempt');
    return tx(() => {
      const run = getRun(id, attempt);
      if (!run || run.machine !== m.name) throw new HttpError(409, `job ${id} attempt ${attempt} is not ${m.name}'s`);
      const j = getJob(id);
      // A retry after a lost reply must not count the loss again, even while the job is
      // queued. Only a worker report is final: a missed beat can also clear alive (#124).
      const stale = j.attempt !== attempt;
      const ack = { id, state: j.state, stale, already: !!run.reported || !stale };
      if (run.reported) return ack;
      seen(m.name);
      const still = idle.get(`${id}:${attempt}`); // before killRun drops it
      killRun(id, attempt);
      db.prepare('UPDATE runs SET reported = 1 WHERE job = ? AND attempt = ?').run(id, attempt); // its worker's word: final (#96)
      samples.delete(`${id}:${attempt}`);
      fs.rmSync(partOf(id, attempt), { force: true }); // kept files its worker gave up on: half a file is no use
      const requeued = j.state === 'queued' && j.machine === null;
      if (stale || (!ACTIVE.includes(j.state) && !requeued)) return ack;
      const t = now();
      if (b.lost) {
        // The reaper or a missed beat already counted this attempt's loss.
        if (requeued) return { id, state: j.state };
        gone(j, 'its worker lost it');
        return { id, state: getJob(id).state };
      }
      if (j.stop === 'requeue') {
        settleStop(j);
        return { id, state: getJob(id).state };
      }
      const exit = Number.isInteger(b.exit) ? b.exit : -1;
      let noBrowser = null;
      if (exit !== 0 && !j.stop && ['browser', 'webkit'].some((n) => j.needs.includes(n)) && typeof b.noBrowser === 'string' && /^[\w.-]{1,80}$/.test(b.noBrowser)) {
        noBrowser = elsewhere(j, m, b.noBrowser);
        if (!noBrowser) return { id, state: getJob(id).state };
      }
      const state = j.stop === 'cancel' ? 'cancelled' : j.stop === 'max' ? 'failed' : exit === 0 ? 'done' : 'failed';
      const peak = typeof b.peak === 'number' ? b.peak : null;
      const wait = waitOf(b) ?? {};
      const counts = fields(b.counts, { passed: count, failed: count, flaky: count, skipped: count, notRun: count });
      const waits = fields(b.waits, WAITS);
      const vitals = fields(b.vitals, { cpuTemp: Number.isFinite, gpuTemp: Number.isFinite, throttled: bool });
      setJob(id, {
        state, exit, ended: t, peak, ...wait, machine: m.name, port: run.port, counts: counts && JSON.stringify(counts), vitals: vitals && JSON.stringify(vitals),
        reason: j.stop === 'max' ? maxWhy(j.max) : noBrowser ?? j.reason,
      });
      // A failed run is kept too (#69), but only one that passed prices its shape (the estimator's
      // query): a failed one may have stopped early or hung. A cancelled run is not a run's length.
      // Its longest near-idle stretch (#156), one still going counted to now: only from a run that
      // ended on its own with exit 0, was watched whole and sent CPU samples, so a hang never widens
      // the next window and a run never measured never narrows it.
      const idleMs = state === 'done' && still?.whole && still.sampled ? Math.max(still.longest, still.since != null ? t - still.since : 0) : null;
      if ((state === 'done' || state === 'failed') && j.kind !== 'ci') {
        // Its steps (#69), checked here again: a bad list is refused, and the row says why ("none (…)"), as
        // it says a worker's own reason for none. A worker before #69 sends none and says nothing.
        const steps = checkSteps(b.steps);
        const sh = shapes(j.cmd); // today's keys, not its submit's (#308)
        db.prepare('INSERT INTO history (shape, fallback, kind, machine, ms, peak, at, job, cmd, sha, exit, idle_ms, steps, cap, stall, shared, overbooked, stall_full, cpu_throttled, setup, shared_by, cpu_s, waits) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(sh.shape, sh.fallback, j.kind, m.name, (j.over ?? t) - run.claimed, peak, t, j.id, j.cmd, j.sha, exit, idleMs, steps?.note ?? null, j.cap, wait.stall ?? null, wait.shared ?? null, j.cores_source === 'overbook' ? 1 : null, wait.stall_full ?? null, wait.cpu_throttled ?? null, run.setup ?? null, wait.shared_by ?? null, b.cpuS > 0 && Number.isFinite(b.cpuS) ? b.cpuS : null, waits && JSON.stringify(waits));
        const put = db.prepare('INSERT OR IGNORE INTO steps (job, attempt, i, key, start_ms, ms, exit, n) VALUES (?,?,?,?,?,?,?,?)');
        steps?.list.forEach((x, i) => put.run(j.id, attempt, i, x.key, x.start, x.ms, x.exit, x.n));
        estCache = null;
      }
      return { id, state };
    });
  }

  // off --now stops and requeues what runs there, but never a job that may not run twice (a gate, a
  // CI hold, a mobile build, a pinned job): they finish.
  function setOn(name, on, nowFlag) {
    if (!byName.has(name)) throw new HttpError(404, 'no such machine');
    return tx(() => {
      db.prepare('UPDATE machines SET off_since = CASE WHEN ? THEN NULL WHEN on_ = 1 OR off_since IS NULL THEN ? ELSE off_since END, on_ = ? WHERE name = ?').run(on ? 1 : 0, now(), on ? 1 : 0, name);
      if (!on && nowFlag) writeJobs(`UPDATE jobs SET state = 'stopping', stop = 'requeue' WHERE machine = ? AND state IN ('preparing', 'running') AND kind NOT IN (${inList(Object.keys(NEVER_TWICE))}) AND pin IS NULL`, name);
      return { name, on, keeps: OFF_NOW_KEEPS };
    });
  }

  // Once a day, and after the server's start: kept files past config.keptFiles go, one after the other beside
  // everything else. The file first: cut off in between, the next turn finds the row again. Job and log stay.
  const filesOf = (id) => path.join(data, 'files', `${id}.tar.gz`);
  let sweptOn = null;
  let sweep = Promise.resolve();
  async function sweepFiles(t) {
    let n = 0, size = 0;
    for (const { id } of oldFiles(db, config.keptFiles, t)) {
      if (closing.signal.aborted) break;
      const f = filesOf(id);
      if (db.prepare('SELECT files FROM jobs WHERE id = ?').get(id).files !== 1) continue; // marked meanwhile
      const bytes = (await fs.promises.stat(f).catch(() => null))?.size ?? 0;
      if (closing.signal.aborted) break;
      const why = await fs.promises.rm(f, { force: true }).then(() => null, (e) => e.message);
      if (closing.signal.aborted) break;
      if (why) { log(`kept files of job ${id} did not go, tried again tomorrow: ${why}`); continue; } // the others still do
      setJob(id, { files: 0 });
      n++;
      size += bytes;
    }
    log(`kept files: ${n ? `${n} went, ${(size / 1e9).toFixed(2)} GB` : 'none to go'} (their jobs ended over ${config.keptFiles.days} days ago)`);
  }

  // Every 5 s: silent machines, jobs past their max time, the keeper.
  // missing: the server's addresses that are not there. It hears no machine that comes by one of
  // them, so nobody's silence counts until all are (#418). away: how long the server itself stood still
  // before this tick. The beats of that time are not read yet, so each machine gets its 90 s anew;
  // a shorter one cannot use them up.
  function tick(missing = [], away = 0) {
    const t = now();
    if (missing.length || away >= ONLINE) serverStart = t;
    notThere = missing.length ? { addresses: missing, since: notThere?.since ?? t } : null;
    alert.look(stands(t), open);
    const today = new Date(t).toDateString();
    if (config.keptFiles && today !== sweptOn) {
      sweptOn = today;
      sweep = sweep.then(() => sweepFiles(t)).catch((e) => log(`kept files: ${e.message}`));
    }
    tx(() => {
      for (const m of config.machines) {
        if (t - Math.max(mrow(m.name).last_beat ?? 0, serverStart) < LOST) continue;
        // Not 'preparing': its push is still going (bounded by git's timeout); the claim settles it.
        for (const j of db.prepare("SELECT * FROM jobs WHERE machine = ? AND state IN ('running', 'stopping')").all(m.name).map(J)) silent(j);
      }
      for (const j of db.prepare("SELECT id, started, max FROM jobs WHERE state = 'running' AND over IS NULL").all())
        if (t - j.started > maxOf(j.max) * 60_000) setJob(j.id, { state: 'stopping', stop: 'max' });
      cascade();
    });
    if (!keeper) return;
    for (const m of config.machines) {
      const r = mrow(m.name);
      if (!m.ssh || !m.start || !r.on_ || t - (r.last_beat ?? 0) < ONLINE || t - (kicked.get(m.name) ?? 0) < KICK_EVERY) continue;
      kicked.set(m.name, t);
      const p = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', m.ssh, m.start], { stdio: 'ignore', windowsHide: true });
      const k = setTimeout(() => p.kill(), 60_000);
      p.on('close', () => clearTimeout(k));
      p.on('error', () => clearTimeout(k));
    }
  }

  // Terminal codes: OSC (titles, links), CSI (colours, cursor, ?-modes), charset picks, other ESC
  // sequences, and the C0 and C1 controls but tab.
  const TERMINAL = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[()*+].|\x1b[@-_]|[\x00-\x08\x0a-\x1f\x7f-\x9f]/g;
  // A running job's step for the page: its log's last line with text, without terminal codes.
  const lastLine = (id, attempt) => {
    const size = logSize(id, attempt);
    if (!size) return null;
    const b = Buffer.alloc(Math.min(size, 8192));
    const fd = fs.openSync(logFile(id, attempt), 'r');
    fs.readSync(fd, b, 0, b.length, size - b.length);
    fs.closeSync(fd);
    const lines = b.toString('utf8').split(/\r\n|\r|\n/).map((l) => l.replace(TERMINAL, '').trimEnd()).filter(Boolean);
    const last = lines.at(-1);
    if (last == null) return null;
    const chars = [...last]; // by code point: a cut never splits a surrogate pair
    return chars.length > 300 ? '…' + chars.slice(-299).join('') : last;
  };

  // filters: { lane, machine, kind } for the history (the page's ?lane=&machine=&kind=).
  function state(filters = {}) {
    const t = now();
    const paused = pausedLanes();
    const { ordered, where } = thePlan(t, paused);
    const paces = estimator().paces();
    const machines = config.machines.map((m) => {
      const r = mrow(m.name);
      const g = github.get(m.name); // and a login the page asked for, until the worker's next beat takes it
      // Its limits as the plan sees them now (#125): the cores its running jobs hold of its budget,
      // and its browser places taken of browserMax.
      const on = activeOn(m.name);
      const limits = { cores: on.reduce((a, j) => a + heldNow(j, t), 0), browsers: on.filter(browserOf).length, browserMax: m.browserMax, gateBrowsers: m.gateBrowsers ?? null, drawsOn: m.drawsOn ?? null, gpuTaken: on.reduce((a, j) => a + gpuOf(j), 0), gpuPages: m.gpuPages ?? null, setsOverlap: overlap(on.map((j) => j.cpus).filter(Boolean)) };
      return { ...limits, pace: paces.machines[m.name] ?? null, github: t - (r.last_beat ?? 0) < ONLINE && g ? { ...g, ...(loginRequests.has(m.name) && { requested: true }) } : undefined, name: m.name, os: m.os, needs: capabilities(m), caps: capList(m), capsAsOf: !caps.has(m.name) && stored.has(m.name) ? stored.get(m.name).at : null, budget: m.budget, loadMax: m.loadMax ?? null, on: !!r.on_, online: t - (r.last_beat ?? 0) < ONLINE, lastBeat: r.last_beat, busy: r.busy, vitals: r.vitals && JSON.parse(r.vitals), pushFailing: leftOut(m.name, t), shortUntil: r.short_until > t ? r.short_until : null, jobq: r.jobq ?? null, jobqSince: r.jobq_since ?? null, updating: (r.updating && JSON.parse(r.updating)) ?? null, setup: r.setup ?? null, setupAt: r.setup_at ?? null, settings: (t - (r.last_beat ?? 0) < ONLINE && settings.get(m.name)) || null, cannot: (t - (r.last_beat ?? 0) < ONLINE && cannot.get(m.name)) || null }; // an offline machine's last reason is not its state (#197)
    });
    // A lost job: its machine's last beat, when it was last heard from (#65).
    const running = db.prepare(`SELECT * FROM jobs WHERE state IN (${inList(ACTIVE)}) ORDER BY started`).all()
      .map((r, _, all) => ({ ...J(r), ...expected(J(r)), lastLine: lastLine(r.id, r.attempt), sharesWith: sharesWith(r, all), canCancel: !cancelRefusal(r), cancelWhy: cancelRefusal(r)?.[1] ?? null, ...(r.state === 'lost' ? { silentSince: mrow(r.machine)?.last_beat ?? r.started } : {}), ...noCpu(r, t) }));
    const ENDED = "state IN ('done', 'failed', 'cancelled', 'no-commit')";
    const keys = ['lane', 'machine', 'kind'].filter((k) => filters[k]);
    const recent = db.prepare(`SELECT * FROM jobs WHERE ${ENDED}${keys.map((k) => ` AND ${k} = ?`).join('')} ORDER BY ended DESC LIMIT 50`).all(...keys.map((k) => String(filters[k]))).map(J);
    const filterValues = Object.fromEntries(['lane', 'machine', 'kind'].map((k) => [k, db.prepare(`SELECT DISTINCT ${k} v FROM jobs WHERE ${ENDED} AND ${k} IS NOT NULL ORDER BY v`).all().map((r) => r.v)]));
    // Waiting in the planner's own order; the held ones after them (heldWhy), with no place.
    const waiting = [...ordered, ...waitingAll().filter((j) => heldWhy(j, paused, t))].map((j) => ({ ...j, held: heldWhy(j, paused, t), place: where.get(j.id) ?? null, canCancel: !cancelRefusal(j), cancelWhy: cancelRefusal(j)?.[1] ?? null, boundTo: boundTo(j) }));
    const names = [...new Set([...running, ...waiting].map((j) => j.lane).concat(...paused))].sort();
    const lanes = names.map((name) => ({ name, paused: paused.has(name), pausable: pausable(name), running: running.filter((j) => j.lane === name).length, waiting: waiting.filter((j) => j.lane === name).length }));
    return { now: t, jobq, notThere, machines, paceRef: getRef(), running, queued: waiting, lanes, recent, filterValues, offNowKeeps: OFF_NOW_KEEPS };
  }

  // ---- HTTP
  const readBody = (req, limit) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let n = 0;
      req.on('data', (c) => {
        n += c.length;
        if (n > limit) {
          reject(new HttpError(413, 'too big'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  const json = async (req) => {
    const raw = await readBody(req, 4 << 20);
    try {
      const v = raw.length ? JSON.parse(raw) : {};
      if (typeof v !== 'object' || !v) throw 0;
      return v;
    } catch {
      throw bad('not a JSON object');
    }
  };
  // The page's controls are open on the private network, as JSON requests only: a
  // plain form post from another page (no preflight) cannot set that content type.
  const jsonOnly = (req) => {
    if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'a JSON request, please (content-type: application/json)');
  };
  const filtersOf = (url) => Object.fromEntries(['lane', 'machine', 'kind'].map((k) => [k, url.searchParams.get(k) ?? '']));
  const jobOr404 = (id) => getJob(id) ?? (() => { throw new HttpError(404, 'no such job'); })();

  const routes = [
    ['POST', /^\/api\/jobs$/, async (req) => [201, await submit(await json(req), role(req, 'submit'))]],
    ['POST', /^\/api\/machines\/([a-z0-9-]+)\/probe$/, async (req, name) => {
      const who = role(req, 'submit');
      if (!byName.has(name)) throw new HttpError(404, `no machine named ${name}`);
      return [201, await submit(await json(req), who, name)];
    }],
    ['POST', /^\/api\/ci\/hold$/, async (req) => [201, ciHold(await json(req), role(req, 'ci'))]],
    // Every job sent since a moment, short, whatever became of it (#436): /api/state keeps to the 50 newest.
    ['GET', /^\/api\/jobs$/, async (req, _, url) => {
      const since = url.searchParams.get('since') ?? '';
      if (!/^\d+$/.test(since)) throw bad('since: a time in ms');
      const by = Object.entries(filtersOf(url)).filter(([, v]) => v);
      return [200, db.prepare(`SELECT id, repo, sha, lane, kind, key, state, exit, machine, attempt, submitted, started, ended, counts, files FROM jobs WHERE submitted >= ?${by.map(([k]) => ` AND ${k} = ?`).join('')} ORDER BY id`)
        .all(Number(since), ...by.map(([, v]) => v)).map((r) => ({ ...r, counts: r.counts && JSON.parse(r.counts), files: !!r.files }))];
    }],
    ['GET', /^\/api\/jobs\/(\d+)$/, async (req, id) => {
      const j = jobOr404(id);
      // A waiting CI hold's hook says why it waits: its machine off, or its worker silent (it gives
      // its hold back after 5 min of that).
      const silent = j.kind === 'ci' ? { machineSilentMs: now() - Math.max(mrow(j.pin)?.last_beat ?? 0, serverStart), machineOff: !mrow(j.pin)?.on_ } : {};
      return [200, { ...j, place: j.state === 'queued' ? placeOf(id) : null, logSize: logSize(id, j.attempt), ...silent }];
    }],
    ['GET', /^\/api\/jobs\/(\d+)\/log$/, async (req, id, url) => {
      const j = jobOr404(id);
      const attempt = url.searchParams.has('attempt') ? Number(url.searchParams.get('attempt')) : j.attempt;
      const from = Math.max(0, Number(url.searchParams.get('from')) || 0);
      const size = logSize(id, attempt);
      let body = Buffer.alloc(0);
      if (from < size) {
        const fd = fs.openSync(logFile(id, attempt), 'r');
        body = Buffer.alloc(Math.min(size - from, 4 << 20));
        fs.readSync(fd, body, 0, body.length, from);
        fs.closeSync(fd);
      }
      return [200, body, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'x-jobq-size': String(from + body.length), 'x-jobq-state': j.state, 'x-jobq-attempt': String(attempt) }];
    }],
    // With a token: its caller's rules. Without one: the page's (a JSON request, below).
    ['POST', /^\/api\/jobs\/(\d+)\/cancel$/, async (req, id) => [200, cancel(id, req.headers['x-jobq-token'] ? role(req, 'submit', 'ci') : (jsonOnly(req), { role: 'page' }), await json(req))]],
    ['POST', /^\/api\/jobs\/(\d+)\/front$/, async (req, id) => {
      jsonOnly(req);
      return [200, tx(() => {
        const j = jobOr404(id);
        if (j.state !== 'queued') throw new HttpError(409, `job ${id} is ${j.state}, not waiting`);
        // After every earlier move (a counter, not the clock: two moves in one millisecond keep their order).
        setJob(id, { front: db.prepare('SELECT COALESCE(MAX(front), 0) + 1 n FROM jobs').get().n });
        return { id, front: true };
      })];
    }],
    ['POST', new RegExp(`^/api/lanes/(${LANE})/(pause|resume)$`), async (req, name, url, which) => {
      jsonOnly(req);
      if (!pausable(name) && which === 'pause') throw new HttpError(409, 'the ci lane cannot be paused: every CI job waits on it');
      db.prepare('INSERT INTO lanes (name, paused) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET paused = excluded.paused').run(name, which === 'pause' ? 1 : 0);
      return [200, { name, paused: which === 'pause' }];
    }],
    ['GET', /^\/api\/view$/, async (req, _, url) => {
      const filters = filtersOf(url);
      const v = view(state(filters), filters);
      return url.searchParams.get('since') === v.version ? [304, null] : [200, v];
    }],
    ['GET', /^\/(live\.mjs|template\.mjs|lit-html\.js)$/, async (req, file) =>
      [200, fs.readFileSync(new URL(file, import.meta.url)), { 'content-type': 'text/javascript; charset=utf-8' }]],
    ['GET', /^\/$/, async () => {
      // Its buttons change things: no other page may frame it (clickjacking).
      return [200, Buffer.from(shell), { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" }];
    }],
    ['POST', /^\/api\/claim$/, async (req) => {
      const b = await json(req);
      const m = workerOf(req, b.machine);
      // A worker that cannot run jobs gets none, a repeat of an earlier request included (#180 review):
      // a run granted to that request and never started is lost at the claim grace, and requeued.
      if (noteCannot(m, b)) return (seen(m.name), [204, null]);
      if (m.push && !(typeof b.repos === 'string' && REPOS_DIR.test(b.repos))) throw bad(REPOS_RULE);
      const job = await claimOnce(m, b.request, b.repos);
      return job ? [200, job] : [204, null];
    }],
    // #353: this server's own commit, for a worker to update itself to; no other commit.
    ['GET', /^\/api\/jobq\/([0-9a-f]{40})\.tar$/, async (req, sha) => {
      role(req, 'worker');
      if (String(sha) !== jobq) throw new HttpError(404, `this server runs jobq ${shaOf(jobq) === 'unknown' ? 'unknown' : jobq.slice(0, 7)}, not ${String(sha).slice(0, 7)}`);
      return [200, await jobqTar(jobq), { 'content-type': 'application/x-tar' }];
    }],
    ['POST', /^\/api\/beat$/, async (req) => {
      const b = await json(req);
      return [200, beat(workerOf(req, b.machine), b)];
    }],
    ['POST', /^\/api\/jobs\/(\d+)\/done$/, async (req, id) => {
      const b = await json(req);
      return [200, done(workerOf(req, b.machine), id, b)];
    }],
    ['PUT', /^\/api\/jobs\/(\d+)\/files$/, async (req, id, url) => {
      const m = workerOf(req, url.searchParams.get('machine'));
      const run = getRun(id, Number(url.searchParams.get('attempt')));
      if (!run || run.machine !== m.name || jobOr404(id).attempt !== run.attempt) throw new HttpError(409, `job ${id}: not ${m.name}'s current run`);
      // In pieces, so a slow road loses one piece and not the whole file: `at` is where this one starts,
      // `of` the whole size; the answer's `have` is how much is here, so the worker goes on from there.
      // Without them (a worker from before) the body is the whole file.
      const body = await readBody(req, 1 << 30);
      const at = Number(url.searchParams.get('at') ?? 0);
      const of = Number(url.searchParams.get('of') ?? body.length);
      if (!Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(of)) throw bad('at, of: whole numbers of bytes');
      if (of > 1 << 30) throw new HttpError(413, 'over 1 GB');
      // Whole already: the answer to its last piece was lost, and nothing is sent again.
      if (jobOr404(id).files) return [200, { id, files: true, have: of }];
      const part = partOf(id, run.attempt);
      const here = () => fs.statSync(part, { throwIfNoEntry: false })?.size ?? 0;
      if (at === 0) fs.writeFileSync(part, body);
      else if (at === here()) fs.appendFileSync(part, body);
      const have = here();
      if (have < of) return [200, { id, have }];
      fs.renameSync(part, filesOf(id));
      setJob(id, { files: 1 });
      return [200, { id, files: true, have }];
    }],
    // Marked, they stay past config.keptFiles; { "keep": false } takes the mark off.
    ['POST', /^\/api\/jobs\/(\d+)\/files$/, async (req, id) => {
      role(req, 'submit');
      const { keep } = await json(req);
      if (typeof keep !== 'boolean') throw bad('keep: true or false');
      return [200, tx(() => {
        if (!jobOr404(id).files) throw new HttpError(409, `job ${id} has no kept files`);
        setJob(id, { files: keep ? 2 : 1 });
        return { id, keep };
      })];
    }],
    ['GET', /^\/api\/jobs\/(\d+)\/files$/, async (req, id) => {
      const f = filesOf(id);
      if (!fs.existsSync(f)) throw new HttpError(404, 'no files');
      return [200, fs.readFileSync(f), { 'content-type': 'application/gzip', 'x-content-type-options': 'nosniff' }];
    }],
    ['POST', /^\/api\/machines\/([a-z0-9-]+)\/github$/, async (req, name) => {
      jsonOnly(req);
      if (!byName.has(name)) throw new HttpError(404, 'no such machine');
      if (now() - (mrow(name).last_beat ?? 0) >= ONLINE || !LOGIN_STATES.includes(github.get(name)?.state))
        throw new HttpError(409, 'GitHub login not available');
      if (!loginRequests.has(name)) loginRequests.set(name, { at: now(), sent: false });
      return [200, { requested: true }];
    }],
    // The page's switches, open on the private network.
    // A JSON request only: a plain form post from another page (no preflight) cannot set it.
    ['POST', /^\/api\/machines\/([a-z0-9-]+)\/(on|off)$/, async (req, name, url, which) => {
      jsonOnly(req);
      return [200, setOn(name, which === 'on', url.searchParams.get('now') === '1')];
    }],
    ['GET', /^\/api\/state$/, async (req, _, url) => [200, state(filtersOf(url))]],
  ];

  // Requests under way (#231): a stall names them, and one that took long is said when it ends.
  const flying = new Set();
  const inFlight = () => [...flying].map((f) => `${f.what} (${((performance.now() - f.t0) / 1000).toFixed(1)} s)`);
  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const f = { what: `${req.method} ${url.pathname}`, t0: performance.now() };
    flying.add(f);
    res.on('close', () => {
      flying.delete(f);
      const s = (performance.now() - f.t0) / 1000;
      if (s * 1000 >= slowMs) log(`slow request: ${f.what} → ${res.statusCode} in ${s.toFixed(1)} s`);
    });
    try {
      for (const [method, re, fn] of routes) {
        const m = url.pathname.match(re);
        if (!m || req.method !== method) continue;
        const [first, ...more] = m.slice(1).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
        const [status, body, headers] = await fn(req, first, url, ...more);
        if (method !== 'GET' && !ROUTINE.test(url.pathname)) planned = null; // it may have changed the queue
        if (Buffer.isBuffer(body)) res.writeHead(status, headers).end(body);
        else if (body === null) res.writeHead(status).end();
        else res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
        return;
      }
      throw new HttpError(404, 'not found');
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: e.message }));
    }
  };
  const server = httpServer(handler);
  // A restart fetches again what was being fetched (#240).
  for (const { repo, sha } of db.prepare("SELECT DISTINCT repo, sha FROM jobs WHERE state = 'queued' AND fetching IS NOT NULL").all()) fetchFor(repo, sha);
  const close = async () => {
    closing.abort();
    await Promise.allSettled([...fetches.values(), ...refreshing.values(), sweep]);
    await new Promise((r) => (server.close(() => (db.close(), r())), server.closeAllConnections()));
  };
  return { server, handler, db, tick, alerted: alert.done, inFlight, close };
}

// Run directly: listen on each JOBQ_LISTEN address (default 127.0.0.1:8800); the data in JOBQ_DATA
// (default local/data), the config in JOBQ_CONFIG (default local/config.json; see examples/config.json).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Every line it prints has its time (#231).
  for (const k of ['log', 'error']) {
    const say = console[k].bind(console);
    console[k] = (...a) => say(new Date().toISOString(), ...a);
  }
  // Windows starts a logon task's programs below every other one, so a busy PC stopped the queue for seconds at a
  // time (#441). Normal: beside the others, not before them; its git gets the same.
  if (process.platform === 'win32' && os.getPriority() > 0) os.setPriority(os.constants.priority.PRIORITY_NORMAL);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const data = process.env.JOBQ_DATA ?? path.join(here, 'local/data');
  // Its data holds every token's value (tokens.json) and every job (jobq.db, and the newest pages in its
  // WAL): this user's alone, or the server does not start (#141, #153). It says what it changed.
  try {
    const did = await ownOnly(data, ...['tokens.json', 'alert.txt', 'jobq.db', 'jobq.db-wal', 'jobq.db-shm'].map((f) => path.join(data, f)).filter((f) => fs.existsSync(f)));
    const set = did.filter((d) => d === 'set').length;
    console.log(`data access: ${set ? `set (${set})` : 'kept'}`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  const q = createServer({
    data,
    config: loadConfig(process.env.JOBQ_CONFIG ?? path.join(here, 'local/config.json')),
    keeper: process.env.JOBQ_KEEPER === '1',
  });
  const servers = (process.env.JOBQ_LISTEN ?? '127.0.0.1:8800').split(',').map((a, i) => {
    const [host, port] = a.split(':');
    return { host, port, server: listenOn(i === 0 ? q.server : httpServer(q.handler), Number(port), host) };
  });
  ticker(q.tick, { missing: () => missing(servers) });
  stallWatch({ inFlight: q.inFlight });
}
