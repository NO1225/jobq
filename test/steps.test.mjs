// Per-step timing from the run's own shell (#69 step 4): run.sh as the worker writes it, a real bash,
// and the trace reduced as the worker reduces it; the server's own check and storage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { childEnv } from './profile.mjs';
import { world } from './world.mjs';
import { runScript } from '../worker.mjs';
import { traceScript, traceLines, readTrace, reduceTrace, checkSteps, selfTraced, STEPS_MAX } from '../steps.mjs';

const BASH = process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/bash.exe' : 'bash';

// A run's folder: run.sh as the worker writes it, around cmd, with its trace (or, traced: false, as before #69).
function runDir(t, cmd, { traced = true, traceFile, cap } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-steps-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }));
  const p = (f) => path.join(d, f).replace(/\\/g, '/');
  fs.mkdirSync(path.join(d, 'keep'));
  fs.writeFileSync(path.join(d, 'cmd.sh'), cmd + '\n');
  fs.writeFileSync(path.join(d, 'keep.txt'), '');
  fs.writeFileSync(path.join(d, 'trace.sh'), traceScript());
  fs.writeFileSync(path.join(d, 'run.sh'), runScript({ cmdFile: p('cmd.sh'), keepFile: p('keep.txt'), keepDir: p('keep'), trace: traced ? { file: traceFile ?? p('trace'), init: p('trace.sh'), ...(cap ? { cap } : {}) } : null }));
  return { d, p };
}

// cmd run as a job's command; its result and steps.
function job(t, cmd, { traced = true, secrets = [], max, env = {}, traceFile, cap, timeout } = {}) {
  const { d, p } = runDir(t, cmd, { traced, traceFile, cap });
  const r = spawnSync(BASH, [p('run.sh')], { cwd: d, env: { ...childEnv(d), ...env }, encoding: 'utf8', ...(timeout ? { timeout } : {}) });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, steps: traced ? readTrace(traceFile ?? p('trace'), { secrets, cmd, ...(max ? { max } : {}) }) : null, trace: p('trace') };
}
const keys = (s) => s.list.map((x) => x.key);

// #189: both branches start the command on "$BASH", the bash < 5 one too (no bash 3 to run it here).
test('traceLines starts the command on "$BASH" in both branches, never on a bare bash (#189)', () => {
  const s = traceLines({ cmd: "'c.sh'", file: "'t'", init: "'i.sh'" }).join('\n');
  assert.equal(s.match(/"\$BASH" 'c\.sh'/g)?.length, 2, s);
  assert.doesNotMatch(s, /(^|[\s=])bash 'c\.sh'/m);
});

test('a job\'s steps: `a && b; c` is three, in order, each with its exit and time (#69)', (t) => {
  const r = job(t, 'node -e "process.exit(0)" && node -e "process.exit(3)"; node -e "setTimeout(Date.now, 300)"');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.steps.truncated, false);
  assert.deepEqual(keys(r.steps), ['node -e process.exit(0)', 'node -e process.exit(3)', 'node -e setTimeout(Date.now, 300)']);
  assert.deepEqual(r.steps.list.map((x) => [x.exit, x.n]), [[0, 1], [3, 1], [0, 1]]);
  const [a, b, c] = r.steps.list;
  assert.ok(a.start <= b.start && b.start <= c.start, JSON.stringify(r.steps));
  assert.ok(c.ms >= 250, `the last step's time: ${c.ms}`);
});

test('a job\'s steps: a loop is one step with its count; a pipeline lasts until the shell goes on, with its exit (#69)', (t) => {
  const r = job(t, [
    'for i in 1 2 3; do node -e "process.exit(0)"; done',
    'node -e "setTimeout(Date.now, 300)" | cat',
    'set -o pipefail',
    'node -e "process.exit(4)" | cat || true',
  ].join('\n'));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(keys(r.steps), ['node -e process.exit(0)', 'node -e setTimeout(Date.now, 300)', 'node -e process.exit(4)']);
  assert.deepEqual(r.steps.list.map((x) => [x.n, x.exit]), [[3, 0], [1, 0], [1, 4]]);
  assert.ok(r.steps.list[1].ms >= 250, `the pipeline's time: ${r.steps.list[1].ms}`);
});

test('a job\'s steps: a secret in a command never leaves the machine, as written or as xtrace quotes it (#69)', (t) => {
  const secrets = ['sk_live_0123456789abcdef', "it's-a-secret-1234"];
  const r = job(t, 'node sk_live_0123456789abcdef.js 2>/dev/null || true\nnode "it\'s-a-secret-1234" 2>/dev/null || true', { secrets });
  const sent = JSON.stringify(r.steps);
  assert.deepEqual(r.steps.list.map((x) => [x.key, x.n]), [['node', 2]]); // masked, then not a key the command names: its tool
  for (const s of ['sk_live', 'secret-1234']) assert.ok(!sent.includes(s), sent);
});

test('a job\'s steps: a secret the job loads itself never leaves the machine: a traced key the command does not name goes as its tool (#187)', (t) => {
  const cmd = 'KEY=$(node -e "console.log([\'ghp\', \'unlisted\' + \'Secret0123456789\'].join(\'_\'))")\nnode "$KEY" 2>/dev/null || true\nbash "$KEY" 2>/dev/null || true\nnode -e "process.exit(0)"';
  const r = job(t, cmd);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!JSON.stringify(r.steps).includes('unlistedSecret'), JSON.stringify(r.steps));
  assert.deepEqual(keys(r.steps), ['node', 'bash', 'node -e process.exit(0)']); // bash's tool is its script: here the secret
});

test('a job\'s steps: a key the command builds from its own values goes as its tool, with the tool\'s subcommand (#187)', () => {
  const trace = '#jobq-trace v1 1000.000000 5.2\n+1000.100000 0 0 1 npx vp test a.test.mjs b.test.mjs\n#jobq-end 1000.200000 0\n';
  assert.deepEqual(keys(reduceTrace(trace, { cmd: 'F=$(ls test/*.test.mjs)\nnpx vp test $F' })), ['npx vp test']);
});

test('a job\'s steps: nothing sent comes from what the shell expanded: a loaded secret as the command word, in a path, or in a forged trace line (#187)', (t) => {
  const LOAD = 'KEY=$(node -e "console.log([\'ghp\', \'unlisted\' + \'Secret0123456789\'].join(\'_\'))")\n';
  for (const [cmd, want] of [
    ['"$KEY" --x 2>/dev/null || true', ['?']],
    ['mkdir -p "d/$KEY"; printf "true\\n" > "d/$KEY/run.sh"; chmod +x "d/$KEY/run.sh"\nd/$KEY/run.sh', null],
    ['node -e 0 "$(printf "a\\n+1000.5 0 0 1 %s y" "$KEY")"', ['node -e 0']], // the forged line: not a step
  ]) {
    const r = job(t, LOAD + cmd);
    const sent = JSON.stringify(r.steps);
    assert.ok(!sent.includes('unlisted'), `${cmd}: ${sent}`);
    assert.ok(r.steps.list.length > 0, `${cmd}: ${sent}`);
    if (want) assert.deepEqual(keys(r.steps), want, cmd);
    else assert.ok(keys(r.steps).includes('?'), `${cmd}: ${sent}`); // its step is there, unnamed
    for (const x of r.steps.list) assert.ok(x.start < 60_000 && x.ms < 60_000, `${cmd}: a time from the trace's text: ${sent}`);
  }
});

test('a job\'s steps: each line of a secret that spans lines is masked, also where the command names it (#187)', () => {
  const trace = '#jobq-trace v1 1000.000000 5.2\n+1000.100000 0 0 1 node first-line-123\n#jobq-end 1000.200000 0\n';
  const s = reduceTrace(trace, { secrets: ['first-line-123\nsecond-line-45'], cmd: 'node first-line-123' });
  assert.ok(!JSON.stringify(s).includes('first-line'), JSON.stringify(s));
  assert.deepEqual(keys(s), ['node']);
  // One with a regular expression's characters is masked as it is written.
  const odd = reduceTrace('#jobq-trace v1 1000.000000 5.2\n+1000.100000 0 0 1 node a.b*c+d(1)$9\n#jobq-end 1000.200000 0\n', { secrets: ['a.b*c+d(1)$9'], cmd: 'node a.b*c+d(1)$9' });
  assert.deepEqual(keys(odd), ['node']);
});

test('a trace that cannot be reduced says so in fixed words: no part of a secret reaches the result (#187)', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-bigsecret-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const file = path.join(d, 'trace');
  fs.writeFileSync(file, '#jobq-trace v1 1000.000000 5.2\n+1000.100000 0 0 1 node f.js\n#jobq-end 1000.200000 0\n');
  // One line of a secrets file: a base64 blob of 30 KB (-w0) is 40 000 characters. This one (30 KB
  // of zero bytes) makes a masking pattern V8 refuses as too large.
  const secret = 'A'.repeat(40000);
  const sent = JSON.stringify(readTrace(file, { secrets: [secret], cmd: 'node f.js' }));
  for (let i = 0; i + 12 <= secret.length; i += 6) assert.ok(!sent.includes(secret.slice(i, i + 12)), `a part of the secret at ${i}: ${sent.slice(0, 300)}`);
});

// #196: a secret V8 will not take in one pattern (40 000 'A's: 30 KB of zero bytes, base64 -w0) is
// masked all the same, and the run keeps its steps.
test('a job\'s steps: a secret too long for one pattern is masked, and the steps are kept (#196)', () => {
  const secret = 'A'.repeat(40000);
  const r = reduceTrace(`#jobq-trace v1 1000.000000 5.2\n+1000.100000 0 0 1 node f.js ${secret}\n#jobq-end 1000.200000 0\n`, { secrets: ['tok-0123456789', secret], cmd: 'node f.js' });
  assert.deepEqual([r.none, keys(r)], [undefined, ['node']], JSON.stringify(r).slice(0, 300)); // its tool: the masked line is not a key the command wrote
});

// #201 review: a secret with a two-byte letter (Ж) and 33 000 'A's, and a trace line with a two-byte
// one (✓): a regular expression of it compiles for one-byte text and is refused at its first two-byte
// one. The finder has none: the line is masked and the steps are kept.
test('a job\'s steps: a long secret with a two-byte letter, in a trace with a ✓, is masked and the steps are kept (#201 review)', () => {
  const secret = 'Ж' + 'A'.repeat(33000);
  const r = reduceTrace(`#jobq-trace v1 1000.000000 5.2\n+1000.100000 0 0 1 node f.js ✓ ${secret}\n#jobq-end 1000.200000 0\n`, { secrets: ['tok-0123456789', secret], cmd: 'node f.js ✓' });
  assert.deepEqual([r.none, keys(r)], [undefined, ['node f.js ✓']], JSON.stringify(r).slice(0, 300)); // the command's own words
  assert.ok(!JSON.stringify(r).includes('AAAAAAAAAAAA'), JSON.stringify(r).slice(0, 300));
});

test('a long trace reduces in one pass: a pipeline into a loop of 400 000 lines, its steps folded or many (#187)', () => {
  // In its own process: a reduction that does not end is stopped, and read as red.
  const code = `
    import { reduceTrace, STEPS_MAX } from ${JSON.stringify(new URL('../steps.mjs', import.meta.url).href)};
    const out = [];
    for (const same of [true, false]) {
      const rows = ['#jobq-trace v1 1000.000000 5.2'];
      for (let i = 0; i < 400000; i++) rows.push('+1000.' + String(i).padStart(6, '0') + ' 0 0 0 ' + (same ? 'node f.js' : i % 2 ? 'node f.js' : 'node h.js')); // two keys in turn: none folds
      rows.push('+1001.000000 0 0 1 node g.js', '#jobq-end 1002.000000 0', '');
      const s = reduceTrace(rows.join('\\n'), { cmd: 'node f.js | while read; do node f.js; node h.js; done; node g.js' });
      out.push([s.list.length, s.list[0].n, s.truncated, s.list.length === STEPS_MAX]);
    }
    // Every other line outside the run's times (a job's own text shaped like a trace line): dropped
    // in one pass too (#187: one at a time took minutes).
    const rows = ['#jobq-trace v1 1000.000000 5.2'];
    for (let i = 0; i < 1000000; i++) rows.push(i % 2 ? '+1.000000 0 0 0 node f.js' : '+1000.' + String(i % 1e6).padStart(6, '0') + ' 0 0 0 node f.js');
    rows.push('+1001.500000 0 0 1 node g.js', '#jobq-end 1002.000000 0', '');
    const s = reduceTrace(rows.join('\\n'), { cmd: 'node f.js | while read; do node f.js; done; node g.js' });
    out.push([s.list.length, s.list[0].n, s.truncated, false]);
    console.log(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, `${r.signal ?? ''} ${r.stderr}`);
  assert.deepEqual(JSON.parse(r.stdout), [[2, 400000, false, false], [STEPS_MAX, 1, true, true], [2, 500000, false, false]]);
});

test('a job\'s own fd 10 is its own: the trace is on none of the fds a job opens (#187)', (t) => {
  const cmd = 'exec 10> ten.txt\necho ten >&10\nnode -e "process.exit(0)"\necho after\ncat ten.txt';
  const traced = job(t, cmd);
  const plain = job(t, cmd, { traced: false });
  assert.deepEqual([traced.status, traced.stdout, traced.stderr], [plain.status, plain.stdout, plain.stderr]);
  assert.deepEqual([plain.status, plain.stdout], [0, 'after\nten\n'], plain.stderr);
  assert.deepEqual(keys(traced.steps), ['node -e process.exit(0)']);
});

test('a trace file that cannot be opened: the job runs as it would untraced, nothing on its stderr; no steps (#187)', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-badtrace-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const cmd = 'node -e "process.exit(0)"\necho ok';
  const traced = job(t, cmd, { traceFile: path.join(d, 'no', 'such', 'trace').replace(/\\/g, '/') });
  const plain = job(t, cmd, { traced: false });
  assert.deepEqual([traced.status, traced.stdout, traced.stderr], [plain.status, plain.stdout, plain.stderr]);
  assert.deepEqual([plain.status, plain.stdout, plain.stderr], [0, 'ok\n', '']);
  assert.deepEqual(traced.steps, { v: 1, none: 'no trace' });
});

test('selfTraced: every way a command turns on its own trace, and none that does not (#187)', () => {
  for (const c of ['set -x', 'set -euxo pipefail', 'set -xe', 'set -eo xtrace', 'set -o xtrace', 'cd a && set -x', 'set -e -x', 'set -o errexit -o xtrace', '(set -x; make)', 'npm ci\nset -ex\nnpm test', 'set -euo pipefail -x', 'set +e -x'])
    assert.equal(selfTraced(c), true, c);
  for (const c of ['set -e', 'set -euo pipefail', 'set +x', 'set -o pipefail', 'reset -x', 'echo set-x', 'offset -x', 'set -e; tar -xf a.tgz'])
    assert.equal(selfTraced(c), false, c);
});

test('a job\'s output and exit are its own with its steps traced: set -e, -u, pipefail, subshells, its own fd 9 (#69)', (t) => {
  const cmd = [
    'set -euo pipefail',
    'echo "start ${UNSET_HERE-none}"',
    'x=$(echo from-sub); echo "$x" >&2',
    '( echo in-subshell; exit 0 )',
    'f() { echo "in f $1"; return 0; }; f one',
    'exec 9> nine.txt; echo nine >&9; cat nine.txt',
    'bash -c \'echo "nested $- ${PS4-unset} ${BASH_ENV-unset}"\'', // PS4: bash's own default, "+ "
    'node -e "process.exit(2)" | cat || echo "pipefail $?"',
    'echo "rc $?"',
    'false',
    'echo never',
  ].join('\n');
  const traced = job(t, cmd);
  const plain = job(t, cmd, { traced: false });
  assert.deepEqual([traced.status, traced.stdout, traced.stderr], [plain.status, plain.stdout, plain.stderr]);
  assert.deepEqual([plain.status, plain.stdout, plain.stderr], [1, 'start none\nin-subshell\nin f one\nnine\nnested hBc +  unset\npipefail 2\nrc 0\n', 'from-sub\n']);
  assert.ok(traced.steps.list.length > 0, JSON.stringify(traced.steps));
  assert.deepEqual(traced.steps.list.at(-1), { ...traced.steps.list.at(-1), key: 'node -e process.exit(2)', exit: 2 }); // the pipeline's, under pipefail
});

test('a job\'s own BASH_ENV still runs, in its shell and in the shells it starts (#69)', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-bashenv-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const env = path.join(d, 'env.sh').replace(/\\/g, '/');
  fs.writeFileSync(env, 'hello() { echo "hello from env"; }\n');
  const traced = job(t, 'hello; bash -c hello', { env: { BASH_ENV: env } });
  const plain = job(t, 'hello; bash -c hello', { traced: false, env: { BASH_ENV: env } });
  assert.deepEqual([traced.status, traced.stdout, traced.stderr], [plain.status, plain.stdout, plain.stderr]);
  assert.deepEqual([plain.status, plain.stdout], [0, 'hello from env\nhello from env\n'], plain.stderr);
});

test('a job that turns its trace off keeps its result; the steps before are kept (#69)', (t) => {
  const cmd = 'node -e "process.exit(0)"\nset +x\nnode -e "console.log(\'after\')"\nexit 5';
  const r = job(t, cmd);
  assert.deepEqual([r.status, r.stdout], [5, 'after\n'], r.stderr);
  assert.deepEqual(keys(r.steps), ['node -e process.exit(0)']);
});

test('steps from bash older than 5: none, saying why; a trace that is not there: none (#69)', () => {
  assert.deepEqual(reduceTrace('#jobq-trace v1 none bash 3.2 has no EPOCHREALTIME\n'), { v: 1, none: 'bash 3.2 has no EPOCHREALTIME' });
  assert.deepEqual(readTrace(path.join(os.tmpdir(), 'jobq-no-such-trace')), { v: 1, none: 'no trace' });
});

test('a trace past the read limit is read that far and marked truncated (#69)', (t) => {
  const cmd = 'node -e "process.exit(0)"\nfor i in $(seq 1 20000); do :; done\nnode -e "process.exit(1-1)"\ntrue';
  const r = job(t, cmd, { max: 4096 });
  assert.ok(fs.statSync(r.trace).size > 4096);
  assert.equal(r.steps.truncated, true);
  assert.deepEqual(keys(r.steps), ['node -e process.exit(0)']);
  assert.deepEqual(keys(readTrace(r.trace, { cmd })), ['node -e process.exit(0)', 'node -e process.exit(1-1)']);
});

// #190: the trace file stops at its cap while the job runs (a loop of builtins can trace gigabytes);
// what passes the cap is read and thrown away, so the job never waits on it. The cap is said in the
// file (#jobq-cut), before the end record, and the steps come out truncated.
test('a trace stops at its cap while the job runs: the job\'s output and exit are its own, the steps say truncated (#190)', (t) => {
  const cmd = 'node -e "process.exit(0)"\nfor i in $(seq 1 20000); do :; done\necho done\nexit 4';
  const r = job(t, cmd, { cap: 4096 });
  const plain = job(t, cmd, { traced: false });
  assert.deepEqual([r.status, r.stdout, r.stderr], [plain.status, plain.stdout, plain.stderr]);
  assert.deepEqual([plain.status, plain.stdout], [4, 'done\n'], plain.stderr);
  const size = fs.statSync(r.trace).size;
  assert.ok(size < 4096 + 64, `${size} bytes`);
  assert.match(fs.readFileSync(r.trace, 'utf8'), /\n#jobq-cut\n#jobq-end \S+ 4\n$/);
  assert.equal(r.steps.truncated, true);
  assert.deepEqual(keys(r.steps), ['node -e process.exit(0)']);
});

// #190: a process the job leaves behind keeps fd 249, so the trace's reader never sees its end: the run
// waits for it a bounded while (5 s), then ends with the job's own exit and no end record.
// #190: a process the job leaves behind holding the trace fd does not hold the run: run.sh ends with
// the job's exit, its output closed (#232: on main the run's output stayed open until the leftover
// ended, 60 s here, the old test's timeout, which it did not check). A real leftover does not end when
// asked: here a loop working in the run's folder, in the run's own process group (detached, as the
// worker starts a run). #232: no process of the run may live when its folder goes (on Windows one
// starting a process there makes the rm fail, EPERM).
test('a process the job leaves holding the trace does not hold the run: it ends with its exit, and no end record (#190 #232)', async (t) => {
  let group = null; // run.sh's pid in bash's numbering: the run's process group
  t.after(() => { // before runDir's rm (hooks run in the order they are added)
    if (group == null) return;
    // The worker's way: end the run's group, and wait until no process of it is left.
    const end = spawnSync(BASH, ['-c', 'kill -TERM -- -"$1" 2>/dev/null; while kill -0 -- -"$1" 2>/dev/null; do sleep 0.05; done', '_', group], { timeout: 10_000 });
    assert.equal(end.error, undefined, 'the run\'s group ended');
    assert.notEqual(spawnSync(BASH, ['-c', 'kill -0 -- -"$1" 2>/dev/null', '_', group]).status, 0, "the run's processes still live when its folder goes");
  });
  const { d, p } = runDir(t, '( for i in $(seq 1200); do sleep 0.1; done ) >/dev/null 2>&1 &\necho "$PPID" > group\necho started');
  const started = Date.now();
  const run = spawn(BASH, [p('run.sh')], { cwd: d, env: childEnv(d), detached: true, windowsHide: true });
  let out = '';
  run.stdout.on('data', (x) => (out += x));
  const held = setTimeout(() => run.emit('close', 'held'), 20_000); // run.sh waits 5 s at most for the trace
  const code = await new Promise((resolve) => run.once('close', resolve));
  clearTimeout(held);
  const took = Date.now() - started;
  group = fs.readFileSync(p('group'), 'utf8').trim();
  assert.deepEqual([code, out], [0, 'started\n'], "the run's output closes with run.sh's exit");
  assert.ok(took < 10_000, `run.sh waits 5 s at most for the trace reader: it took ${took} ms`);
  assert.equal(spawnSync(BASH, ['-c', 'kill -0 -- -"$1"', '_', group]).status, 0, 'the leftover still runs');
  assert.doesNotMatch(fs.readFileSync(p('trace'), 'utf8'), /#jobq-end/);
});

test('a job\'s steps: a real bash traces the env in front of a command on lines of its own; the step goes by its key without it, and no value is sent (#69)', (t) => {
  const r = job(t, 'X=hello\nA=1 B=$X node -e "process.exit(0)"');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(keys(r.steps), ['node -e process.exit(0)']);
  const cmd = 'ONLY=$X CART_SPEED_MEASURE=a npx vp test a.test.mjs';
  const trace = '#jobq-trace v1 1000.000000 5.2\n+1000.100000 0 0 1 ONLY=ghp_unlisted0123\n+1000.100001 0 0 1 CART_SPEED_MEASURE=a\n+1000.100002 0 0 1 npx vp test a.test.mjs\n#jobq-end 1000.200000 0\n';
  const s = reduceTrace(trace, { cmd });
  assert.deepEqual(keys(s), ['npx vp test a.test.mjs']);
  assert.ok(!JSON.stringify(s).includes('ghp_'), JSON.stringify(s));
});

test('reduceTrace: #jobq-cut drops the line it cut and marks the steps truncated; with none, all are steps (#190)', () => {
  const head = '#jobq-trace v1 1000.000000 5.2\n+1000.100000 0 0 1 node a.js\n+1000.200000 0 0 1 node b.js\n+1000.300000 0 0 1 node c';
  const cut = reduceTrace(`${head}\n#jobq-cut\n#jobq-end 1000.400000 0\n`, { cmd: 'node a.js; node b.js; node c.js' });
  assert.deepEqual([cut.truncated, keys(cut)], [true, ['node a.js']]);
  const whole = reduceTrace(`${head}.js\n#jobq-end 1000.400000 0\n`, { cmd: 'node a.js; node b.js; node c.js' });
  assert.deepEqual([whole.truncated, keys(whole)], [false, ['node a.js', 'node b.js', 'node c.js']]);
});

test('checkSteps: the server takes a well-formed list; it refuses a bad one whole, saying why (#69)', () => {
  const ok = { v: 1, truncated: false, list: [{ key: 'npm ci', start: 0, ms: 5, exit: 0, n: 1 }] };
  assert.deepEqual(checkSteps(ok), { list: ok.list, note: '1' });
  assert.equal(checkSteps({ ...ok, truncated: true }).note, '1 truncated');
  assert.equal(checkSteps(null), null); // a worker before #69
  assert.deepEqual(checkSteps({ v: 1, none: 'bash 3.2 has no EPOCHREALTIME' }), { list: [], note: 'none (bash 3.2 has no EPOCHREALTIME)' });
  const step = ok.list[0];
  for (const [bad, why] of [
    [{ v: 2, list: [] }, 'not v1'],
    [{ v: 1 }, 'no list'],
    [{ v: 1, list: Array(STEPS_MAX + 1).fill(step) }, `over ${STEPS_MAX} steps`],
    [{ v: 1, list: [{ ...step, key: 'k'.repeat(301) }] }, 'a malformed step'],
    [{ v: 1, list: [{ ...step, ms: -1 }] }, 'a malformed step'],
    [{ v: 1, list: [{ ...step, n: 0 }] }, 'a malformed step'],
    [{ v: 1, list: [{ ...step, exit: '0' }] }, 'a malformed step'],
    [{ v: 1, list: [{ ...step, exit: 256 }] }, 'a malformed step'], // an exit status is 0..255
  ]) assert.deepEqual(checkSteps(bad), { list: [], note: `none (refused: ${why})` }, why);
});

test('the server keeps a run\'s steps with its history row; a bad list is refused, never the report; a repeated done adds nothing (#69)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  const rows = (id) => w.q.db.prepare('SELECT i, key, start_ms, ms, exit, n FROM steps WHERE job = ? ORDER BY i').all(id).map((x) => ({ ...x }));
  const note = (id) => w.q.db.prepare('SELECT steps FROM history WHERE job = ?').get(id)?.steps;
  const list = [{ key: 'npm ci', start: 0, ms: 900, exit: 0, n: 1 }, { key: 'npx vp test', start: 900, ms: 4000, exit: 0, n: 2 }];
  const a = (await w.submit()).json.id;
  await w.claim('m1');
  assert.equal((await w.done('m1', a, 1, { steps: { v: 1, truncated: false, list } })).json.state, 'done');
  assert.deepEqual(rows(a), [{ i: 0, key: 'npm ci', start_ms: 0, ms: 900, exit: 0, n: 1 }, { i: 1, key: 'npx vp test', start_ms: 900, ms: 4000, exit: 0, n: 2 }]);
  assert.equal(note(a), '2');
  await w.done('m1', a, 1, { steps: { v: 1, truncated: false, list: [list[0]] } });
  assert.equal(rows(a).length, 2);
  const b = (await w.submit()).json.id;
  await w.claim('m1');
  assert.equal((await w.done('m1', b, 1, { exit: 3, steps: { v: 1, list: [{ key: 'x', start: -5, ms: 1, exit: 0, n: 1 }] } })).json.state, 'failed');
  assert.deepEqual([rows(b), note(b), (await w.job(b)).exit], [[], 'none (refused: a malformed step)', 3]);
  const c = (await w.submit()).json.id;
  await w.claim('m1');
  await w.done('m1', c, 1, { steps: { v: 1, none: 'bash 3.2 has no EPOCHREALTIME' } });
  assert.equal(note(c), 'none (bash 3.2 has no EPOCHREALTIME)');
  const d = (await w.submit()).json.id;
  await w.claim('m1');
  await w.done('m1', d, 1);
  assert.equal(note(d), null); // a worker before #69
});
