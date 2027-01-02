// Per-step timing from the run's own shell (#69 step 4). The command's bash traces itself (xtrace)
// into io/trace: each simple command with its start time, subshell depth, the exit of the command
// before it, and whether the main shell runs it (a pipeline's elements are its own processes). The
// worker reduces that to a few masked step records; raw command text never leaves the machine. No
// marker in a job, no DEBUG trap: xtrace is the shell's own, and PS4 reads $? without changing it.
import fs from 'node:fs';
import { stepKeys, planKeys, toolOf, tokens, bareKey } from './plan.mjs';
import { finder } from './mask.mjs';

export const TRACE_READ_MAX = 32 << 20; // a loop may trace millions of lines: read this much, no more
export const STEPS_MAX = 128;
export const KEY_MAX = 300; // so a list is at most ~40 KB
export const UNNAMED = '?'; // a step the submitted command does not name: its time, no text of it
const NAMED_MAX = 4096; // line texts whose key is kept: a loop's repeat, never a whole trace
// The trace's fd: high, off the low ones a job opens itself (`exec 10>`), below bash's own 255.
export const TRACE_FD = 249;

// cmd.sh's BASH_ENV: sourced by the command's own bash before it runs, by no shell it starts (it
// unsets itself, and puts back a BASH_ENV the job had). xtrace goes to the fd run.sh opened; with
// none open (the file could not be made) the command runs untraced, never with its trace on stderr.
export const traceScript = () => [
  '# jobq trace (#69): sourced by the command\'s own bash only',
  'if [ -n "${JOBQ_BASH_ENV-}" ]; then export BASH_ENV="$JOBQ_BASH_ENV"; . "$BASH_ENV"; else unset BASH_ENV; fi',
  'unset JOBQ_BASH_ENV',
  'if [ -z "${JOBQ_TRACE_FD-}" ] || ! { : >&"$JOBQ_TRACE_FD"; } 2>/dev/null; then unset JOBQ_TRACE_FD; return 0; fi',
  'printf \'#jobq-trace v1 %s %s.%s\\n\' "$EPOCHREALTIME" "${BASH_VERSINFO[0]}" "${BASH_VERSINFO[1]}" >&"$JOBQ_TRACE_FD"',
  'BASH_XTRACEFD=$JOBQ_TRACE_FD',
  'PS4=\'+${EPOCHREALTIME} ${BASH_SUBSHELL} $? $(( BASHPID == $$ )) \'',
  'export -n PS4 BASH_XTRACEFD',
  'unset JOBQ_TRACE_FD',
  'set -x',
].join('\n') + '\n';

// A command that turns on its own trace keeps it in its log: it is not traced, and says so.
export const SELF_TRACED = 'the command turns on its own trace (set -x)';
// set's own options (-euo pipefail, +e) up to one with x (-x, -euxo, -e -x) or -o xtrace (-eo xtrace).
export const selfTraced = (cmd) => /(^|[\s;&|(])set(\s+([-+][A-Za-z]*o\s+\w+|[-+][A-Za-z]+))*?\s+(-[A-Za-z]*x[A-Za-z]*|-[A-Za-z]*o\s+xtrace)(?=$|[\s;&|)])/m.test(cmd);
export const noTrace = (why) => `#jobq-trace v1 none ${why}\n`;

// The trace file's cap while the job runs (#190): what passes it is read and thrown away. Room is left
// for the cap's mark and the end record, so the worker's read (TRACE_READ_MAX) reaches them.
export const TRACE_CAP = TRACE_READ_MAX - 4096;

// run.sh's lines around the command: traced on bash 5 (EPOCHREALTIME), else run as it was, with a
// header that says why there are no steps. The fd (TRACE_FD) closes before the kept files are copied;
// a file that cannot be made says so on no stream of the job's (trace.sh then runs it untraced).
// #190: the fd is a pipe to a reader that writes the first `cap` bytes to the file and throws the rest
// away, so the job never waits on it. The end record goes in once the reader has ended (every holder
// of the fd has closed it), waited for 5 s at most: a process the job left behind may hold the fd,
// and then the trace has no end record (its last step reads as truncated).
// #232: the reader is not forked in a redirected group: bash keeps the run's stderr in a spare fd for
// the group, and the reader would hold it open as long as anything holds the trace fd.
export function traceLines({ cmd, file, init, cap = TRACE_CAP }) {
  return [
    'if [ "${BASH_VERSINFO[0]}" -lt 5 ]; then',
    `  printf '#jobq-trace v1 none bash %s.%s has no EPOCHREALTIME\\n' "\${BASH_VERSINFO[0]}" "\${BASH_VERSINFO[1]}" > ${file}`,
    `  "$BASH" ${cmd}`,
    '  rc=$?',
    'else',
    '  trace_pid=',
    `  : 2>/dev/null > ${file} && exec ${TRACE_FD}> >(exec > /dev/null 2>&1; head -c ${cap} > ${file}; exec cat) && trace_pid=$!`,
    `  JOBQ_TRACE_FD=${TRACE_FD} JOBQ_BASH_ENV="\${BASH_ENV-}" BASH_ENV=${init} "$BASH" ${cmd}`,
    '  rc=$?',
    `  exec ${TRACE_FD}>&-`,
    // 5 s by the clock (#232): fifty rounds of kill and sleep took 13-20 s on Git Bash.
    '  if [ -n "$trace_pid" ]; then trace_end=$((${EPOCHREALTIME/[.,]/} + 5000000)); while kill -0 "$trace_pid" 2>/dev/null && ((${EPOCHREALTIME/[.,]/} < trace_end)); do sleep 0.1; done; fi',
    '  if [ -n "$trace_pid" ] && ! kill -0 "$trace_pid" 2>/dev/null; then',
    `    { [ "$(wc -c < ${file})" -ge ${cap} ] && printf '\\n#jobq-cut\\n'; printf '#jobq-end %s %s\\n' "$EPOCHREALTIME" "$rc"; } >> ${file} 2>/dev/null`,
    '  fi',
    'fi',
  ];
}

const LINE = /^(\++)(\d+[.,]\d+) (\d+) (\d+) ([01]) (.*)$/;
const time = (s) => Number(s.replace(',', '.')); // EPOCHREALTIME takes the locale's decimal mark

// A secret as it is and as xtrace quotes it ('…'\''…'); one that spans lines, each line of it.
function masker(secrets) {
  const lines = secrets.filter((s) => typeof s === 'string').flatMap((s) => s.split(/\r?\n/)).filter((s) => s.length >= 8);
  const forms = [...new Set(lines.flatMap((s) => [s, s.replace(/'/g, `'\\''`)]))].sort((a, b) => b.length - a.length);
  if (!forms.length) return (k) => k;
  const find = finder(forms); // the longest first (mask.mjs)
  return (k) => find.replace(k, '[secret]');
}

// What a traced step is called: only text the submitter wrote, never the shell's expansion of it (a
// secret the job loaded itself, in a word or a path): a key the planner takes from the submitted
// command, else that key's tool, else its first word as the command writes it, else UNNAMED.
function namer(cmd) {
  // Each key also without its env (#69): xtrace prints the env on lines of its own, never the step's.
  const keys = new Set(planKeys(cmd).flatMap((k) => [k, bareKey(k)]));
  const tools = new Set([...keys].map(toolOf));
  const words = new Set(tokens(cmd));
  return (key) => {
    if (keys.has(key)) return key;
    const tool = toolOf(key);
    if (tools.has(tool)) return tool;
    const w = key.split(' ')[0];
    return words.has(w) ? w : UNNAMED;
  };
}

// The trace's steps: { v: 1, truncated, list: [{ key, start, ms, exit, n }] } (start and ms from the
// command's start), or { v: 1, none: why }. Only top-level commands (cmd.sh's own, not a subshell's
// or a command substitution's) that plan.mjs's stepKeys calls a step; the same key in a row folds
// (a loop, a retry). cut: the read stopped short of the file's end. cmd: the submitted command.
export function reduceTrace(text, { secrets = [], cut: readCut = false, cmd = '' } = {}) {
  let cut = readCut;
  const rows = text.split('\n');
  const none = rows[0].match(/^#jobq-trace v1 none (.+)$/);
  if (none) return { v: 1, none: none[1] };
  const head = rows[0].match(/^#jobq-trace v1 (\S+) (\S+)$/);
  if (!head) return { v: 1, none: 'no trace' };
  const t0 = time(head[1]);
  if (cut) rows.pop(); // its last line, cut by the read
  // The cap (#190): the line before its mark was cut there; the end record after it is the shell's, but
  // the last step's end is past the cap: read as a read cut.
  const capped = rows.indexOf('#jobq-cut');
  if (capped > 0) (rows.length = capped - 1), (cut = true);
  let lines = [];
  let end = null;
  for (const l of rows.slice(1)) {
    let m = l.match(LINE);
    if (m) {
      const top = m[1].length === 1 && m[3] === '0';
      lines.push({ top, sub: m[1].length > 1, t: time(m[2]), rc: Number(m[4]), main: m[5] === '1', text: top ? m[6] : null });
    }
    else if ((m = l.match(/^#jobq-end (\S+) (\d+)$/))) end = { t: time(m[1]), rc: Number(m[2]) };
  }
  const mask = masker(secrets);
  const name = namer(cmd);
  const named = new Map(); // a loop traces one line many times: its key is made once
  const keyOf = (text) => {
    let k = named.get(text);
    if (k !== undefined) return k;
    // Masked before it is split into words; masking only takes keys away, so a line with none is not.
    let ks = stepKeys(text);
    const masked = ks.length ? mask(text) : text;
    if (masked !== text) ks = stepKeys(masked);
    k = ks.map((x) => name(x.key)).join(' + ').slice(0, KEY_MAX);
    if (named.size < NAMED_MAX) named.set(text, k);
    return k;
  };
  // A line's time is the shell's, between the header and the end record; one outside is the job's
  // own text that looks like a trace line (an argument holding a newline): not a step.
  const last = end?.t ?? Infinity;
  lines = lines.filter((l) => l.t >= t0 && l.t <= last);
  // Each line's next main-shell or substitution line, from the end back: the reduction is one pass.
  const next = new Int32Array(lines.length);
  for (let i = lines.length - 1, n = -1; i >= 0; i--) (next[i] = n), (lines[i].main || lines[i].sub) && (n = i);
  const list = [];
  let truncated = cut;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.top) continue;
    const key = keyOf(l.text);
    if (!key) continue;
    // It ends, with the exit the shell then shows, at the next line; a pipeline's element where the
    // main shell goes on (its other elements start beside it). With none: at the command's end.
    // ponytail: a background job started earlier can trace in between and end a step early; and
    // two pipelines in a row read as one. Rare in a job's command; a pid per line if it matters.
    let stop = l.main ? lines[i + 1] : lines[next[i]];
    stop ??= cut ? null : end;
    if (!stop) {
      truncated = true; // its end is past what was read, or the shell never got there
      break;
    }
    const start = Math.max(0, Math.round((l.t - t0) * 1000));
    const ms = Math.max(0, Math.round((stop.t - l.t) * 1000)); // a wall clock may step back
    const last = list.at(-1);
    if (last?.key === key) Object.assign(last, { ms: Math.max(0, start + ms - last.start), exit: stop.rc, n: last.n + 1 });
    else if (list.length === STEPS_MAX) {
      truncated = true;
      break;
    } else list.push({ key, start, ms, exit: stop.rc, n: 1 });
  }
  return { v: 1, truncated, list };
}

// The run's io/trace, read up to max. Unreadable: no steps, said so; never the run's result.
export function readTrace(file, { secrets = [], max = TRACE_READ_MAX, cmd = '' } = {}) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return { v: 1, none: 'no trace' };
  }
  try {
    const size = fs.fstatSync(fd).size;
    const b = Buffer.alloc(Math.min(size, max));
    fs.readSync(fd, b, 0, b.length, 0);
    return reduceTrace(b.toString('utf8'), { secrets, cut: size > max, cmd });
  } catch (e) {
    return { v: 1, none: `unreadable trace (${e.code ?? e.name})` }; // never its message: it can quote a secret (a pattern too large)
  } finally {
    fs.closeSync(fd);
  }
}

// The server's own check of what a worker sent: { list, note } (note: the history row's steps, so
// a missing list is never silent), or null from a worker before #69. A bad list is refused whole,
// never the run's report.
export function checkSteps(s) {
  if (s == null) return null;
  const refused = (why) => ({ list: [], note: `none (refused: ${why})` });
  if (typeof s !== 'object' || s.v !== 1) return refused('not v1');
  if (typeof s.none === 'string') return { list: [], note: `none (${s.none.slice(0, 200)})` };
  if (!Array.isArray(s.list)) return refused('no list');
  if (s.list.length > STEPS_MAX) return refused(`over ${STEPS_MAX} steps`);
  const int = (x, min) => Number.isInteger(x) && x >= min;
  const ok = (x) => x && typeof x.key === 'string' && x.key.length > 0 && x.key.length <= KEY_MAX && int(x.start, 0) && int(x.ms, 0) && int(x.exit, 0) && x.exit <= 255 && int(x.n, 1);
  if (!s.list.every(ok)) return refused('a malformed step');
  return { list: s.list, note: `${s.list.length}${s.truncated === true ? ' truncated' : ''}` };
}
