#!/usr/bin/env node
// jobq: the agents' side of the one queue. Talks to the server over HTTP;
// the token comes from a file and travels only in a request header.
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cmdProblem, DEFAULT_MAX } from './kinds.mjs';
import { notNow } from './page.mjs';
import { outcome, askedText, waitedText, slotText, gpuText, updatingText, browsersText, diskLow, memoryText, settingsText } from './outcome.mjs';

const URL_ = (process.env.JOBQ_URL ?? 'http://127.0.0.1:8800').replace(/\/$/, '');
const TOKEN_FILE = process.env.JOBQ_TOKEN_FILE ?? path.join(os.homedir(), '.jobq-token');
const POLL = Number(process.env.JOBQ_POLL_MS) || 2000;
// #362: how long a submit tries again when the queue's server is away (a deploy restarts it for seconds).
const SUBMIT_RETRY_MS = Number(process.env.JOBQ_SUBMIT_RETRY_MS ?? 90_000);
const NOT_RUN = 75; // the job was not run: not queued (the queue is down, or refused it), or its commit never came (#240)
const ENDS = ['done', 'failed', 'cancelled', 'no-commit']; // a job's end states

// Which session of an agent asks (#431), hashed: the queue knows a cancel's lane by the jobs it sent before.
// Nothing for a person at a shell.
const session = () => {
  const id = process.env.JOBQ_SESSION || process.env.T3CODE_THREAD_ID || process.env.CLAUDE_CODE_SESSION_ID;
  return id ? crypto.createHash('sha256').update(id).digest('hex').slice(0, 16) : undefined;
};

const HELP = `jobq: one job queue for every machine.

  jobq submit --lane <lane> --kind <kind> [options] -- <command...>
  jobq status                     what runs, what waits, the machines
  jobq log <id> [-f]              a job's log (-f: follow it to the end)
  jobq wait <id>                  follow a job and exit with its exit code
  jobq cancel <id>                a job of your own lane; another lane's only on purpose, with
                                  --lane <its lane>; a landing (kind gate) only by its own lane
  jobq files keep|let-go <id>…    its kept files stay though the server takes old ones away, or no
                                  longer do
  jobq machine on|off <name> [--now]
  jobq machine probe <name> --lane <lane> [submit options] -- <command...>
                                  only to prove a machine's setup (ffmpeg there, a new SDK):
                                  the one job that names its machine; never a lane's check
  jobq install <machine> [--cli] [--dry-run]    this machine's jobq pieces, from jobq.local.json
                                  (--cli: only the agents' jobq command, with its cli entry)
  jobq uninstall <machine> [--cli] [--dry-run]  takes away only what install put there
  jobq init <machine> [--listen host:port] [--budget N] [--dry-run]
                                  one machine as its own server and worker, from nothing (#321);
                                  then jobq install <machine>

Lanes take turns. At each priority the queue takes one job from each lane in turn, so your
Nth waiting job waits N turns. Before queueing many, combine them: one Playwright run with
several files, one build for several checks, -g filters. If they cannot be combined, queue as
many as you need: there is no cap. On every submit the queue says when the job should start
and finish, so you see the cost at once.

A job states what it needs and its limits, never a machine (#68). The queue knows which
machines have what (--needs) and places the job; it is never pinned.
A red on one machine only is a bug to fix, not to dodge: no --needs or --os to keep a job away
from a machine.

Estimating: every submit gives --cores and --minutes, your own estimate; once the job's family
(its steps' tools and targets) has 3 to 5 recorded runs, history replaces the minutes, and
lowers the cores when its runs peaked under your ask. It never raises them: what you ask for
is the most the job holds. Its row says so when most runs used all of it.
  --cores: the most threads it keeps busy at its peak (a 4-worker Playwright run: about 4-6;
           a dotnet build: 4-8; one vp test file: 1-2)
  --minutes: a clean run on a reference machine; slower machines are scaled
  Unsure? Round up: a low --cores is also the job's cap (it runs slower), a high one only waits.

Push first. The job runs that commit (default: HEAD of this folder), never your working tree;
a WIP commit is fine.
From any folder of any repo: push, then jobq submit. The repo is this folder's origin, the commit its HEAD.
The queue places and runs it on a machine with what it needs: nothing runs in this folder, and there is no lane command.

submit options:
  --lane <name>          your lane (or JOBQ_LANE)                              required
  --kind <kind>          check, unit, spec, build, measure, gate, mobile       required
  --os <os>              any, linux, mac, windows                              default any
                         only for a case about that OS itself (a bug only on the Mac)
  --needs <a,b>          browser, webkit, dotnet, xcode, android-sdk, gpu, gh-push, secrets:<name>
  --prefers gpu          a GPU when a machine can start it now with one, else at once without (never
                         waits for one; at high or top priority, only where it ends no later); the run
                         gets JOBQ_GPU=1 or 0
  --gpu-pages <n>        with --prefers gpu or --needs gpu: the browser pages it draws at once (your estimate)
  --priority <p>         top, high, normal, background                         default normal
  --key <key>            a newer job with the same key cancels this one (use your branch)
  --exclusive            a limit: a whole machine, placed by its needs; it drains for it (only
                         jobs that end before it start there), then runs nothing else until it
                         ends (needs --max)
  --cores <n>            required: your estimate of its peak cores, the most it holds; history may lower it
  --minutes <n>          required: your estimate of its minutes; history replaces it
  --max <minutes>        stop it after that long (default: ${DEFAULT_MAX / 60} h)
  --keep <glob>          files to bring back (repeat it); with --out they land there
  --repo <owner/repo>    default: this folder's origin
  --sha <sha>            default: HEAD
  --wip                  the working tree as it is, without a commit or push of yours: a throwaway
                         commit on HEAD, pushed to its own ref on origin until the queue has it;
                         it names the new files it sends, and refuses ones that look like secrets
  --wip-all              --wip, secret-looking new files (.env*, *.pem, *.key, id_*, credentials*) too
  --after <id>           start only once job <id> is done (exit 0); if it fails or is
                         cancelled, this one is cancelled too. For a job that needs the first's
                         result: a test after its build
  --after-end <id>       start once job <id> has ended, whatever its result: green, red or
                         cancelled. For a job that only wants its turn: the next landing gate
                         behind the one that runs. If a newer job with its key replaces <id>, it
                         waits for that one. Both options keep a place in the plan meanwhile
  --same-machine <id>    run where job <id> runs or ran (a benchmark pair, a build and its test);
                         $JOBQ_PAIR is a folder both see
                         (kept while a job of the pair waits): files the first leaves there
  --id-file <file>       write the job's id there once it is queued (for a script that
                         follows the first job with --wait and submits its follower)
  --wait                 follow the log and exit with the job's exit code
  --out <dir>            with --wait: where the kept files go

Exit codes: once the job is queued, --wait exits only with the job's own code (143: cancelled or
superseded; ${NOT_RUN}: its commit never came from GitHub, no-commit), so a 2 then came from the job. Before
that, jobq's own: ${NOT_RUN} not queued (the queue did not answer for 90 s, or it refused the job); 2 a wrong
command line.`;

// Thrown, not process.exit(): exiting while fetch still closes a socket crashes node on Windows.
class Exit extends Error {
  constructor(msg, code) {
    super(msg);
    this.code = code;
  }
}
const die = (msg, code = 2) => {
  throw new Exit(msg, code);
};

function token() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t) return t;
  } catch {}
  die(`no token in ${TOKEN_FILE}`, NOT_RUN);
}

async function api(method, p, { body, auth = false, raw = false } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (auth) headers['x-jobq-token'] = token();
  let r;
  try {
    r = await fetch(URL_ + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  } catch (e) {
    // Up but not answering in time (#231) is not down: what was asked may still happen.
    const why = e.name === 'TimeoutError'
      ? `the queue at ${URL_} did not answer in 60 s: this is not known to be done (a submit may not be queued; jobq status shows it). Submit again with the same --key, which replaces a copy.`
      : `the queue at ${URL_} does not answer (${e.cause?.code ?? e.name}): is its server running? There is no fallback; try again when it is up.`;
    const err = new Error(why);
    err.down = e.name === 'TimeoutError' ? 'in 60 s' : e.cause?.code ?? e.name;
    throw err;
  }
  if (raw) return r;
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  if (!r.ok) {
    const err = new Error(json?.error ?? `${r.status} ${text.slice(0, 200)}`);
    err.status = r.status;
    throw err;
  }
  return json;
}

// --flag value / --flag=value / --bool; everything after -- is the command. Unknown flags exit 2.
function parse(argv, bools, values = []) {
  const opts = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      opts['--'] = argv.slice(i + 1);
      break;
    }
    if (!a.startsWith('--')) {
      rest.push(a);
      continue;
    }
    const [k, v] = a.slice(2).split(/=(.*)/s, 2);
    if (!bools.includes(k) && !values.includes(k)) die(`no option --${k}; see jobq help`);
    if (bools.includes(k)) opts[k] = true;
    else {
      const val = v ?? argv[++i];
      if (val === undefined) die(`--${k} needs a value`);
      opts[k] = k === 'keep' ? [...(opts.keep ?? []), val] : val;
    }
  }
  return { opts, rest };
}

// One argument is a shell command as it is; several are quoted and joined.
export function commandOf(args) {
  if (args.length === 1) return args[0];
  return args.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

// owner/repo from a GitHub remote URL.
export function repoOf(url) {
  const m = url.trim().match(/github\.com[:/]([\w.-]+)\/([\w.-]+?)(\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

const git = (...args) => {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
};
const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 5);
const mins = (ms) => {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
};
// A worker on another jobq than the server (#297): which, and for how long.
const short = (sha) => (sha === 'unknown' ? sha : sha.slice(0, 7));
const staleText = (m, s) => (m.jobqSince != null ? `  runs jobq ${short(m.jobq)}, not the server's ${short(s.jobq)}, for ${mins(s.now - m.jobqSince)}${m.updating ? `, ${updatingText(m.updating, s.now)}` : ''}` : '');
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
// A history source ends in ", recorded" or ", old" (#69): which runs priced it; the words do not say.
const why = (p, kind) =>
  ({
    history: `from ${p.runs} runs like it`,
    'history, like jobs': `from ${p.runs} runs of similar jobs`,
    scaled: `from ${p.runs} runs on another machine`,
    'scaled, like jobs': `from ${p.runs} runs of similar jobs on another machine`,
    steps: `from the runs of its steps`,
    estimate: 'your --minutes estimate',
    default: `a default for ${kind}: give --minutes`,
  })[p.source?.split(' × ')[0].replace(/, (recorded|old)$/, '')]?.concat(p.source.includes(' × ') ? ` × ${p.source.split(' × ')[1]}` : '') ?? p.source;

export function describe(r, j, now = Date.now()) {
  const lines = [];
  const turn = r.ahead === 0 ? 'your only waiting job' : `your ${ordinal(r.ahead + 1)} waiting job (lanes take turns: ${r.ahead} of yours go first)`;
  lines.push(`job ${r.id} queued: ${j.kind} for lane ${j.lane}, ${j.priority ?? 'normal'} priority; ${turn}`);
  if (r.superseded?.length) lines.push(`replaces ${r.superseded.map((x) => `#${x}`).join(', ')} (same key)`);
  const pair = [j.after != null && `starts once #${j.after} is done`, j.afterEnd != null && `starts once #${j.afterEnd} has ended, whatever its result`, j.same != null && `on the machine #${j.same} runs on`].filter(Boolean);
  if (pair.length) lines.push(`pair: ${pair.join(', ')}`);
  const p = r.place;
  if (p && p.machine)
    lines.push(`expected: starts ~${hhmm(p.start)} (${p.start <= now + 30_000 ? 'now' : `in ${mins(p.start - now)}`}) on the ${p.machine}${gpuText(p) ? `, ${gpuText(p)}` : ''}, done ~${hhmm(p.shownEnd)} (${mins(p.ms)}, ${why(p, j.kind)})`);
  else if (p) lines.push(`not planned yet: ${p.reason}`);
  lines.push(`follow: jobq log ${r.id} -f   stop: jobq cancel ${r.id}`);
  return lines.join('\n');
}

const MACHINE_GONE = '--machine is gone (#68): a job states what it needs (--needs) and its limits (--cores, --minutes, --max), never a machine; a red on one machine only is a bug to fix, not to dodge; a setup proof is jobq machine probe; see jobq help';

// probe: the machine a setup proof names (jobq machine probe; #68).
// #321 --wip: the working tree as it is (tracked changes, staged or not, and new files git does not
// ignore) as a throwaway commit on HEAD, built in an index of its own so the user's index, branch and
// files stay as they were; a clean tree is HEAD itself. Pushed to a ref of its own on origin, which
// drop() deletes. Its new files (untracked, not ignored) go to origin too: it names them, and refuses
// any that looks like a secret unless all (--wip-all).
const SECRET_LIKE = /^(\.env(\..*)?|.*\.(pem|key)|id_.*|credentials.*)$/i;
function pushWip(all) {
  const top = git('rev-parse', '--show-toplevel');
  const head = top && git('rev-parse', 'HEAD');
  if (!head) die('--wip: this folder is not a git checkout with a commit');
  const idx = path.join(os.tmpdir(), `jobq-wip-${process.pid}-${crypto.randomBytes(4).toString('hex')}.idx`);
  const run = (args, env = {}) => {
    const r = spawnSync('git', ['-C', top, ...args], { encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: idx, ...env } });
    if (r.status !== 0) die(`--wip: git ${args[0]}: ${(r.stderr || r.error?.message || '').trim().split('\n').pop()}`, 1);
    return r.stdout.trim();
  };
  let sha = head;
  try {
    // From a copy of the user's index, whose file stats spare git hashing every file again.
    const own = path.resolve(top, git('-C', top, 'rev-parse', '--git-path', 'index') ?? '');
    if (fs.existsSync(own)) fs.copyFileSync(own, idx);
    else run(['read-tree', 'HEAD']);
    const fresh = run(['ls-files', '-z', '--others', '--exclude-standard']).split('\0').filter(Boolean);
    const secret = fresh.filter((f) => SECRET_LIKE.test(path.posix.basename(f)));
    if (secret.length && !all) die(`--wip: these new files look like secrets, and would go to origin: ${secret.join(', ')}. Add them to .gitignore, or send them with --wip-all`);
    if (fresh.length) process.stderr.write(`jobq: --wip: new files it sends to origin: ${fresh.join(', ')}\n`);
    run(['add', '-A']);
    const tree = run(['write-tree']);
    const who = { GIT_AUTHOR_NAME: 'jobq --wip', GIT_AUTHOR_EMAIL: 'jobq@wip.invalid', GIT_COMMITTER_NAME: 'jobq --wip', GIT_COMMITTER_EMAIL: 'jobq@wip.invalid' };
    if (tree !== run(['rev-parse', 'HEAD^{tree}'])) sha = run(['commit-tree', tree, '-p', head, '-m', `jobq --wip: the working tree on ${head.slice(0, 9)}`], who);
  } finally {
    fs.rmSync(idx, { force: true });
  }
  const ref = `refs/jobq/wip/${sha.slice(0, 12)}-${crypto.randomBytes(3).toString('hex')}`;
  run(['push', '--quiet', 'origin', `${sha}:${ref}`]);
  return {
    sha,
    drop: () => {
      const r = spawnSync('git', ['-C', top, 'push', '--quiet', 'origin', '--delete', ref], { encoding: 'utf8' });
      if (r.status !== 0) process.stderr.write(`jobq: note: ${ref} stays on origin (${(r.stderr || '').trim().split('\n').pop()}): git push origin --delete ${ref}\n`);
    },
  };
}

async function submit(argv, probe = null) {
  const { opts } = parse(argv, ['wait', 'exclusive', 'wip', 'wip-all'], ['lane', 'kind', 'os', 'needs', 'prefers', 'gpu-pages', 'priority', 'key', 'machine', 'cores', 'minutes', 'max', 'keep', 'repo', 'sha', 'out', 'after', 'after-end', 'same-machine', 'id-file']);
  const cmd = opts['--'] ?? [];
  if (!cmd.length) die('give the command after --');
  const lane = opts.lane ?? process.env.JOBQ_LANE;
  if (!lane) die('--lane is required (or JOBQ_LANE)');
  if (opts.machine !== undefined) die(MACHINE_GONE);
  if (probe && (opts['same-machine'] !== undefined || opts.exclusive)) die('machine probe: its machine is named: not with --same-machine or --exclusive');
  if (probe) opts.kind ??= 'check';
  if (!opts.kind) die('--kind is required');
  const repo = opts.repo ?? repoOf(git('remote', 'get-url', 'origin') ?? '');
  if (!repo) die('no --repo, and this folder has no GitHub origin');
  if (opts['wip-all']) opts.wip = true;
  if (opts.wip && opts.sha) die('--wip makes its own commit: not with --sha');
  if (opts.wip && opts.repo && repoOf(git('remote', 'get-url', 'origin') ?? '') && opts.repo !== repoOf(git('remote', 'get-url', 'origin'))) die("--wip pushes to this folder's origin: --repo must be it");
  let sha = opts.sha ? git('rev-parse', '--verify', `${opts.sha}^{commit}`) ?? opts.sha : git('rev-parse', 'HEAD');
  if (!sha) die('no --sha, and this folder is not a git checkout');
  if (!opts.sha && !opts.wip && git('status', '--porcelain', '--untracked-files=no')) process.stderr.write('jobq: note: you have uncommitted changes; the job runs the commit, without them\n');
  const num = (k) => {
    if (opts[k] === undefined) return undefined;
    const n = Number(opts[k]);
    if (!Number.isFinite(n)) die(`--${k} needs a number`);
    return n;
  };
  const idOf = (k) => {
    if (opts[k] === undefined) return undefined;
    if (!/^[1-9]\d*$/.test(opts[k])) die(`--${k} needs a job id`);
    return Number(opts[k]);
  };
  const why = cmdProblem(commandOf(cmd));
  if (why) die(why);
  if (!(num('cores') > 0 && num('minutes') > 0)) die("--cores and --minutes are required: your own estimate of the job's peak cores and its minutes (once there is some, history replaces the minutes and may lower the cores); see Estimating in jobq help");
  const wip = opts.wip ? pushWip(opts['wip-all']) : null;
  if (wip) sha = wip.sha;
  const body = {
    lane, kind: opts.kind, repo, sha, cmd: commandOf(cmd), os: opts.os, priority: opts.priority, key: opts.key,
    exclusive: opts.exclusive || undefined, needs: opts.needs ? opts.needs.split(',').filter(Boolean) : undefined,
    prefers: opts.prefers ? opts.prefers.split(',').filter(Boolean) : undefined, gpuPages: num('gpu-pages'),
    cores: num('cores'), minutes: num('minutes'), max: num('max'), keep: opts.keep, after: idOf('after'), afterEnd: idOf('after-end'), same: idOf('same-machine'), session: session(),
  };
  // #362: a server that is away is asked again for SUBMIT_RETRY_MS, said once: always when it refused
  // the connection (the submit never got there); after a reset or a timeout only with a key, whose
  // retry replaces a copy that did get there (supersede), so a job is never queued twice.
  let r;
  const until = Date.now() + SUBMIT_RETRY_MS;
  for (let told = false; ; told = true) {
    try {
      r = await api('POST', probe ? `/api/machines/${encodeURIComponent(probe)}/probe` : '/api/jobs', { body, auth: true });
      break;
    } catch (e) {
      const again = e.down && (e.down === 'ECONNREFUSED' || body.key) && Date.now() < until;
      if (!again) {
        wip?.drop();
        die(told ? `${e.message} (tried for ${SUBMIT_RETRY_MS / 1000} s)` : e.message, NOT_RUN);
      }
      if (!told) process.stderr.write(`jobq: the queue at ${URL_} did not answer (${e.down}); trying the submit again for up to ${SUBMIT_RETRY_MS / 1000} s\n`);
      await sleep(Math.min(POLL, Math.max(0, until - Date.now())));
    }
  }
  // The ref only carries the commit to the queue: gone once its mirror has it (or never will).
  if (wip) {
    if (r.fetching) while ((await patient(r.id, () => api('GET', `/api/jobs/${r.id}`))).fetching != null) await sleep(POLL);
    wip.drop();
  }
  if (opts['id-file']) {
    fs.writeFileSync(opts['id-file'] + '.tmp', `${r.id}\n`);
    fs.renameSync(opts['id-file'] + '.tmp', opts['id-file']); // whole or not there
  }
  console.log(describe(r, body));
  if (opts.wait) return follow(r.id, { out: opts.out });
  return 0;
}

// fn() until the queue answers it, saying once that it is away. A 404 means there is no such job.
async function patient(id, fn) {
  let told = false;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof Exit) throw e;
      if (e.status === 404) die(`no job ${id}`, 1);
      // #359: a waiter only waits longer: the job runs on wherever it is, whatever the queue's server does.
      const why = e.down ? `the queue at ${URL_} did not answer (${e.down}); still waiting for job ${id}, which runs on regardless: asking again every ${(POLL * 5) / 1000} s` : `${e.message} Still waiting for job ${id}.`;
      if (!told) process.stderr.write(`jobq: ${why}\n`);
      told = true;
      await sleep(POLL * 5);
    }
  }
}

// One page of a job's log from a byte offset: { body, size (the offset after it), state, attempt }.
async function logPage(id, from, attempt) {
  const r = await api('GET', `/api/jobs/${id}/log?from=${from}${attempt != null ? `&attempt=${attempt}` : ''}`, { raw: true });
  if (!r.ok) await r.body?.cancel(); // an unread body holds the socket, and node, for seconds
  if (r.status === 404) die(`no job ${id}`, 1);
  if (!r.ok) throw new Error(`the queue answered ${r.status} for the log.`);
  const body = Buffer.from(await r.arrayBuffer());
  return { body, size: Number(r.headers.get('x-jobq-size')) || from + body.length, state: r.headers.get('x-jobq-state'), attempt: r.headers.get('x-jobq-attempt') };
}

// Prints the log as it grows; returns the job's exit code once it has ended. Every call is retried
// until the queue answers: a job outlives a restart of the queue's server.
async function follow(id, { out } = {}) {
  let from = 0;
  let attempt = null;
  for (;;) {
    const page = await patient(id, () => logPage(id, from, attempt));
    if (page.body.length) {
      // The text is from this page's attempt: follow that one, or a new attempt that starts before
      // the next call is read at the old one's offset (#14).
      if (attempt === null && page.attempt) attempt = Number(page.attempt);
      process.stdout.write(page.body);
      from = page.size;
      continue; // more may be there already
    }
    const j = await patient(id, () => api('GET', `/api/jobs/${id}`));
    if (attempt === null) { if (j.attempt > 0) attempt = j.attempt; } // attempt 0: still queued, not run yet
    else if (j.attempt !== attempt) {
      process.stderr.write(`\njobq: job ${id} runs again (attempt ${j.attempt}${j.reason ? `, after: ${j.reason}` : ''})\n`);
      attempt = j.attempt;
      from = 0;
      continue;
    }
    if (ENDS.includes(page.state ?? j.state) && ENDS.includes(j.state)) {
      const took = j.started && j.ended ? `, ${mins(j.ended - j.started)}` : '';
      process.stderr.write(`jobq: job ${id} ${j.state}${j.machine ? ` on the ${j.machine}` : ''}${took}, exit ${j.exit ?? '-'}${j.reason ? ` (${j.reason})` : ''}\n`);
      if (out && j.files) await fetchFiles(id, out);
      if (j.state === 'cancelled') return 143;
      return Number.isInteger(j.exit) ? j.exit : 1;
    }
    await sleep(POLL);
  }
}

async function fetchFiles(id, out) {
  const tgz = await patient(id, async () => {
    const r = await api('GET', `/api/jobs/${id}/files`, { raw: true });
    if (!r.ok) await r.body?.cancel();
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`the queue answered ${r.status} for the kept files.`);
    return Buffer.from(await r.arrayBuffer());
  });
  if (!tgz) return process.stderr.write(`jobq: no kept files for job ${id}\n`);
  fs.mkdirSync(out, { recursive: true });
  const f = path.join(out, `job-${id}.tar.gz`);
  fs.writeFileSync(f, tgz);
  // A name relative to out: Git's GNU tar (first on a PC's PATH) reads C:\... as a remote host.
  const x = spawnSync('tar', ['-xzf', path.basename(f)], { cwd: out, stdio: 'inherit' });
  if (x.status === 0) fs.rmSync(f, { force: true }); // else it stays: the only copy here
  process.stderr.write(x.status === 0 ? `jobq: kept files in ${out}\n` : `jobq: kept files saved as ${f} (tar could not unpack them)\n`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// #370: the machine a running job beat, by that one's end; one that would have ended sooner, with what decided.
const AHEAD = { priority: 'higher priority', front: 'moved to the front', turn: 'lane turns', lastStart: 'lane turns', submitted: 'submitted earlier' };
const SOONER = { gpu: 'GPU here', overbook: 'overbook here', holdsBack: 'kept for jobs only it runs' };
const beatWords = (b) => (b.sooner ? `${b.machine} ~${hhmm(b.end)} was sooner (${SOONER[b.sooner] ?? b.sooner}${b.slack ? `, within ${b.slack}×` : ''})` : `beat ${b.machine} ~${hhmm(b.end)}`);

// #416: a time from the submitter's --minutes because the shell fills in what a Playwright run tests.
const unreadText = (source) => (/ filters unread$/.test(source ?? '') ? '  time: its --minutes, its Playwright filters unread' : '');

async function status() {
  const s = await api('GET', '/api/state');
  const now = s.now;
  console.log('MACHINES');
  if (s.notThere) console.log(`  not on ${s.notThere.addresses.join(', ')} since ${hhmm(s.notThere.since)}: machines and people who come by it are cut off`);
  // #316: what a stated minute means, and each machine's pace in it.
  if (s.paceRef) console.log(`  pace reference: ${s.paceRef.machine}, a stated minute = ${s.paceRef.scale} × its time${s.paceRef.was ? ` (was ${s.paceRef.was}: ${s.paceRef.why})` : ''}`);
  const paceWord = (p) => (p ? `  pace ${p.pace}${p.from === 'reference' ? ' (reference)' : p.from === 'seed' ? ' (configured)' : p.from === 'old setup' ? ` (old setup until 3 keys, ${p.now} now)` : ''}` : '');
  for (const m of s.machines) {
    const v = m.vitals ?? {};
    const temps = [v.cpuTemp != null ? `CPU ${v.cpuTemp}°C` : '', v.gpuTemp != null ? `GPU ${v.gpuTemp}°C` : ''].filter(Boolean).join(' ');
    console.log(`  ${m.name.padEnd(8)} ${m.on ? 'on ' : 'off'} ${m.online ? 'online ' : 'silent '} ${m.busy ?? '-'} of ${m.budget} busy ${temps}${m.pushFailing ? '  pushes failing: left out for now' : ''}${m.setsOverlap ? '  CPU sets overlap' : ''}${m.shortUntil ? `  ${memoryText(hhmm(m.shortUntil))}` : ''}${settingsText(m, s.machines) && `  ${settingsText(m, s.machines)}`}${diskLow(v) ? `  disk low: ${v.diskFreeGB} GB free` : ''}${browsersText(v) && `  ${browsersText(v)}`}${staleText(m, s)}${paceWord(m.pace)}`);
    // What the config takes away from it, with the reason it gives; on a chip the config names, also why it
    // has no browser: not seen to draw there (#401).
    for (const c of m.caps ?? []) if (/^never, by config: /.test(c.why) || (m.drawsOn && c.name === 'browser' && !c.ok)) console.log(`${' '.repeat(11)}no ${c.name}: ${c.why.replace(/^never, by config: /, '')}`);
  }
  console.log('RUNNING');
  for (const j of s.running) {
    // A lost job's clock stops when its machine went silent (#65).
    const time = (j.silentSince != null ? `silent since ${hhmm(j.silentSince)} (ran ${mins(j.silentSince - j.started)} of ~${mins(j.est_ms)})` : `${mins(now - j.started)} of ~${mins(j.est_ms)}`)
      + (j.noCpuSince != null ? ` · no CPU for ${mins(now - j.noCpuSince)}` : '') // near idle past its window (#156)
      + (j.over ? ' · ended, sending its files' : '') // it holds no core any more
      + (j.left?.n != null ? ` · ${j.left.text ? `${j.left.text}, ` : ''}${j.left.n} left` : '') // what it says is left (#341)
      + (waitedText(j) ? ` · ${waitedText(j)}` : '') // its CPU wait (#260, #299)
      + (askedText(j) ? ` · ${askedText(j)}` : '') // more would be used (#396)
      + (j.fills ? ` · fits before #${j.fills.id}` : '') // in the drain for an exclusive job (#385)
      + (j.beat ? ` · ${beatWords(j.beat)}` : ''); // the machine it beat, as its page row says (#370)
    console.log(`  #${j.id} ${j.state.padEnd(9)} ${j.kind.padEnd(7)} ${j.lane.padEnd(10)} on ${j.machine ?? '-'}${j.cpus ? ` (CPUs ${j.cpus})` : ''}${slotText(j) ? `, ${slotText(j)}` : ''}, ${time}${unreadText(j.time_source)}  ${j.cmd.slice(0, 70)}`);
  }
  console.log('WAITING (in planned order)');
  const order = [...s.queued].sort((a, b) => (a.place?.start ?? Infinity) - (b.place?.start ?? Infinity));
  for (const j of order) {
    const p = j.place;
    const pair = [j.after != null && `after #${j.after}${j.after_end ? ' ends, whatever its result' : ''}`, j.same != null && `with #${j.same}`].filter(Boolean).join(', ');
    // #379: the jobs planned first on its machine, and why, in short.
    const ah = p?.why?.find((w) => w.kind === 'ahead');
    const behind = ah ? `behind ${ah.ids.map((id) => '#' + id).join(', ')}${AHEAD[ah.by] ? ` (${AHEAD[ah.by]})` : ''}` : '';
    const where = (p?.machine ? `${p.machine} ~${hhmm(p.start)}–${hhmm(p.shownEnd)}` : p?.reason ?? '-') + (behind ? `  ${behind}` : '') + (pair ? `  ${pair}` : '');
    const not = notNow(p); // the page row's words: its machine's limit, and one that would be sooner but was turned down
    console.log(`  #${j.id} ${j.priority.padEnd(10)} ${j.kind.padEnd(7)} ${j.lane.padEnd(10)} ${where}${not ? `  not now: ${not}` : ''}${unreadText(p?.source)}  ${j.cmd.slice(0, 60)}`);
  }
  console.log('LAST ENDED');
  // What each came to, as the page's history says it (#202, outcome.mjs).
  for (const j of s.recent.slice(0, 10)) {
    const also = [waitedText(j), slotText(j)].filter(Boolean).join(', ');
    console.log(`  #${j.id} ${outcome(j).text.padEnd(12)} ${j.lane.padEnd(10)} ${j.machine ?? '-'}${also ? ` (${also})` : ''}  ${j.cmd.slice(0, 60)}`);
  }
  return 0;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case 'submit':
        return await submit(rest);
      case 'status':
        parse(rest, []);
        return await status();
      case 'log': {
        const id = Number(rest.find((x) => /^\d+$/.test(x)));
        if (!Number.isInteger(id)) die('jobq log <id> [-f]');
        for (const x of rest) if (x !== '-f' && !/^\d+$/.test(x)) die(`no option ${x}; see jobq help`);
        if (rest.includes('-f')) return (await follow(id), 0);
        // A page is at most 4 MB: page to the end, on the attempt the first page was from.
        for (let from = 0, attempt = null; ; ) {
          const page = await logPage(id, from, attempt);
          if (!page.body.length) return 0;
          process.stdout.write(page.body);
          [from, attempt] = [page.size, page.attempt];
        }
      }
      case 'wait': {
        const id = Number(rest.find((x) => /^\d+$/.test(x)));
        if (!Number.isInteger(id)) die('jobq wait <id> [--out <dir>]');
        return await follow(id, { out: parse(rest, [], ['out']).opts.out });
      }
      case 'cancel': {
        const { opts, rest: [n] } = parse(rest, [], ['lane']);
        const id = Number(n);
        if (!Number.isInteger(id)) die('jobq cancel <id> [--lane <its lane, when it is not yours>]');
        const r = await api('POST', `/api/jobs/${id}/cancel`, { auth: true, body: { from: process.env.JOBQ_LANE || undefined, session: session(), lane: opts.lane } });
        console.log(`job ${id}: ${r.state}`);
        return 0;
      }
      case 'files': {
        const [what, ...ids] = rest;
        if (!['keep', 'let-go'].includes(what) || !ids.length || !ids.every((x) => /^\d+$/.test(x))) die('jobq files keep|let-go <id>…');
        for (const id of ids) {
          await api('POST', `/api/jobs/${id}/files`, { auth: true, body: { keep: what === 'keep' } });
          console.log(`job ${id}: its kept files ${what === 'keep' ? 'stay' : 'go when their time is over'}`);
        }
        return 0;
      }
      case 'machine': {
        if (rest[0] === 'probe') {
          if (!rest[1] || rest[1].startsWith('-')) die('jobq machine probe <name> --lane <lane> [submit options] -- <command...>');
          return await submit(rest.slice(2), rest[1]);
        }
        const [which, name] = parse(rest, ['now']).rest;
        if (!['on', 'off'].includes(which) || !name) die('jobq machine on|off <name> [--now], or jobq machine probe <name> …');
        const r = await api('POST', `/api/machines/${encodeURIComponent(name)}/${which}${rest.includes('--now') ? '?now=1' : ''}`);
        console.log(`${r.name}: ${r.on ? 'on' : rest.includes('--now') ? `off (what ran there goes back in the queue; ${r.keeps} finish)` : 'off (what runs there finishes)'}`);
        return 0;
      }
      case 'install':
      case 'uninstall':
        return (await import('./install.mjs')).main(cmd, rest);
      case 'init':
        return (await import('./init.mjs')).main(rest);
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        console.log(HELP);
        return 0;
      default:
        die(`no command "${cmd}"; see jobq help`);
    }
  } catch (e) {
    process.stderr.write(`jobq: ${e.message}\n`);
    return e instanceof Exit ? e.code : e.down ? NOT_RUN : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => (process.exitCode = code ?? 0));
}
