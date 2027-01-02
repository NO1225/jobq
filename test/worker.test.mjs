// The worker: its pieces on their own, then a real worker process (plain runner) against the server
// on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertNoRealProfile, assertIsolatedEnv, childEnv, isolatedPath } from './profile.mjs';
import { ME, OTHERS, aclSids } from './acl.mjs';
import { cpuSet, linuxCores } from '../cpus.mjs';
import { world, TOK, sh } from './world.mjs';
import { fakeRunnerWorker } from './runner-worker.mjs';
import { secretValues, parseCounts, missingBrowser, LogSink, jobEnv, runScript, leadScript, bashShim, systemdArgs, dockerArgs, dockerEnv, imageBuildArgs, serial, installsOf, pnpmOf, dockerCleanup, containerState, parsePs, treeOf, markedIn, groupTrusted, slotTable, slotHead, prunePairs, imageTag, loadConfig, yielding, imageUser, namedVolumes, mountPoints, workVolume, bootId, maskSig, winjobExe, cscOf, replaceFile, REPLACE_TRIES } from '../worker.mjs';
import { traceScript } from '../steps.mjs';
import { parseNvidia, parseKvTemps, parsePmset, poller, makeVitals, VITALS } from '../vitals.mjs';

const WORKER = fileURLToPath(new URL('../worker.mjs', import.meta.url));
const BASH = process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/bash.exe' : 'bash';
const tmp = (t, name) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `jobq-${name}-`));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return d;
};
const posix = (p) => p.replace(/\\/g, '/');

test('parseCounts: Playwright (the last summary), vitest, dotnet summed over projects', () => {
  assert.deepEqual(parseCounts('  3 passed (1s)\n...\n  2 failed\n  1 flaky\n  40 passed (2.1m)\n'), { failed: 2, flaky: 1, passed: 40 });
  assert.deepEqual(parseCounts(' Test Files  4 passed (4)\n      Tests  120 passed | 2 skipped (122)\n'), { passed: 120, skipped: 2 });
  const dn = 'Passed!  - Failed:     0, Passed:   123, Skipped:     1, Total:   124, Duration: 3 s\nFailed! - Failed:     2, Passed:    10, Skipped:     0, Total:    12\n';
  assert.deepEqual(parseCounts(dn), { failed: 2, passed: 133, skipped: 1 });
  assert.deepEqual(parseCounts('Test summary: total: 10, failed: 1, succeeded: 9, skipped: 0, duration: 2s'), { failed: 1, passed: 9, skipped: 0 });
  assert.equal(parseCounts('built in 3 s'), null);
  // A test that never ran is no skipped one: a time limit cut the run.
  assert.deepEqual(parseCounts('Timed out waiting 1080s for the test suite to run\n  43 skipped\n  61 did not run\n  188 passed (18.0m)\n'), { skipped: 43, notRun: 61, passed: 188 });
});

test('LogSink: chunks by offset; a huge log keeps its head and its tail, with a note', (t) => {
  const f = path.join(tmp(t, 'sink'), 'log');
  const s = new LogSink(f);
  s.write(Buffer.from('hello\n'));
  assert.equal(Buffer.from(s.chunk(0).b64, 'base64').toString(), 'hello\n');
  assert.equal(s.chunk(6), null);
  const mb = Buffer.alloc(1 << 20, 'x');
  for (let i = 0; i < 60; i++) s.write(i === 59 ? Buffer.from('the very end\n') : mb);
  assert.equal(s.size, 40 << 20); // the head streams up to 40 MB, then holds
  s.end();
  const tail = s.lastText(200);
  assert.match(tail, /the very end\n$/);
  assert.match(fs.readFileSync(f, 'latin1').slice((40 << 20) - 10, (40 << 20) + 200), /\[jobq: [\d.]+ MB of log cut here; the last 10 MB follow\]/);
  assert.ok(s.size < 51 << 20);
  assert.equal(s.chunk(0).b64.length, Math.ceil((256 << 10) / 3) * 4); // a chunk is at most 256 KB
});

test('jobEnv: none of the worker\'s JOBQ_*, the machine\'s env, jobq\'s names for the run, fixed TMPDIR; no tool\'s names (#32)', () => {
  const cfg = { env: { HOME: '/lane/home', JOBQ_CORES: '99' }, tmp: '/lane/tmp' };
  const e = jobEnv({ PATH: '/bin', JOBQ_URL: 'x', jobq_token_file: 'y', HOME: '/home/w' }, cfg, { cost: 6, cap: 7.6, port: 20100 });
  assert.deepEqual(Object.keys(e).filter((k) => /jobq/i.test(k)).sort(), ['JOBQ_CAP', 'JOBQ_CORES', 'JOBQ_GPU', 'JOBQ_PORT']);
  assert.deepEqual([e.JOBQ_CORES, e.JOBQ_CAP, e.JOBQ_GPU, e.JOBQ_PORT], ['6', '8', '0', '20100']); // the run's, over the machine's
  assert.equal(jobEnv({}, {}, { cost: 6, cap: 6, gpu: true }).JOBQ_GPU, '1'); // #339: placed with the GPU's pages
  assert.deepEqual([e.HOME, e.TMPDIR, e.PATH], ['/lane/home', '/lane/tmp', '/bin']);
  assert.deepEqual(Object.keys(e).filter((k) => /^(DOTNET|MSBUILD)|UseShared/.test(k)), []); // a prelude's, not jobq's
  const ci = jobEnv({}, {}, { cost: 6, cap: 0.3, port: null });
  assert.deepEqual([ci.JOBQ_CAP, 'JOBQ_PORT' in ci, 'TMPDIR' in ci], ['1', false, false]);
});

// #444: Playwright clears from the machine's folder every browser no install it knows asks for, so one
// project's install took another's away. No job clears it, whatever its lane, its kind or the config.
test('every run keeps the other projects\' browsers: Playwright clears none (#444)', () => {
  for (const [base, cfg, claim] of [[{}, {}, { cost: 1, cap: 1 }], [{ PLAYWRIGHT_SKIP_BROWSER_GC: '0' }, { env: { PLAYWRIGHT_SKIP_BROWSER_GC: '' } }, { cost: 6, cap: 6, kind: 'gate', lane: 'site' }]]) {
    const env = jobEnv(base, cfg, claim);
    assert.equal(env.PLAYWRIGHT_SKIP_BROWSER_GC, '1');
    assert.equal(dockerEnv(env, 0).PLAYWRIGHT_SKIP_BROWSER_GC, '1'); // a container's folder may be a shared volume
  }
});

test('missingBrowser: the browser the machine\'s folder lacks, never one of a folder of the job\'s own (#444)', () => {
  const said = (p) => `  1) a.spec.ts:3:1 › opens\n\n    Error: browserType.launch: \x1b[31mExecutable doesn't exist at ${p}\x1b[39m\n    ╔═══╗\n`;
  assert.equal(missingBrowser(said('/w/pw-browsers/chromium_headless_shell-1248/chrome-linux/headless_shell'), '/w/pw-browsers'), 'chromium_headless_shell-1248');
  assert.equal(missingBrowser(said('C:\\w\\pw\\webkit-2370\\Playwright.exe'), 'C:/w/pw/'), 'webkit-2370');
  assert.equal(missingBrowser(said('/w/slot/my-browsers/chromium-1/chrome'), '/w/pw-browsers'), null);
  assert.equal(missingBrowser(said('/w/pw-browsers-2/chromium-1/chrome'), '/w/pw-browsers'), null);
  assert.equal(missingBrowser('  3 failed\n', '/w/pw-browsers'), null);
  assert.equal(missingBrowser(said('/w/pw-browsers/chromium-1/chrome'), undefined), null);
});

test('runScript: the command\'s exit code, and kept files by glob (** and spaces)', (t) => {
  const d = tmp(t, 'script');
  const p = (f) => path.join(d, f).replace(/\\/g, '/');
  fs.mkdirSync(path.join(d, 'keep'));
  fs.writeFileSync(path.join(d, 'cmd.sh'), 'mkdir -p "out/a b/c"; echo k > "out/a b/c/x.txt"; echo r > report.html; echo n > not.txt; exit 7\n');
  fs.writeFileSync(path.join(d, 'keep.txt'), 'out/**/*.txt\nreport.html\nmissing/*\n');
  fs.writeFileSync(path.join(d, 'run.sh'), runScript({ cmdFile: p('cmd.sh'), keepFile: p('keep.txt'), keepDir: p('keep') }));
  const r = spawnSync(BASH, [p('run.sh')], { cwd: d, env: childEnv(d) });
  assert.equal(r.status, 7, String(r.stderr));
  assert.equal(fs.readFileSync(path.join(d, 'keep', 'out', 'a b', 'c', 'x.txt'), 'utf8'), 'k\n');
  assert.ok(fs.existsSync(path.join(d, 'keep', 'report.html')));
  assert.ok(!fs.existsSync(path.join(d, 'keep', 'not.txt')));
});

// #183: lead.sh, run.sh and the command each run on the bash the worker started, not on the first
// bash on PATH (a Mac's /bin/bash 3.2 before its configured 5.2): traced (#69) or not. #189: so do
// the command's own `bash x.sh` and `#!/usr/bin/env bash` scripts.
test('a run\'s scripts, and the scripts its command starts, all run on the worker\'s bash, not on the first bash on PATH (#183, #189)', (t) => {
  const d = tmp(t, 'bash-chain');
  const p = (f) => path.join(d, f).replace(/\\/g, '/');
  for (const f of ['keep', 'io', 'wrong']) fs.mkdirSync(path.join(d, f));
  fs.writeFileSync(path.join(d, 'wrong', 'bash'), '#!/bin/sh\necho "the bash on PATH ran" >&2\nexit 97\n', { mode: 0o755 });
  fs.writeFileSync(path.join(d, 'inner.sh'), '#!/usr/bin/env bash\necho "env script on $BASH"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(d, 'cmd.sh'), `echo "command on $BASH"; bash -c 'echo "nested on $BASH"'; '${p('inner.sh')}'\n`);
  fs.writeFileSync(path.join(d, 'keep.txt'), '');
  fs.writeFileSync(path.join(d, 'trace.sh'), traceScript());
  // The worker starts its bash by its path (cfg.bash); a bare name would be found on the PATH below.
  const bash = path.isAbsolute(BASH) ? BASH : spawnSync(BASH, ['-c', 'printf %s "$BASH"'], { env: childEnv(d), encoding: 'utf8' }).stdout;
  assert.ok(path.isAbsolute(bash), bash);
  const want = spawnSync(bash, ['-c', 'printf %s "$BASH"'], { env: childEnv(d), encoding: 'utf8' }).stdout; // as bash names itself
  const env = childEnv(d);
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  env[pathKey] = path.join(d, 'wrong') + path.delimiter + env[pathKey];
  const bashDir = bashShim(path.join(d, 'home'), bash).replace(/\\/g, '/');
  for (const trace of [null, { file: p('io/trace'), init: p('trace.sh') }]) {
    fs.writeFileSync(path.join(d, 'run.sh'), runScript({ bashDir, cmdFile: p('cmd.sh'), keepFile: p('keep.txt'), keepDir: p('keep'), trace }));
    fs.writeFileSync(path.join(d, 'lead.sh'), leadScript({ script: p('run.sh'), out: p('io/out'), exit: p('io/exit'), limit: 600 }));
    fs.rmSync(path.join(d, 'io', 'out'), { force: true });
    assert.equal(spawnSync(bash, ['-c', 'command -v bash'], { env, encoding: 'utf8' }).stdout.trim().endsWith('wrong/bash'), true, 'the stand-in is first on PATH');
    const r = spawnSync(bash, [p('lead.sh')], { cwd: d, env, encoding: 'utf8' });
    const out = fs.readFileSync(path.join(d, 'io', 'out'), 'utf8');
    assert.deepEqual([r.status, out.includes('the bash on PATH ran')], [0, false], `${trace ? 'traced' : 'untraced'}: ${out}`);
    // The very bash the worker started, by its path, at every level.
    assert.equal(out, ['command', 'nested', 'env script'].map((w) => `${w} on ${want}\n`).join(''), trace ? 'traced' : 'untraced');
  }
  // Where the first bash on PATH already is it, the run's PATH stays as it was.
  const same = { ...env, [pathKey]: path.dirname(bash) + path.delimiter + childEnv(d)[pathKey] };
  fs.writeFileSync(path.join(d, 'cmd.sh'), 'printf %s "$PATH"\n');
  fs.writeFileSync(path.join(d, 'run.sh'), runScript({ bashDir, cmdFile: p('cmd.sh'), keepFile: p('keep.txt'), keepDir: p('keep') }));
  fs.rmSync(path.join(d, 'io', 'out'), { force: true });
  assert.equal(spawnSync(bash, [p('lead.sh')], { cwd: d, env: same }).status, 0);
  assert.equal(fs.readFileSync(path.join(d, 'io', 'out'), 'utf8'), spawnSync(bash, ['-c', 'printf %s "$PATH"'], { env: same, encoding: 'utf8' }).stdout);
});

// #198 review: only bash comes first on the run's PATH, never the rest of its folder: a tool a folder
// ahead of it holds (here put there by the prelude) keeps its place. Git's usr/bin, /usr/bin or /bin
// holds tools of the same names.
test('a run\'s other tools keep their place on PATH: only bash comes first, not the rest of its folder (#189)', (t) => {
  const d = tmp(t, 'bash-only');
  const p = (f) => path.join(d, f).replace(/\\/g, '/');
  for (const f of ['keep', 'io', 'wrong', 'mine']) fs.mkdirSync(path.join(d, f));
  fs.writeFileSync(path.join(d, 'wrong', 'bash'), '#!/bin/sh\necho "the bash on PATH ran" >&2\nexit 97\n', { mode: 0o755 });
  let bash = path.isAbsolute(BASH) ? BASH : spawnSync(BASH, ['-c', 'printf %s "$BASH"'], { env: childEnv(d), encoding: 'utf8' }).stdout;
  let tool = ['find', 'env', 'ls', 'cat'].find((n) => ['', '.exe'].some((x) => fs.existsSync(path.join(path.dirname(bash), n + x))));
  // A bash alone in its folder (a Mac's newer bash in a tools folder, #329): one beside a tool of its own.
  if (!tool && process.platform !== 'win32') {
    fs.mkdirSync(path.join(d, 'bashdir'));
    fs.symlinkSync(bash, path.join(d, 'bashdir', 'bash'));
    fs.writeFileSync(path.join(d, 'bashdir', (tool = 'cat')), '#!/bin/sh\necho "the cat beside bash"\n', { mode: 0o755 });
    bash = path.join(d, 'bashdir', 'bash');
  }
  assert.ok(tool, `a tool beside ${bash}`);
  const want = spawnSync(bash, ['-c', 'printf %s "$BASH"'], { env: childEnv(d), encoding: 'utf8' }).stdout;
  fs.writeFileSync(path.join(d, 'mine', tool), '#!/bin/sh\necho "mine"\n', { mode: 0o755 });
  const bashDir = bashShim(path.join(d, 'home'), bash).replace(/\\/g, '/'); // the worker's folder with only bash in it
  assert.deepEqual(fs.readdirSync(bashDir), ['bash']);
  fs.writeFileSync(path.join(d, 'prelude.sh'), `export PATH="$(cd '${p('mine')}' && pwd)":"$PATH"\n`);
  fs.writeFileSync(path.join(d, 'cmd.sh'), `${tool}; bash -c 'echo "nested on $BASH"'\n`);
  fs.writeFileSync(path.join(d, 'keep.txt'), '');
  fs.writeFileSync(path.join(d, 'run.sh'), runScript({ prelude: p('prelude.sh'), bashDir, cmdFile: p('cmd.sh'), keepFile: p('keep.txt'), keepDir: p('keep') }));
  fs.writeFileSync(path.join(d, 'lead.sh'), leadScript({ script: p('run.sh'), out: p('io/out'), exit: p('io/exit'), limit: 600 }));
  const env = childEnv(d);
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  env[pathKey] = path.join(d, 'wrong') + path.delimiter + env[pathKey];
  const r = spawnSync(bash, [p('lead.sh')], { cwd: d, env, encoding: 'utf8' });
  assert.equal(fs.readFileSync(path.join(d, 'io', 'out'), 'utf8'), `mine\nnested on ${want}\n`, `exit ${r.status}`);
});

// #224: a run's lead, started as the worker starts it, with no worker after: in a group of its own
// (Linux, macOS), or in a winjob job of its own (Windows plain), whose stop is `winjob kill`. Ends
// once nothing of the run is left: the group empty, or the holder gone (it stays while the job runs).
// One hook, added before any folder is made, stops every run and only then removes the folders:
// after-hooks run in order and one that throws ends them, and a folder a run still holds (Windows)
// does not go, so a failed test would leave its run going.
function leads(t) {
  const stops = [];
  const dirs = [];
  t.after(() => {
    for (const stop of stops) try { stop(); } catch {}
    for (const d of dirs.reverse()) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const dir = (name) => (dirs.push(fs.mkdtempSync(path.join(os.tmpdir(), `jobq-${name}-`))), dirs.at(-1));
  const winjob = process.platform === 'win32' ? winjobExe(dir('winjob')) : null;
  // standins: a folder put first on the run's PATH (a stand-in mv or mkdir that holds the lead's steps).
  return { dir, lead(cmd, limit, { standins = null } = {}) {
    const d = dir('lead-limit');
    const p = (f) => posix(path.join(d, f));
    fs.mkdirSync(path.join(d, 'io'));
    fs.writeFileSync(path.join(d, 'run.sh'), cmd + '\n');
    const name = `test-lead-${process.pid}-${path.basename(d)}`;
    fs.writeFileSync(path.join(d, 'lead.sh'), leadScript({ script: p('run.sh'), out: p('io/out'), exit: p('io/exit'), limit, ...(winjob ? { stop: `'${posix(winjob)}' kill '${name}'` } : {}) }));
    const env = childEnv(d);
    if (standins) env.PATH = `${standins}${path.delimiter}${env.PATH}`;
    const lead = winjob
      ? spawn(winjob, ['run', name, BASH, p('lead.sh')], { cwd: d, env, stdio: 'ignore', windowsHide: true })
      : spawn(BASH, [p('lead.sh')], { cwd: d, env, detached: true, stdio: 'ignore' });
    stops.push(() => (winjob ? spawnSync(winjob, ['kill', name]) : process.kill(-lead.pid, 'SIGKILL')));
    const empty = () => (winjob ? lead.exitCode !== null : gone(-lead.pid)); // gone(-pgid): no process in the group
    const read = (f) => { try { return fs.readFileSync(path.join(d, 'io', f), 'utf8'); } catch { return null; } };
    return { d, p, empty, read };
  } };
}

test('a run past its time limit with no worker stops itself: a line in its log and exit 124 first, then all of it (#224)', { timeout: 90_000 }, async (t) => {
  const runs = leads(t);
  const pidFile = posix(path.join(runs.dir('busy'), 'pid'));
  // A busy grandchild of the lead (lead.sh, run.sh, node), and the job waiting on it. This node by its path:
  // the run's PATH is the isolated one, which has no node on some machines (a Mac's, #239).
  const run = runs.lead(`P='${pidFile}' '${posix(process.execPath)}' -e "require('fs').writeFileSync(process.env.P, String(process.pid)); setInterval(() => {}, 1000)" & wait`, 2);
  await untilTrue(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== '');
  const busy = Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => { try { process.kill(busy, 'SIGKILL'); } catch {} });
  await untilTrue(() => run.read('exit') !== null, 30_000).catch(() => assert.fail(`no exit past its limit: the run went on (${run.read('out')})`));
  // Its line is there once its exit is: a worker reads the output once more when it sees the exit.
  assert.match(run.read('out'), /\n\[jobq\] past its time limit \(2 s\): stopped\n/);
  assert.equal(run.read('exit'), '124\n');
  await untilTrue(() => gone(busy), 15_000);
  await untilTrue(run.empty, 30_000); // the watchdog last: on Linux and macOS it sends KILL 10 s after TERM, then is gone
});

// #224: a run's own limit is the server's 5 min later: its max + 5, else the 12-h default + 5.
test('a run\'s own time limit: its max + 5 min, else the 12-h default + 5 (#224)', () => {
  assert.deepEqual([dockerEnv({}, 30).JOBQ_TIMEOUT, dockerEnv({}, 0).JOBQ_TIMEOUT, dockerEnv({}, 29.5).JOBQ_TIMEOUT], ['35', '725', '35']);
  for (const limit of [undefined, 0, NaN]) assert.throws(() => leadScript({ script: 's', out: 'o', exit: 'e', limit }), new RegExp(`a run's time limit is a number of seconds, not ${limit}`)); // #239
});

test('a run that ends on its own leaves no watchdog behind, and its exit is its own (#224)', { timeout: 60_000 }, async (t) => {
  const run = leads(t).lead('echo hi; exit 3', 600);
  await untilTrue(() => run.read('exit') !== null);
  // Its watchdog's sleep (600 s) gone with it: nothing of the run is left. On Windows the holder
  // ended, which it does only once nothing of the job runs.
  await untilTrue(run.empty, 10_000).catch(() => assert.fail('the watchdog stayed after the run ended'));
  assert.deepEqual([run.read('exit'), run.read('out')], ['3\n', 'hi\n']);
});

// The job ends just as its limit comes, eight at once, each a little later than the last (0.7 s to
// 1.05 s, around a 1-s limit): each one's exit is written once, by whichever came first. A 124 always comes with its line, and an exit of its own never with it.
test('a run that ends just as its time limit comes: its exit is decided once, by the first (#224)', { timeout: 120_000 }, async (t) => {
  const lots = leads(t);
  const runs = Array.from({ length: 8 }, (_, i) => lots.lead(`sleep ${(0.7 + i * 0.05).toFixed(2)}`, 1));
  await Promise.all(runs.map((r) => untilTrue(r.empty, 60_000)));
  const seen = runs.map((r) => {
    const said = /past its time limit/.test(r.read('out') ?? '');
    assert.ok(['0\n', '124\n'].includes(r.read('exit')), `exit ${JSON.stringify(r.read('exit'))}`);
    assert.equal(r.read('exit') === '124\n', said, `exit ${r.read('exit').trim()}, ${said ? '' : 'not '}said: written twice`);
    assert.equal(fs.existsSync(path.join(r.d, 'io', 'exit.tmp')), false);
    return said ? 124 : 0;
  });
  // Which comes first depends on the machine's load, so both are not asserted here: the two tests
  // below hold each order with stand-ins, with no timing (#239).
  t.diagnostic(`exits: ${seen.join(' ')}`);
});

// A stand-in, first on the run's PATH, that runs the real one (found on the rest of PATH) around a check.
function standin(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), ['#!/bin/bash', `real=$(PATH=\${PATH#*:} command -v ${name})`, 'io=$(dirname "$1")', body, ''].join('\n'), { mode: 0o755 });
  return posix(dir);
}

// #239: the watchdog's 124 is moved into place only once its line is in the output: a stand-in mv
// looks at the output when the exit it moves is 124.
test('the watchdog\'s line is in the output before its exit is: checked at the exit\'s move (#239)', { timeout: 60_000 }, async (t) => {
  const runs = leads(t);
  const mv = standin(path.join(runs.dir('mv'), 'bin'), 'mv', '[ "$(cat "$1" 2>/dev/null)" = 124 ] && ! grep -q "past its time limit" "$io/out" && : > "$io/order-broken"\nexec "$real" "$@"');
  const run = runs.lead('sleep 60', 1, { standins: mv });
  await untilTrue(() => run.read('exit') !== null, 30_000);
  assert.equal(run.read('exit'), '124\n');
  assert.equal(run.read('order-broken'), null, 'the exit was moved before the line was written');
  await untilTrue(run.empty, 30_000);
});

// #239: a job that ends while the watchdog holds the claim (a stand-in mkdir holds it until the lead
// has tried its own) does not stop the watchdog halfway: its line and 124 still come.
test('a job that ends while the watchdog holds the claim leaves it its line and its 124 (#239)', { timeout: 60_000 }, async (t) => {
  const runs = leads(t);
  const mkdir = standin(path.join(runs.dir('mkdir'), 'bin'), 'mkdir', 'if "$real" "$@"; then : > "$io/claimed"; while [ ! -e "$io/tried" ]; do sleep 0.1; done; exit 0; fi\n: > "$io/tried"; exit 1');
  const run = runs.lead('while [ ! -e io/claimed ]; do sleep 0.1; done', 1, { standins: mkdir }); // it ends once the watchdog has the claim (the run's folder is its cwd)
  await untilTrue(() => run.read('exit') !== null, 30_000).catch(() => assert.fail(`no exit: the watchdog was stopped halfway (${run.read('out')})`));
  assert.equal(run.read('exit'), '124\n');
  assert.match(run.read('out'), /past its time limit \(1 s\): stopped/);
  await untilTrue(run.empty, 30_000);
});

// #239: a lead gone with no exit (its bash killed by pid, or by the OOM killer) is a broken run: its
// watchdog stops what is left of it at once and says so, so nothing holds the run alive until its limit.
test('a lead gone with no exit: its watchdog stops what is left of the run at once, and says so (#239)', { timeout: 60_000 }, async (t) => {
  const runs = leads(t);
  for (const both of [false, true]) {
    const run = runs.lead('echo $PPID $$ > io/pids; exec sleep 300', 600);
    await untilTrue(() => /^\d+ \d+\n$/.test(run.read('pids') ?? ''));
    const [lead, job] = run.read('pids').trim().split(' ');
    // By the pids bash knows them by (on Windows, msys's), as a kill of chosen pids would.
    assert.equal(spawnSync(BASH, ['-c', `kill -KILL ${lead}${both ? ` ${job}` : ''}`]).status, 0);
    await untilTrue(run.empty, 20_000).catch(() => assert.fail(`the run stayed alive with its lead gone (${both ? 'lead and job' : 'the lead'} killed)`));
    assert.equal(run.read('exit'), null); // no exit: its worker reports it lost
    assert.match(run.read('out'), /\n\[jobq\] its lead is gone with no exit: stopped\n/);
  }
});

// #189: a real worker gives its runs its bash folder: a command's nested bash is the worker's, with a
// stand-in bash first on the worker's PATH.
test('a worker\'s run starts the command\'s own bash scripts on the worker\'s bash (#189)', { skip: process.platform === 'win32' && 'Windows: the runScript test above covers it (one PATH key here)', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const wrong = path.join(w.dir, 'wrong');
  fs.mkdirSync(wrong);
  fs.writeFileSync(path.join(wrong, 'bash'), '#!/bin/sh\necho "the bash on PATH ran"\nexit 97\n', { mode: 0o755 });
  const bash = spawnSync(BASH, ['-c', 'printf %s "$BASH"'], { encoding: 'utf8' }).stdout; // by its path, as cfg.bash
  const k = worker(t, w, { extra: { bash }, env: { PATH: `${wrong}${path.delimiter}${isolatedPath()}` } });
  const id = (await w.submit({ cmd: `bash -c 'echo "nested on $BASH"'` })).json.id;
  await settled(w, id);
  assert.equal(await logOf(w, id), `nested on ${bash}\n`, k.out());
});

// #292: a folder of links to every program on this PATH but those named (node stays): a run that finds
// no pnpm, corepack or npx on any machine, whatever is installed there.
function pathWithout(t, names) {
  const d = tmp(t, 'path');
  for (const dir of isolatedPath().split(path.delimiter)) {
    let list = [];
    try { list = fs.readdirSync(dir); } catch {}
    for (const f of list) {
      if (names.includes(f)) continue;
      try { fs.accessSync(path.join(dir, f), fs.constants.X_OK); fs.symlinkSync(path.join(dir, f), path.join(d, f)); } catch {} // the first on PATH wins
    }
  }
  return d;
}
// #292: a run of `cd app && pnpm --version` in a commit whose app/ has a pnpm lockfile and a package.json
// naming pm (or none), on a worker whose PATH has only the stand-ins named in `have` of corepack, npx and
// pnpm. Each stand-in writes its call (args, folder, the env corepack and npx get) and acts as pnpm:
// install makes node_modules, --version says 10.15.0.
async function pmRun(t, { pm, have }) {
  const w = await world(t);
  await w.on('m1');
  fs.mkdirSync(path.join(w.work, 'app'));
  fs.writeFileSync(path.join(w.work, 'app', 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  fs.writeFileSync(path.join(w.work, 'app', 'package.json'), JSON.stringify(pm ? { name: 'app', packageManager: pm } : { name: 'app' }));
  fs.writeFileSync(path.join(w.work, '.gitignore'), 'node_modules/\n'); // as a repo's: its install stays for the slot's next run
  sh(w.work, 'add', '.');
  sh(w.work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'pnpm');
  sh(w.work, 'push', '-q', w.origin, 'HEAD:refs/heads/main');
  const sa = tmp(t, 'pm');
  const callFile = path.join(sa, 'calls');
  const skip = { corepack: 1, npx: 2, pnpm: 0 }; // corepack pnpm@x …, npx --yes pnpm@x …
  for (const n of have) fs.writeFileSync(path.join(sa, n), `#!/bin/sh\necho "${n} $* in \${PWD##*/} home=$COREPACK_HOME prompt=$COREPACK_ENABLE_DOWNLOAD_PROMPT pin=$COREPACK_ENABLE_AUTO_PIN npm=$npm_config_cache" >> '${callFile}'\nshift ${skip[n]}\ncase "$1" in install) mkdir -p node_modules;; --version) echo 10.15.0;; esac\n`, { mode: 0o755 });
  const k = worker(t, w, { env: { PATH: `${sa}${path.delimiter}${pathWithout(t, ['corepack', 'npx', 'pnpm'])}` } });
  const run = async (key) => {
    const id = (await w.submit({ sha: sh(w.work, 'rev-parse', 'HEAD'), cmd: 'cd app && pnpm --version', key })).json.id;
    await telling(settled(w, id), k);
    return { log: await logOf(w, id), job: await w.job(id) };
  };
  const calls = () => (fs.existsSync(callFile) ? fs.readFileSync(callFile, 'utf8') : '');
  return { ...(await run('one')), calls: calls(), callsNow: calls, again: () => run('two'), cache: `${k.home.replace(/\\/g, '/')}/cache/`, sa, k };
}
const NO_LINKS = process.platform === 'win32' && 'Windows: no links for a plain user (the PC has pnpm on PATH)';

test('pnpmOf: nothing with no pnpm lockfile; the lockfile folder\'s packageManager, else the top one\'s; anything but pnpm@x.y.z counts as none (#292)', (t) => {
  const slot = path.join(tmp(t, 'slot'), 'app-s1');
  const pkg = (dir, pm) => fs.writeFileSync(path.join(slot, dir, 'package.json'), JSON.stringify({ packageManager: pm }));
  fs.mkdirSync(path.join(slot, 'app'), { recursive: true });
  fs.writeFileSync(path.join(slot, 'package-lock.json'), '{}');
  assert.equal(pnpmOf(slot), null);
  fs.writeFileSync(path.join(slot, 'app', 'pnpm-lock.yaml'), 'v: 1');
  assert.deepEqual(pnpmOf(slot), { pm: null });
  pkg('.', 'pnpm@8.0.0');
  assert.deepEqual(pnpmOf(slot), { pm: 'pnpm@8.0.0' });
  pkg('app', 'pnpm@9.1.0+sha512.ab12');
  assert.deepEqual(pnpmOf(slot), { pm: 'pnpm@9.1.0+sha512.ab12' });
  for (const bad of ['pnpm@9', 'pnpm@latest', "pnpm@9.1.0'; rm -rf ~", 'yarn@4.0.0']) {
    pkg('app', bad);
    assert.deepEqual(pnpmOf(slot), { pm: 'pnpm@8.0.0' }, bad);
  }
});

test('runScript: a pnpm wanted with neither corepack nor npx on PATH stops the run with 127 and says so (#292)', { skip: NO_LINKS }, (t) => {
  const d = tmp(t, 'nopm');
  const p = (f) => path.join(d, f).replace(/\\/g, '/');
  fs.writeFileSync(path.join(d, 'cmd.sh'), 'echo ran\n');
  fs.writeFileSync(path.join(d, 'keep.txt'), '');
  fs.writeFileSync(path.join(d, 'run.sh'), runScript({ pnpm: { pm: 'pnpm@9.1.0' }, pmDir: p('pm'), pmCache: p('cache'), cmdFile: p('cmd.sh'), keepFile: p('keep.txt'), keepDir: p('keep') }));
  const r = spawnSync(BASH, [p('run.sh')], { cwd: d, env: { ...childEnv(d), PATH: pathWithout(t, ['corepack', 'npx', 'pnpm']) }, encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [127, '', '[jobq] pnpm: pnpm@9.1.0 wanted, but neither corepack nor npx is on PATH\n']);
});

test('a pnpm lockfile whose package.json names pnpm@x, on a machine with no pnpm: the install and the job run that pnpm through corepack, its home in the repo\'s cache, no prompt (#292)', { skip: NO_LINKS, timeout: 60_000 }, async (t) => {
  const r = await pmRun(t, { pm: 'pnpm@10.15.0', have: ['corepack', 'npx'] });
  assert.equal(r.log.split('\n').find((l) => l.startsWith('[jobq] pnpm')), '[jobq] pnpm: pnpm@10.15.0 via corepack', r.log + r.k.out());
  assert.match(r.log, /\n10\.15\.0\n$/);
  assert.equal(r.job.state, 'done');
  const home = new RegExp(`home=${r.cache}[0-9a-f]{64}/corepack prompt=0 pin=0 npm=\n`);
  const lines = r.calls.split('\n').filter(Boolean);
  assert.deepEqual(lines.map((l) => l.replace(/ home=.*/, '')), ['corepack pnpm@10.15.0 install --frozen-lockfile in app', 'corepack pnpm@10.15.0 --version in app'], r.calls);
  for (const l of lines) assert.match(l + '\n', home);
  // Run again in the same slot: no install (its lockfile is the same), and the job's pnpm is still the named one.
  const again = await r.again();
  assert.match(again.log, /^\[jobq\] pnpm: pnpm@10\.15\.0 via corepack\n10\.15\.0\n$/, again.log + r.k.out());
  assert.deepEqual(r.callsNow().split('\n').filter(Boolean).slice(2).map((l) => l.replace(/ home=.*/, '')), ['corepack pnpm@10.15.0 --version in app']);
});

test('no corepack: the named pnpm runs through npx, its cache in the repo\'s cache; corepack\'s +sha suffix is left for npx (#292)', { skip: NO_LINKS, timeout: 60_000 }, async (t) => {
  const r = await pmRun(t, { pm: 'pnpm@10.15.0+sha512.0123abc', have: ['npx'] });
  assert.match(r.log, /^\[jobq\] pnpm: pnpm@10\.15\.0 via npx$/m, r.log + r.k.out());
  assert.equal(r.job.state, 'done');
  const lines = r.calls.split('\n').filter(Boolean);
  assert.deepEqual(lines.map((l) => l.replace(/ home=.*/, '')), ['npx --yes pnpm@10.15.0 install --frozen-lockfile in app', 'npx --yes pnpm@10.15.0 --version in app'], r.calls);
  for (const l of lines) assert.match(l, new RegExp(`npm=${r.cache}[0-9a-f]{64}/npx$`));
});

test('none named: a pnpm on PATH runs as it is; with none, the latest through corepack (#292)', { skip: NO_LINKS, timeout: 90_000 }, async (t) => {
  const own = await pmRun(t, { pm: null, have: ['pnpm', 'corepack'] });
  assert.match(own.log, new RegExp(`^\\[jobq\\] pnpm: from PATH \\(${own.sa.replace(/\\/g, '/')}/pnpm\\)$`, 'm'), own.log + own.k.out());
  assert.deepEqual(own.calls.split('\n').filter(Boolean).map((l) => l.replace(/ home=.*/, '')), ['pnpm install --frozen-lockfile in app', 'pnpm --version in app']);
  const latest = await pmRun(t, { pm: 'yarn@4.0.0', have: ['corepack'] }); // not a pnpm: as none named
  assert.match(latest.log, /^\[jobq\] pnpm: pnpm@latest via corepack$/m, latest.log + latest.k.out());
  assert.deepEqual(latest.calls.split('\n').filter(Boolean).map((l) => l.replace(/ home=.*/, '')), ['corepack pnpm@latest install --frozen-lockfile in app', 'corepack pnpm@latest --version in app']);
});

test('runScript: the prelude is sourced first, its names reach the command; one that fails stops the run (#32)', (t) => {
  const d = tmp(t, 'prelude');
  const p = (f) => path.join(d, f).replace(/\\/g, '/');
  fs.writeFileSync(path.join(d, 'cmd.sh'), 'echo "port $MY_PORT"\n');
  fs.writeFileSync(path.join(d, 'keep.txt'), '');
  fs.writeFileSync(path.join(d, 'prelude.sh'), 'export MY_PORT=$JOBQ_PORT\n');
  const s = runScript({ prelude: '/r/prelude.sh', installs: [{ dir: '/s', tool: 'npm', hash: 'h', hashFile: '/h' }], cmdFile: '/r/cmd.sh', keepFile: '/r/keep.txt', keepDir: '/r/keep' });
  assert.ok(s.indexOf("'/r/prelude.sh'") < s.indexOf('npm ci')); // before the installs too
  const runWith = (prelude) => {
    fs.writeFileSync(path.join(d, 'run.sh'), runScript({ prelude, cmdFile: p('cmd.sh'), keepFile: p('keep.txt'), keepDir: p('keep') }));
    return spawnSync(BASH, [p('run.sh')], { cwd: d, env: { ...childEnv(d), JOBQ_PORT: '20200' }, encoding: 'utf8' });
  };
  const ok = runWith(p('prelude.sh'));
  assert.deepEqual([ok.status, ok.stdout], [0, 'port 20200\n'], ok.stderr);
  assert.equal(runWith(null).stdout, 'port \n');
  fs.writeFileSync(path.join(d, 'prelude.sh'), 'export MY_PORT=1; false\n');
  const bad = runWith(p('prelude.sh'));
  assert.deepEqual([bad.status, bad.stdout], [1, '']);
  assert.match(bad.stderr, /\[jobq\] the prelude failed/);
  assert.equal(runWith(p('missing.sh')).status, 1);
});

test('runScript: an install that fails stops the job; pnpm\'s ignored builds go on', () => {
  const s = runScript({ installs: [{ dir: '/s/app', tool: 'pnpm', hash: 'h1', hashFile: '/s.locks/app.hash' }, { dir: '/s', tool: 'npm', hash: 'h2', hashFile: '/s.locks/_root.hash' }], cmdFile: '/r/cmd.sh', keepFile: '/r/keep.txt', keepDir: '/r/keep' });
  assert.match(s, /pnpm install --frozen-lockfile/);
  assert.match(s, /ERR_PNPM_IGNORED_BUILDS; then git checkout -- pnpm-workspace.yaml; else exit \$rc/);
  assert.match(s, /npm ci --no-audit --no-fund \|\| exit \$\?/);
  assert.ok(s.indexOf("printf %s 'h2' > '/s.locks/_root.hash'") < s.indexOf(`"$BASH" '/r/cmd.sh'`));
});

// A docker worker's project-specific parts, all from its config (#52): a Windows PC's as an example.
const DOCKER = {
  image: 'app-runner', imageFiles: ['tools/runner/Dockerfile', 'package-lock.json'], imageLabel: 'app.runner=1', hostname: 'runner',
  volumes: ['app-nuget:/root/.nuget/packages', 'app-cache:/cache'], entry: { spec: ['run-job', 'specs'], other: ['run-job', 'other'] },
  env: { CI: '', RUNNER_TIMEOUT: '$JOBQ_TIMEOUT', ALSO: 'port ${JOBQ_PORT}, none $JOBQ_NOSUCH.' },
};

test('systemd and docker: capped; a container\'s image, hostname, volumes, command and env come from the worker config (#52)', () => {
  const sd = systemdArgs({ unit: 'jobq-4-1', cap: 6, bash: 'bash', script: '/r/run.sh' });
  assert.deepEqual(sd.slice(0, 7), ['--user', '--scope', '--quiet', '--unit=jobq-4-1', '--slice=jobq.slice', '-p', 'CPUQuota=750%']);
  assert.ok(sd.includes('DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent/jobq-no-session-bus'));
  const dk = dockerArgs({ name: 'jobq-pc-4-1-0123456789ab', machine: 'pc', home: 'C:/jobq/pc', run: 'pc-4-1-0123456789ab', image: 'app-runner:abc', cpus: 4, slot: 'E:/s', shDir: 'E:/r/sh', ioDir: 'E:/r/io', keepDir: 'E:/r/keep', env: { A: '1' }, kind: 'spec', docker: DOCKER });
  for (const f of ['-d', '--init', '--cpus=4', '--memory=8g', '--memory-swap=8g', '--pids-limit=4096', '--cpu-shares=256', '--shm-size=1g', 'jobq.machine=pc', 'jobq.home=C:/jobq/pc', 'jobq.run=pc-4-1-0123456789ab', 'type=bind,src=E:/s,dst=/src,readonly', 'app-cache:/cache', 'app-nuget:/root/.nuget/packages', 'A=1'])
    assert.ok(dk.includes(f), f);
  assert.deepEqual(dk.slice(dk.indexOf('--hostname'), dk.indexOf('--hostname') + 2), ['--hostname', 'runner']);
  assert.deepEqual(dk.slice(-5), ['app-runner:abc', 'run-job', 'specs', 'bash', '/jobq/lead.sh']);
  assert.deepEqual(dockerArgs({ name: 'n', machine: 'pc', run: '1-1', image: 'i', cpus: 2, slot: 's', shDir: 'h', ioDir: 'io', keepDir: 'k', env: {}, kind: 'unit', docker: DOCKER }).slice(-5), ['i', 'run-job', 'other', 'bash', '/jobq/lead.sh']);
  // #91: the container is the daemon's, not the worker's: detached, no stdin, kept until the worker
  // has its exit (no --rm); its output and exit go to the run's io folder, written from inside.
  for (const f of ['-i', '--rm', '-a']) assert.ok(!dk.includes(f), f);
  assert.ok(dk.includes('type=bind,src=E:/r/io,dst=/jobq-io'), dk.join(' '));
  // With none of them: no hostname, no volumes, the image's own command; the limits' defaults.
  const bare = dockerArgs({ name: 'n', machine: 'pc', run: '1-1', image: 'i', cpus: 2, slot: 's', shDir: 'h', ioDir: 'io', keepDir: 'k', env: {}, kind: 'unit', docker: {} });
  assert.deepEqual([bare.includes('--hostname'), bare.includes('-v'), bare.slice(-3)], [false, false, ['i', 'bash', '/jobq/lead.sh']]);
  const small = dockerArgs({ name: 'n', machine: 'pc', run: '1-1', image: 'i', cpus: 2, slot: 's', shDir: 'h', ioDir: 'io', keepDir: 'k', env: {}, kind: 'unit', docker: { memory: '2g', pids: 100, shares: 512 } });
  for (const f of ['--memory=2g', '--memory-swap=2g', '--pids-limit=100', '--cpu-shares=512']) assert.ok(small.includes(f), f);
  // Into a container: only jobq's names for the run (#32), JOBQ_TIMEOUT (its max + 5 min, else 12 h + 5), and the config's env, which may name them.
  assert.deepEqual(dockerEnv({ JOBQ_PORT: '20000', JOBQ_RUN: 'pc-4-1', PATH: '/bin', HOME: '/h' }, 30, DOCKER.env), { JOBQ_PORT: '20000', JOBQ_RUN: 'pc-4-1', JOBQ_TIMEOUT: '35', CI: '', RUNNER_TIMEOUT: '35', ALSO: 'port 20000, none .' });
  assert.deepEqual(dockerEnv({}, 0), { JOBQ_TIMEOUT: '725' });
  // A pair's folder (#47): mounted at /pair, and the run's JOBQ_PAIR names it there.
  const pk = dockerArgs({ name: 'jobq-pc-5-1', machine: 'pc', run: '5-1', image: 'i', cpus: 4, slot: 'E:/s', shDir: 'E:/r/sh', ioDir: 'E:/r/io', keepDir: 'E:/r/keep', pairDir: 'E:/h/pairs/4', env: {}, kind: 'build', docker: {} });
  assert.ok(pk.includes('type=bind,src=E:/h/pairs/4,dst=/pair'), pk.join(' '));
  assert.equal(dockerEnv({ JOBQ_PAIR: 'E:/h/pairs/4' }, 0).JOBQ_PAIR, '/pair');
});

test('a docker worker needs its image and the files that make it; the config is checked at the start (#52)', (t) => {
  const d = tmp(t, 'cfg');
  const cfg = (o) => {
    const f = path.join(d, `w${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(f, JSON.stringify({ machine: 'pc', url: 'http://x', tokenFile: 't', home: 'h', runner: 'docker', ...o }));
    return f;
  };
  assert.throws(() => loadConfig(cfg({ docker: {} })), /docker\.image: the image's name, and docker\.imageFiles: the files of the job's tree it is built from/);
  assert.throws(() => loadConfig(cfg({ docker: { image: 'x', imageFiles: [] } })), /docker\.imageFiles/);
  assert.throws(() => loadConfig(cfg({ docker: { imageFiles: ['Dockerfile'] } })), /docker\.image: the image's name/);
  assert.throws(() => loadConfig(cfg({ docker: { image: 'x', imageFiles: ['Dockerfile'], entry: { spec: 'run-job' } } })), /docker\.entry: a command \(a list\) per kind/);
  assert.equal(loadConfig(cfg({ docker: DOCKER })).docker.image, 'app-runner');
  assert.equal(loadConfig(cfg({ runner: 'plain' })).runner, 'plain'); // only a docker worker needs them
});

test('jobEnv: JOBQ_PAIR is the folder of the run\'s pair, under the worker\'s home; prunePairs keeps the listed and the used ones only (#47)', (t) => {
  assert.equal(jobEnv({}, { home: '/w/home' }, { cost: 2, cap: 2, port: null, pair: 41 }).JOBQ_PAIR, '/w/home/pairs/41');
  assert.equal('JOBQ_PAIR' in jobEnv({}, { home: '/w/home' }, { cost: 2, cap: 2, port: null, pair: null }), false); // no pair
  const d = tmp(t, 'pairs');
  for (const n of ['3', '4', '5', '6']) fs.mkdirSync(path.join(d, n, 'deep'), { recursive: true });
  fs.writeFileSync(path.join(d, 'note.txt'), 'not a pair');
  prunePairs(d, [4], new Set([5]));
  assert.deepEqual(fs.readdirSync(d).sort(), ['4', '5', 'note.txt']);
  prunePairs(path.join(d, 'none'), [], new Set()); // no pairs folder yet: nothing to do
});

test('prunePairs: a folder it cannot delete is said and skipped, never thrown, so the beat goes on (review B2)', (t) => {
  const d = tmp(t, 'pairs2');
  for (const n of ['6', '7']) fs.mkdirSync(path.join(d, n));
  const said = [];
  const rm = (p, o) => {
    if (path.basename(p) === '6') throw new Error('EPERM: operation not permitted');
    fs.rmSync(p, o);
  };
  prunePairs(d, [], new Set(), { rm, say: (s) => said.push(s) });
  assert.deepEqual(fs.readdirSync(d), ['6']);
  assert.equal(said.length, 1);
  assert.match(said[0], /pair 6: .*EPERM/);
  const file = path.join(d, 'not-a-folder');
  fs.writeFileSync(file, '');
  prunePairs(file, [], new Set(), { say: (s) => said.push(s) }); // its read fails: said, not thrown
  assert.equal(said.length, 2);
});

test('imageTag: the image\'s name and a hash of its files, CR or not (#52)', (t) => {
  const d = tmp(t, 'tag');
  const files = ['Dockerfile', 'job.sh', 'package-lock.json'].map((f) => path.join(d, f));
  files.forEach((f, i) => fs.writeFileSync(f, `line ${i}\nnext\n`));
  const a = imageTag('app-runner', files);
  files.forEach((f, i) => fs.writeFileSync(f, `line ${i}\r\nnext\r\n`));
  assert.equal(imageTag('app-runner', files), a);
  assert.match(a, /^app-runner:[0-9a-f]{12}$/);
  fs.writeFileSync(files[2], 'changed\n');
  assert.notEqual(imageTag('app-runner', files), a);
});

test('vitals parsers: nvidia-smi, a key=value temps file, pmset', () => {
  assert.deepEqual(parseNvidia('61, 35, 0x0000000000000000, 6141, 8188, 210, 3105\n'), { gpuTemp: 61, gpuLoad: 35, gpuMemPct: 75, gpuClockPct: 7, gpuThrottled: false });
  assert.equal(parseNvidia('61, 35, 0x0000000000000000, [N/A], [N/A]').gpuMemPct, null); // #401
  assert.equal(parseNvidia('88, 99, 0x0000000000000020').gpuThrottled, true);
  assert.deepEqual(parseKvTemps('cpu=74 gpu=0 fan1=2900 fan2=3100'), { cpuTemp: 74, fans: [2900, 3100] });
  assert.equal(parsePmset('CPU_Speed_Limit \t= 80'), true);
  assert.equal(parsePmset('CPU_Speed_Limit \t= 100'), false);
});

// ---- a real worker process
function worker(t, w, { url, name = 'w1', home = path.join(w.dir, `home-${name}`), beatMs = 150, extra = {}, cwd, env = {}, nodeArgs = [], script = WORKER } = {}) {
  const tokenFile = path.join(w.dir, `m1-token-${name}`);
  fs.writeFileSync(tokenFile, TOK.m1 + '\n');
  const cfgFile = path.join(w.dir, `worker-${name}.json`);
  // Its checks find no tool of this machine's at a fixed path either: a laptop's own nvidia-smi took 4 to
  // 18 s to answer, and a test waited 20 s for the worker's first report.
  const cfg = { machine: 'm1', url: url ?? w.base, tokenFile, home, runner: 'plain', bash: BASH, tmp: path.join(w.dir, 'jobtmp'), beatMs, vitals: 'none', env: { JOBQ_CAPS_SYSROOT: path.join(w.dir, 'no-system').replace(/\\/g, '/') }, ...extra };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  // A gh that is there and cannot run: a worker without one downloads it, and no test goes to the internet.
  const gh = path.join(home, 'tools/bin', process.platform === 'win32' ? 'gh.exe' : 'gh');
  if (!fs.existsSync(gh)) fs.mkdirSync(gh, { recursive: true });
  const penv = { ...childEnv(path.join(w.dir, `profile-${name}`)), ...env };
  assertIsolatedEnv(penv, `worker ${name}`);
  const p = spawn(process.execPath, ['--no-warnings', ...nodeArgs, script, cfgFile], { cwd, env: penv, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  const exited = new Promise((r) => p.on('exit', r));
  const kill = async () => {
    if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
    await exited;
  };
  w.ends.push(kill);
  // What its checks found, as the server has it, and what it said: never a path in the real profile.
  w.guards.push(async () => {
    const m1 = (await w.api('GET', '/api/state')).json?.machines?.find((m) => m.name === 'm1');
    assertNoRealProfile(JSON.stringify(m1?.caps ?? []), `worker ${name}'s checks`);
    assertNoRealProfile(out, `worker ${name}'s output`);
  });
  return { p, home, kill, out: () => out };
}
const logOf = async (w, id, attempt) => (await w.api('GET', `/api/jobs/${id}/log${attempt ? `?attempt=${attempt}` : ''}`)).text;
const settled = (w, id, states = ['done', 'failed', 'cancelled'], ms) => w.until(async () => states.includes((await w.job(id)).state), ms);
// A wait whose red carries the worker's output: what it did instead (#212).
const telling = (wait, k) => wait.catch((e) => { e.message += `\n--- the worker's output:\n${k.out()}`; throw e; });

// The live processes whose command line names `dir`, by pid and command (this query's own left out).
const procsNaming = (dir) => {
  if (process.platform === 'win32') {
    const q = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('/', '\\').Contains('${dir.replace(/'/g, "''")}') -and $_.CommandLine -notmatch 'Get-CimInstance' } | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`;
    return execFileSync('powershell.exe', ['-NoProfile', '-Command', q], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
  }
  return execFileSync('ps', ['-A', '-o', 'pid=,args='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(dir));
};

// #444: both halves with a real worker. Its command prints what an install would read, then ends as
// Playwright does with no browser.
test('a real run clears no browser, and one that found none says so to the server (#444)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const browsers = path.join(w.dir, 'pw').replace(/\\/g, '/');
  fs.mkdirSync(path.join(browsers, 'chromium-1', 'x'), { recursive: true });
  fs.writeFileSync(path.join(browsers, 'chromium-1', 'INSTALLATION_COMPLETE'), '');
  fs.writeFileSync(path.join(browsers, 'chromium-1', 'x', 'chrome'), '#!/bin/sh\necho "Chromium 1.2.3"\n', { mode: 0o755 });
  const k = worker(t, w, { extra: { env: { JOBQ_CAPS_SYSROOT: `${w.dir}/no-system`.replace(/\\/g, '/'), PLAYWRIGHT_BROWSERS_PATH: browsers } } });
  const id = (await w.submit({ needs: ['browser'], cmd: `echo "clears: [$PLAYWRIGHT_SKIP_BROWSER_GC]"; echo "Error: browserType.launch: Executable doesn't exist at $PLAYWRIGHT_BROWSERS_PATH/chromium-2/chrome"; exit 1` })).json.id;
  await telling(settled(w, id), k);
  assert.match(await logOf(w, id), /^clears: \[1\]$/m);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.exit, j.reason], ['failed', 1, 'the m1 had no chromium-2; no other machine that is on can run it']);
});

// #249: a test that ends with its run still going (a red one, mid-run) leaves no process behind: the
// world's cleanup stops the runs its workers left, not only the workers. Before, such a run lived on
// until its time limit, 12 h 5 min (about 160 bash processes on a PC on 15 Dec).
test('a test that ends mid-run leaves no process of its world behind (#249)', { timeout: 180_000 }, async (t) => {
  let dir;
  await t.test('it ends while its run goes on', async (t2) => {
    const w = await world(t2);
    dir = w.dir;
    await w.on('m1');
    const k = worker(t2, w);
    const id = (await w.submit({ cmd: 'echo start; while :; do sleep 0.1; done' })).json.id;
    await telling(w.until(async () => /start/.test(await logOf(w, id)), 120_000), k);
    // Its worker has saved it: what a worker's state.json lists is what the cleanup stops.
    await telling(w.until(() => /"runs":\[\{/.test(fs.existsSync(path.join(k.home, 'state.json')) ? fs.readFileSync(path.join(k.home, 'state.json'), 'utf8') : ''), 20_000), k);
  });
  assert.deepEqual(procsNaming(dir), [], `processes of the ended test's world (${dir}) are still running`);
});

// #253: a run's CPU set. A time quota alone let a browser's thread pool spread over every CPU, use up
// its quota early in each period and stall. Read from each run's own /proc: what its leader was given
// and its children (the grep) inherit.
const LINUX_SETS = process.platform !== 'linux' && 'CPU sets are Linux only (taskset): the Mac has no hard affinity';
const allowedIn = (text) => /Cpus_allowed_list:\s*(\S+)/.exec(text ?? '')?.[1] ?? null;
const cpusOf = (s) => s.split(',').flatMap((p) => {
  const [a, b = a] = p.split('-').map(Number);
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
});
const ownCpus = () => cpusOf(allowedIn(fs.readFileSync('/proc/self/status', 'utf8')));
const perCore = () => cpusOf(fs.readFileSync('/sys/devices/system/cpu/cpu0/topology/thread_siblings_list', 'utf8').trim()).length;
// A run that says its set, then waits for its file.
const saysSet = (go) => `grep Cpus_allowed_list /proc/self/status; while [ ! -e '${go}' ]; do sleep 0.1; done`;
const setSaid = async (w, k, id) => {
  await telling(w.until(async () => allowedIn(await logOf(w, id)) !== null, 60_000), k);
  return cpusOf(allowedIn(await logOf(w, id)));
};
const unlisted = (w, k, id) => telling(w.until(() => !JSON.parse(fs.readFileSync(path.join(k.home, 'state.json'), 'utf8')).runs.some((r) => r.id === id), 30_000), k);

test('a run\'s threads stay on its CPU set: exactly its claim, the set the server shows (#253, #268)', { skip: LINUX_SETS, timeout: 120_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const k = worker(t, w);
  const go = path.join(w.dir, 'go-a');
  const id = (await w.submit({ cores: 2, cmd: saysSet(go) })).json.id;
  const set = await setSaid(w, k, id);
  const all = ownCpus();
  assert.equal(set.length, Math.min(2, all.length), `a claim of 2 ran on CPUs ${set} of ${all}`);
  await telling(w.until(async () => (await w.job(id)).cpus != null, 30_000), k);
  assert.deepEqual(cpusOf((await w.job(id)).cpus), set);
  // #268: its beats say how its sets are cut, so the plan counts CPUs too.
  const v = JSON.parse(w.q.db.prepare('SELECT vitals FROM machines WHERE name = ?').get('m1').vitals);
  assert.equal(v.setCpus, all.length);
  fs.writeFileSync(go, '');
  await telling(settled(w, id), k);
});

test('two runs get sets apart; a set ended or cancelled is given back to the next run (#253)', { skip: LINUX_SETS || (ownCpus().length < 2 * perCore() && 'one core'), timeout: 180_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const k = worker(t, w);
  const run = async (name) => {
    const go = path.join(w.dir, `go-${name}`);
    const id = (await w.submit({ cores: 1, cmd: saysSet(go) })).json.id;
    return { id, go, set: await setSaid(w, k, id) };
  };
  const a = await run('a');
  const b = await run('b');
  assert.deepEqual(a.set.filter((c) => b.set.includes(c)), [], `a ${a.set}, b ${b.set}`);
  // The allocator's pick, not "the lowest": in a slot with a lone SMT half, a 1-CPU run takes that (#343).
  assert.deepEqual([a.set, b.set], [cpuSet(1, linuxCores(), []), cpuSet(1, linuxCores(), [a.set])]);
  // b ends on its own: c gets its set, not a's (a set kept by mistake would send c elsewhere).
  fs.writeFileSync(b.go, '');
  await telling(settled(w, b.id), k);
  await unlisted(w, k, b.id);
  const c = await run('c');
  assert.deepEqual(c.set, b.set);
  // c is cancelled: d gets its set.
  await w.api('POST', `/api/jobs/${c.id}/cancel`, {}, 'agents');
  await telling(settled(w, c.id), k);
  await unlisted(w, k, c.id);
  const d = await run('d');
  assert.deepEqual(d.set, b.set);
  for (const x of [a, d]) fs.writeFileSync(x.go, '');
});

// The 18:48 check (15 Dec, a laptop): CI hold #1041 had CPUs 0-5 and #1038, claimed after it, 0-3. The
// plan counts a CI hold as no CPUs of the sets (its process only waits: the runner's own job does the work,
// outside its tree), but the worker gave it a set of its 6 cores, so with every other CPU taken the next
// run's set landed on it. A CI hold runs with no set, as the plan counts it.
test('a CI hold runs with no CPU set, as the plan counts it; the next run takes the lowest CPUs (#312)', { skip: LINUX_SETS || (ownCpus().length < 2 * perCore() && 'one core'), timeout: 180_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const k = worker(t, w);
  const goCi = path.join(w.dir, 'go-ci');
  const script = path.join(w.dir, 'ci-hold.sh');
  fs.writeFileSync(script, saysSet(goCi) + '\n');
  w.config.ci.cmd = `bash ${script.replace(/\\/g, '/')}`;
  const hold = (await w.api('POST', '/api/ci/hold', { runner: 'tower', repo: 'site', job: 'build' }, 'ci1')).json.id;
  assert.deepEqual(await setSaid(w, k, hold), ownCpus()); // the worker's own CPUs: no set of its own
  const go = path.join(w.dir, 'go-a');
  const id = (await w.submit({ cores: 1, cmd: saysSet(go) })).json.id;
  const set = await setSaid(w, k, id);
  assert.deepEqual(set, cpuSet(1, linuxCores(), [])); // the allocator's first: nothing holds a set (#343)
  await telling(w.until(async () => (await w.job(id)).cpus != null, 30_000), k);
  assert.equal((await w.job(hold)).cpus, null);
  const m1 = (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1');
  assert.equal(m1.setsOverlap, false);
  for (const g of [goCi, go]) fs.writeFileSync(g, '');
  for (const x of [hold, id]) await telling(settled(w, x), k);
});

test('a restarted worker keeps a re-attached run\'s set, and the next run keeps off it (#253)', { skip: LINUX_SETS || (ownCpus().length < 2 * perCore() && 'one core'), timeout: 180_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const goA = path.join(w.dir, 'go-a');
  const idA = (await w.submit({ cores: 1, cmd: saysSet(goA) })).json.id;
  const setA = await setSaid(w, a, idA);
  await telling(w.until(() => /"cpus":\[/.test(fs.readFileSync(path.join(a.home, 'state.json'), 'utf8')), 20_000), a);
  await a.kill();
  const b = worker(t, w, { name: 'w2', home: a.home });
  await telling(w.until(() => new RegExp(`job ${idA} attempt 1: picked up again`).test(b.out()), 60_000), b);
  const goB = path.join(w.dir, 'go-b');
  const idB = (await w.submit({ cores: 1, cmd: saysSet(goB) })).json.id;
  const setB = await setSaid(w, b, idB);
  assert.deepEqual(setB.filter((c) => setA.includes(c)), [], `a ${setA}, b ${setB}`);
  for (const go of [goA, goB]) fs.writeFileSync(go, '');
  await telling(settled(w, idA), b);
});

// Its cap is m1's budget: 1, so a set for it would be one core, short of every CPU.
test('an exclusive run has every CPU (#253)', { skip: LINUX_SETS || (ownCpus().length <= perCore() && 'one core'), timeout: 120_000 }, async (t) => {
  const w = await world(t, { m1Budget: 1 });
  await w.on('m1');
  const k = worker(t, w);
  const go = path.join(w.dir, 'go-x');
  const id = (await w.submit({ cores: 1, exclusive: true, max: 5, cmd: saysSet(go) })).json.id;
  assert.deepEqual(await setSaid(w, k, id), ownCpus());
  fs.writeFileSync(go, '');
  await telling(settled(w, id), k);
});

// Review of #230, M1: the start's cleanup of run folders nobody lists keeps the runs folder's mark, so
// the next start finds runs kept and does not walk it again under its reattached runs.
test('Windows: a worker\'s start keeps the runs folder\'s mark: the next start finds it kept (#153, review of #230)', { skip: process.platform !== 'win32' && 'Windows: the walk and its mark', timeout: 180_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const id = (await w.submit({ cmd: 'echo ran' })).json.id; // claimed only once the walk is done
  await telling(settled(w, id, undefined, 120_000), a);
  await a.kill();
  assert.ok(fs.existsSync(path.join(a.home, 'runs', '.jobq-own-only')), `the runs folder's mark went: ${fs.readdirSync(path.join(a.home, 'runs'))}`);
  const b = worker(t, w, { name: 'w2', home: a.home });
  await telling(w.until(async () => /own-only: home kept, runs kept, token set/.test(b.out()), 120_000), b); // its token file is a new one
});

// Review of #230, M2: a first walk of a big home (16,000 items on a PC) must not hold back the
// beats, or the server takes the machine's reattached runs for lost (90 s). It holds back the
// claims: no new output before the folders are private. A stand-in walk holds until the test lets it.
const WALK_GATE = `data:text/javascript,import{register}from'node:module';register(${JSON.stringify(new URL('./walk-gate.mjs', import.meta.url).href)})`;
test('Windows: a worker\'s walk holds back its claims, never its beats (#153, review of #230)', { skip: process.platform !== 'win32' && 'Windows: the walk', timeout: 180_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const gate = path.join(w.dir, 'walk-gate');
  fs.writeFileSync(gate, '');
  const id = (await w.submit({ cmd: 'echo ran' })).json.id;
  const { url, seen } = await claimCounter(t, w);
  const a = worker(t, w, { url, nodeArgs: ['--import', WALK_GATE], env: { WALK_GATE: gate } });
  await telling(w.until(async () => fs.existsSync(gate + '.walking'), 60_000), a);
  await telling(w.until(async () => seen.beats >= 3, 30_000), a);
  assert.deepEqual([seen.claims, (await w.job(id)).state], [0, 'queued'], a.out());
  fs.rmSync(gate);
  await telling(settled(w, id, undefined, 120_000), a);
  assert.equal((await w.job(id)).state, 'done', a.out());
});

// A pass-through to the server that counts the claims and the beats the worker makes.
async function claimCounter(t, w) {
  const seen = { claims: 0, beats: 0 };
  const proxy = http.createServer((req, res) => {
    if (req.url === '/api/claim') seen.claims++;
    if (req.url === '/api/beat') seen.beats++;
    const up = http.request(w.base + req.url, { method: req.method, headers: req.headers }, (r) => (res.writeHead(r.statusCode, r.headers), r.pipe(res)));
    up.on('error', () => res.destroy());
    req.pipe(up);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  return { url: `http://127.0.0.1:${proxy.address().port}`, seen };
}

test('an off machine\'s worker runs its CI holds and claims nothing else (a CI job there waits on its hold)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  w.config.ci.cmd = 'echo hold for'; // the tower's ci-job-hold is not here
  const { url, seen } = await claimCounter(t, w);
  const k = worker(t, w, { url }); // m1 stays off
  const job = (await w.submit({ cmd: 'echo never' })).json.id;
  const hold = (await w.api('POST', '/api/ci/hold', { runner: 'tower', repo: 'site', job: 'build' }, 'ci1')).json.id;
  await settled(w, hold);
  assert.equal((await w.job(hold)).state, 'done', k.out());
  assert.match(await logOf(w, hold), /hold for site build/);
  const after = seen.claims;
  await w.until(() => seen.claims >= after + 2); // two more claims, answered with nothing
  assert.equal((await w.job(job)).state, 'queued');
});

test('a CI job cancelled with no done hook: its runner\'s Runner.Worker gone, jobq-ci-hold.sh ends and its worker ends the hold; another runner\'s Runner.Worker keeps nothing (#32)', { skip: process.platform !== 'linux' && 'Linux: /proc', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const mine = path.join(w.dir, 'runner-a');
  const other = path.join(w.dir, 'runner-b');
  const env = path.join(w.dir, 'jobq-env');
  fs.writeFileSync(env, `JOBQ_CI_RUNNER_DIR=${mine}\nJOBQ_CI_HOLD_EVERY=1\n`);
  w.config.ci.cmd = fileURLToPath(new URL('../ci/jobq-ci-hold.sh', import.meta.url));
  const a = await fakeRunnerWorker(t, w, mine);
  await fakeRunnerWorker(t, w, other); // the machine's second runner: still busy when this one's job ends
  const k = worker(t, w, { extra: { env: { JOBQ_ENV: env } } });
  const hold = (await w.api('POST', '/api/ci/hold', { runner: 'tower', repo: 'site', job: 'build' }, 'ci1')).json.id;
  await w.until(async () => (await w.job(hold)).state === 'running').catch((e) => assert.fail(`${e.message}\n${k.out()}`));
  a.kill(); // the CI job is cancelled: its Runner.Worker goes, and no done hook runs
  await settled(w, hold);
  assert.deepEqual([(await w.job(hold)).state, (await w.job(hold)).exit], ['done', 0], k.out());
  assert.match(await logOf(w, hold), new RegExp(`no Runner.Worker of ${mine} runs: the hold ends`));
});

test('a worker sources the machine\'s prelude before each run: its names reach the command; a prelude it cannot read fails the run (#32)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const prelude = path.join(w.dir, 'job-env.sh');
  fs.writeFileSync(prelude, 'export MY_PORT=$JOBQ_PORT MY_COST=$JOBQ_CORES\n');
  const k = worker(t, w, { extra: { prelude } });
  const id = (await w.submit({ cores: 2, cmd: 'echo "port $MY_PORT cost $MY_COST"' })).json.id;
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'done', k.out());
  assert.equal(await logOf(w, id), 'port 20000 cost 2\n');
  // #449: its beats name the file and its fingerprint, as it is now, without a restart; one that is gone: nothing.
  const said = async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').settings;
  const [{ file, sha }] = [await said()];
  assert.deepEqual([file, /^[0-9a-f]{8}$/.test(sha)], ['job-env.sh', true]);
  fs.appendFileSync(prelude, '# more\n');
  await w.until(async () => (await said()).sha !== sha);
  fs.rmSync(prelude);
  await w.until(async () => (await said()) === null);
  const gone = (await w.submit({ cmd: 'echo never' })).json.id;
  await settled(w, gone);
  assert.equal((await w.job(gone)).state, 'failed');
  assert.match(await logOf(w, gone), /\[jobq\] .*job-env\.sh/);
  assert.doesNotMatch(await logOf(w, gone), /never/);
});

test('a worker runs a job: its exit code, log, counts, kept files; jobq\'s names for the run reach it, none of the worker\'s own; its ref and run folder go', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const k = worker(t, w, { extra: { env: {} } }); // no name from the config: jobq's alone
  const cmd = 'echo "hello from $JOBQ_PORT"; env | grep -o "^JOBQ_[A-Z_]*=" | sort | tr "\\n" " "; echo; mkdir -p "out/a b"; echo kept > "out/a b/f.txt"; echo "  3 passed (1s)"; exit 3';
  const id = (await w.submit({ cmd, keep: ['out/**/*.txt'] })).json.id;
  await settled(w, id);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.exit, j.counts], ['failed', 3, { passed: 3 }], k.out());
  const log = await logOf(w, id);
  assert.match(log, /hello from 20000\nJOBQ_CACHE= JOBQ_CAP= JOBQ_CORES= JOBQ_GPU= JOBQ_PAIR= JOBQ_PORT= JOBQ_RUN= \n/);
  assert.equal(j.files, true, log + k.out());
  const tgz = Buffer.from(await (await fetch(`${w.base}/api/jobs/${id}/files`)).arrayBuffer());
  const x = path.join(w.dir, 'x');
  fs.mkdirSync(x);
  fs.writeFileSync(path.join(x, 'f.tgz'), tgz);
  assert.equal(spawnSync('tar', ['-xzf', 'f.tgz'], { cwd: x }).status, 0);
  assert.equal(fs.readFileSync(path.join(x, 'out', 'a b', 'f.txt'), 'utf8'), 'kept\n');
  await w.until(() => !fs.existsSync(path.join(k.home, 'runs', `${id}-1`)));
  assert.equal(spawnSync('git', ['--git-dir', w.m1repo, 'show-ref', `refs/jobq/${id}-1`]).status, 1); // the ref is gone
  assert.equal(spawnSync('git', ['--git-dir', w.m1repo, 'config', '--local', 'core.autocrlf']).status, 1); // the shared repo's config is untouched
  // The slot is reused for the next job, at its commit.
  const id2 = (await w.submit({ cmd: 'cat a.txt; git status --porcelain | wc -l | tr -d " "' })).json.id;
  await settled(w, id2);
  assert.equal((await w.job(id2)).state, 'done');
  assert.match(await logOf(w, id2), /^a\n0\n$/);
});

// #100 item 5: a slot borrows the repo's objects (alternates), and its refs are its own. The repo keeps
// a ref per slot at the commit it holds, so a gc there (git runs one by itself after fetches) keeps
// what a slot still needs once the run's own ref is gone.
test('a gc of the worker\'s repo keeps the commit a slot holds: a ref per slot, at its commit (#100)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const k = worker(t, w);
  const id = (await w.submit({ cmd: 'git rev-parse HEAD' })).json.id;
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'done', k.out());
  await w.until(() => !fs.existsSync(path.join(k.home, 'runs', `${id}-1`)));
  assert.equal(spawnSync('git', ['--git-dir', w.m1repo, 'show-ref', `refs/jobq/${id}-1`]).status, 1); // the run's ref is gone
  assert.equal(spawnSync('git', ['--git-dir', w.m1repo, 'rev-parse', 'refs/slots/t/repo-s1'], { encoding: 'utf8' }).stdout.trim(), w.sha);
  assert.equal(spawnSync('git', ['--git-dir', w.m1repo, 'gc', '-q', '--prune=now']).status, 0);
  assert.equal(spawnSync('git', ['--git-dir', w.m1repo, 'cat-file', '-e', `${w.sha}^{tree}`]).status, 0, 'the slot\'s commit is kept');
  const slot = path.join(k.home, 'checkouts', 't', 'repo-s1');
  assert.equal(spawnSync('git', ['-C', slot, 'status', '--porcelain'], { encoding: 'utf8' }).status, 0, 'the slot still reads its HEAD');
});

// #286: a slot keeps no refs from earlier jobs. Seen in use: a laptop slot's refs/remotes/origin/main,
// left by an older job's fetch, made a ratchet against origin/main red or green by the slot it ran in.
// At its checkout a slot holds the job's own commit only, detached: no remote ref, branch or tag of a
// job before, so one commit sees the same refs on every machine and slot.
test('a slot keeps no refs from earlier jobs: the next job in it sees only its own commit (#286)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const k = worker(t, w);
  const id1 = (await w.submit({ key: 'a', cmd: 'git update-ref refs/remotes/origin/main HEAD && git branch old && git tag old-tag && echo "made: $(git for-each-ref | grep -c .)"' })).json.id;
  await settled(w, id1);
  assert.equal((await w.job(id1)).state, 'done', k.out());
  assert.match(await logOf(w, id1), /^made: 3$/m);
  const id2 = (await w.submit({ key: 'b', cmd: 'echo "refs: $(git for-each-ref | grep -c .)"; git rev-parse HEAD; git symbolic-ref -q HEAD || echo detached' })).json.id;
  await settled(w, id2);
  assert.equal((await w.job(id2)).state, 'done', k.out());
  assert.equal((await w.job(id2)).slot, (await w.job(id1)).slot); // the same slot
  assert.match(await logOf(w, id2), new RegExp(`^refs: 0\n${w.sha}\ndetached$`, 'm'));
});

// #48: a run reuses its repo's slot, ignored build outputs and all, and says so: the first a fresh slot,
// the next the same slot with the commit it last ran. A run of the same commit again marks the slot used
// (git leaves its HEAD alone then), so "used last" stays true.
test('a run reuses the slot its repo ran in, never sees that run\'s ignored outputs (#407), and its job says which and what it last ran (#48)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  fs.writeFileSync(path.join(w.work, '.gitignore'), 'out/\n');
  sh(w.work, 'add', '.');
  sh(w.work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'two');
  sh(w.work, 'push', '-q', w.origin, 'HEAD:refs/heads/main');
  const two = sh(w.work, 'rev-parse', 'HEAD');
  const k = worker(t, w);
  const slot = path.join(k.home, 'checkouts', 't', 'repo-s1');
  const job = async (sha, cmd) => {
    const id = (await w.submit({ sha, cmd, key: `k-${sha}-${cmd.length}` })).json.id;
    await settled(w, id);
    const j = await w.job(id);
    assert.equal(j.state, 'done', (await logOf(w, id)) + k.out());
    return [j.slot, j.slot_last, await logOf(w, id)];
  };
  assert.deepEqual(await job(w.sha, 'echo one'), ['s1', null, 'one\n']);
  assert.deepEqual(await job(two, 'mkdir -p out; echo built > out/x; echo two'), ['s1', w.sha, 'two\n']);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(slot, '.git', 'HEAD'), past, past);
  assert.deepEqual(await job(two, '[ -e out ] || echo no-out'), ['s1', two, 'no-out\n']);
  assert.ok(fs.statSync(path.join(slot, '.git', 'HEAD')).mtimeMs > past.getTime() + 30_000, 'the run marked its slot used');
});

// #407: a slot's last run ends by itself, fails, or is stopped mid-write (#375: a 0-byte
// output every later run shipped): the next one sees none of its files, but for node_modules.
test('a run sees no ignored file of the run before it in its slot, however that one ended; node_modules is kept (#407)', { timeout: 90_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  fs.writeFileSync(path.join(w.work, '.gitignore'), 'out/\nnode_modules/\n');
  sh(w.work, 'add', '.');
  sh(w.work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'ignores');
  sh(w.work, 'push', '-q', w.origin, 'HEAD:refs/heads/main');
  const sha = sh(w.work, 'rev-parse', 'HEAD');
  const k = worker(t, w);
  let n = 0;
  const submit = async (cmd) => (await w.submit({ sha, cmd, key: `k407-${n++}` })).json.id;
  const run = async (cmd, state = 'done') => {
    const id = await submit(cmd);
    await settled(w, id);
    const j = await w.job(id);
    assert.equal(j.state, state, (await logOf(w, id)) + k.out());
    assert.equal(j.slot, 's1');
    return await logOf(w, id);
  };
  const look = '[ -e out ] || echo no-out; cat node_modules/x sub/node_modules/y';
  await run('mkdir -p out/.git node_modules sub/node_modules; echo a > out/a; echo kept > node_modules/x; echo y > sub/node_modules/y');
  assert.equal(await run(look), 'no-out\nkept\ny\n'); // ended by itself: its out/ is gone, a git folder in it or not
  await run('mkdir out; echo b > out/b; exit 3', 'failed');
  assert.equal(await run(look), 'no-out\nkept\ny\n');
  const id = await submit('mkdir -p out; : > out/half.br; echo started; sleep 30; echo whole > out/half.br');
  await w.until(async () => /started/.test(await logOf(w, id)));
  await w.api('POST', `/api/jobs/${id}/cancel`, {}, 'agents');
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'cancelled', k.out());
  assert.equal(await run(look), 'no-out\nkept\ny\n');
});

// A gate is a job like any other: a checkout of its commit (main's, so its land.sh is main's), placed
// by what it needs (gh-push: the machine that can publish), never by a folder only one machine has.
test('a job\'s checkout is its commit\'s bytes whatever the machine\'s git config says, and git agrees; a slot made before is refreshed', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  // A machine whose git converts line ends (as Git for Windows does): autocrlf, CRLF ends, text=auto for every file.
  const sys = path.join(w.dir, 'system-gitconfig');
  fs.writeFileSync(path.join(w.dir, 'attrs'), '* text=auto\n');
  fs.writeFileSync(sys, `[core]\n\tautocrlf = true\n\teol = crlf\n\tattributesFile = ${posix(path.join(w.dir, 'attrs'))}\n`);
  const k = worker(t, w, { env: { GIT_CONFIG_SYSTEM: sys } });
  const slot = path.join(k.home, 'checkouts', 't', 'repo-s1');
  // The job's own git writes a file again: it must agree (the slot's config, not only the worker's calls).
  const probe = 'od -c a.txt | head -1; echo "status:$(git status --porcelain | wc -l)"';
  const job = async (cmd = `rm a.txt && git checkout -- a.txt; ${probe}`) => {
    const id = (await w.submit({ cmd })).json.id;
    await settled(w, id);
    return [await logOf(w, id), (await w.job(id)).state];
  };
  let [log, state] = await job();
  assert.equal(state, 'done', log + k.out());
  assert.equal(fs.readFileSync(path.join(slot, 'a.txt'), 'latin1'), 'a\n', log);
  assert.doesNotMatch(log, /\\r/, log);
  assert.match(log, /^status:\s*0$/m, log);
  // A slot from before: no line-end settings of its own, and files its git wrote converted (its index
  // up to date with them). Its next checkout rewrites them.
  sh(slot, 'config', '--unset', 'core.eol');
  sh(slot, 'config', '--unset', 'core.autocrlf');
  fs.rmSync(path.join(slot, 'a.txt'));
  sh(slot, '-c', 'core.autocrlf=true', '-c', 'core.eol=crlf', 'checkout', '--', 'a.txt');
  assert.equal(fs.readFileSync(path.join(slot, 'a.txt'), 'latin1'), 'a\r\n');
  // Written a while ago, as a real old slot's files were: git trusts its index for them (not racily clean).
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(slot, 'a.txt'), past, past);
  sh(slot, '-c', 'core.autocrlf=true', '-c', 'core.eol=crlf', 'update-index', '--refresh');
  [log, state] = await job(probe); // the job only looks
  assert.equal(state, 'done', log + k.out());
  assert.equal(fs.readFileSync(path.join(slot, 'a.txt'), 'latin1'), 'a\n', log);
  assert.match(log, /^status:\s*0$/m, log);
});

// #114: a machine offers what its worker finds, never a hand-written list. A fake SDK (adb, a
// platform, build-tools) and a stand-in JDK: the worker offers android-sdk and an Android job runs
// there; with no platform left, after its next check it does not, and a job waiting says why.
test('a worker offers android-sdk once it finds an SDK and a JDK; with no platform it does not, and the waiting job says why (#114)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const sdk = path.join(w.dir, 'sdk');
  for (const d of ['platform-tools', 'platforms/android-35', 'build-tools/35.0.0']) fs.mkdirSync(path.join(sdk, d), { recursive: true });
  fs.writeFileSync(path.join(sdk, 'platform-tools', 'adb'), '#!/bin/sh\necho "Android Debug Bridge version 1.0.41"\n', { mode: 0o755 });
  const jdk = path.join(w.dir, 'jdk');
  fs.mkdirSync(path.join(jdk, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(jdk, 'bin', 'java'), '#!/bin/sh\necho "openjdk version 17" >&2\n', { mode: 0o755 });
  const k = worker(t, w, { env: { ANDROID_HOME: sdk.replace(/\\/g, '/'), JAVA_HOME: jdk.replace(/\\/g, '/') }, extra: { capsEvery: 200 } });
  const m1 = async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1');
  await w.until(async () => (await m1()).needs.includes('android-sdk'), 20_000);
  const id = (await w.submit({ needs: ['android-sdk'], cmd: 'echo "sdk at $ANDROID_HOME"' })).json.id;
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'done', k.out());
  assert.match(await logOf(w, id), /sdk at .*sdk/);
  fs.rmSync(path.join(sdk, 'platforms', 'android-35'), { recursive: true });
  await w.until(async () => !(await m1()).needs.includes('android-sdk'), 20_000);
  assert.match((await m1()).caps.find((c) => c.name === 'android-sdk').why, /^no platform in .*sdk\/platforms$/);
  const waits = (await w.submit({ needs: ['android-sdk'], cmd: 'true' })).json;
  assert.match(waits.place.reason, /m1: has no android-sdk \(no platform in .*sdk\/platforms\)/);
});

// #401: the config names the chip browsers draw on here. Until the worker saw one draw on it the machine
// has no browser, and says what it saw; then a job that prefers the GPU draws there, one that needs it
// (it measures) does not come.
test('drawsOn: no browser job until a browser is seen to draw on the chip named; then the job gets that chip (#401)', { skip: process.platform === 'win32' && 'a Windows headless shell is an .exe', timeout: 60_000 }, async (t) => {
  const w = await world(t, { m1GpuPages: 4 });
  const m = w.config.machines[0];
  m.drawsOn = { chip: 'AMD', why: 'NVIDIA is slow' };
  m.never = ['gpu'];
  m.neverWhy = { gpu: 'draws on AMD, not its usual chip: NVIDIA is slow' };
  await w.on('m1');
  const pw = path.join(w.dir, 'pw', 'chromium_headless_shell-1');
  fs.mkdirSync(pw, { recursive: true });
  fs.writeFileSync(path.join(pw, 'INSTALLATION_COMPLETE'), '');
  const draws = (page) => {
    fs.writeFileSync(path.join(pw, 'new'), `#!/bin/sh\ncase "$*" in *--version*) echo "HeadlessChrome 151.0.7922.34" ;; *) echo "<body>renderer=${page}</body>" ;; esac\n`, { mode: 0o755 });
    fs.renameSync(path.join(pw, 'new'), path.join(pw, 'chrome-headless-shell'));
  };
  draws('SwiftShader');
  const k = worker(t, w, { env: { PLAYWRIGHT_BROWSERS_PATH: path.dirname(pw) }, extra: { capsEvery: 200 } });
  const m1 = async () => (await w.api('GET', '/api/state')).json.machines.find((x) => x.name === 'm1');
  const why = async () => (await m1()).caps.find((c) => c.name === 'browser').why;
  await w.until(async () => (await why()) === 'asked to draw on AMD, a browser draws on SwiftShader', 20_000);
  const id = (await w.submit({ needs: ['browser'], prefers: ['gpu'], gpuPages: 2, cmd: 'echo "gpu $JOBQ_GPU on $MESA_D3D12_DEFAULT_ADAPTER_NAME"' })).json.id;
  assert.equal((await w.job(id)).state, 'queued');
  draws('D3D12 ($MESA_D3D12_DEFAULT_ADAPTER_NAME Radeon)');
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'done', k.out());
  assert.match(await logOf(w, id), /gpu 1 on AMD/);
  const g = (await w.submit({ needs: ['gpu'], gpuPages: 2 })).json;
  assert.match(g.place.reason, /m1: has no gpu \(never, by config: draws on AMD, not its usual chip: NVIDIA is slow\)/);
  // The setting taken out: the job names no chip.
  delete m.drawsOn;
  const after = (await w.submit({ needs: ['browser'], cmd: 'echo "on [$MESA_D3D12_DEFAULT_ADAPTER_NAME]"' })).json.id;
  await settled(w, after);
  assert.match(await logOf(w, after), /on \[\]/);
});

// The rule: no test reaches the machine's own profile. A worker's checks look where its env
// says (HOME, LOCALAPPDATA, ...): what they report once they have run names fixture folders only.
test('a test worker\'s checks look in its fixture profile, never the machine\'s own (HOME, LOCALAPPDATA)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const k = worker(t, w, { extra: { capsEvery: 200 } });
  const browser = async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').caps.find((c) => c.name === 'browser');
  await w.until(async () => !/^checking|^a stand-in$/.test((await browser())?.why ?? 'checking'), 20_000); // the worker's own report
  assertNoRealProfile((await browser()).why, 'the browser check');
  assert.ok(k.p.pid);
});

// An SDK where Android Studio puts it, with nothing naming it: the job is told where (a Mac's
// worker runs under launchd, with no shell profile to set ANDROID_HOME).
test('an SDK on its default path: the worker offers android-sdk and names ANDROID_HOME in the job\'s env (#114)', { skip: process.platform === 'win32' && 'the default is under LOCALAPPDATA', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'user');
  const sdk = path.join(home, process.platform === 'darwin' ? 'Library/Android/sdk' : 'Android/Sdk');
  for (const d of ['platform-tools', 'platforms/android-35', 'build-tools/35.0.0']) fs.mkdirSync(path.join(sdk, d), { recursive: true });
  fs.writeFileSync(path.join(sdk, 'platform-tools', 'adb'), '#!/bin/sh\necho "Android Debug Bridge version 1.0.41"\n', { mode: 0o755 });
  const jdk = path.join(w.dir, 'jdk');
  fs.mkdirSync(path.join(jdk, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(jdk, 'bin', 'java'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const k = worker(t, w, { env: { HOME: home, JAVA_HOME: jdk } });
  await w.until(async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').needs.includes('android-sdk'), 20_000);
  const id = (await w.submit({ needs: ['android-sdk'], cmd: 'echo "sdk at $ANDROID_HOME"' })).json.id;
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'done', k.out());
  assert.equal(await logOf(w, id), `sdk at ${sdk}\n`);
});

test('a gate runs in a checkout of its commit, like any job, on a machine with what it needs; no gateDir (#32)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  // A private fake gh (node running the auth script) keeps the test independent of the user's login.
  const home = path.join(w.dir, 'gh-home');
  const bin = path.join(home, 'tools/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(bin, process.platform === 'win32' ? 'gh.exe' : 'gh'));
  fs.writeFileSync(path.join(w.dir, 'auth'), `
    const fs = require('node:fs');
    switch (process.argv[2]) {
      case 'status':
        // gh auth status --json hosts: no hosts before the login, then one with the repo scope.
        console.log(JSON.stringify({ hosts: fs.existsSync('ready') ? { 'github.com': [{ state: 'success', active: true, host: 'github.com', login: 'tester', scopes: 'repo' }] } : {} }));
        break;
      case 'login':
        console.error('! First copy your one-time code: ABCD-2345');
        const timer = setInterval(() => { if (fs.existsSync('authorized')) clearInterval(timer); }, 50);
        break;
      case 'setup-git': fs.writeFileSync('ready', ''); break;
      case 'token': console.log('only-a-test-token'); break;
      default: process.exit(1);
    }`);
  const k = worker(t, w, { home, cwd: w.dir });
  const state = async () => (await w.api('GET', '/api/state')).json.machines.find(m => m.name === 'm1').github;
  await w.until(async () => (await state())?.state === 'login');
  assert.equal((await w.api('POST', '/api/machines/m1/github', {})).status, 200);
  await w.until(async () => (await state())?.code === 'ABCD-2345');
  fs.writeFileSync(path.join(w.dir, 'authorized'), '');
  await w.until(async () => (await state())?.state === 'workflow');
  const id = (await w.submit({ kind: 'gate', needs: ['gh-push'], cmd: 'cat a.txt; git rev-parse HEAD; echo only-a-test-token; git remote get-url origin; test -d .git && cat .git/objects/info/alternates' })).json.id;
  await settled(w, id);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.machine], ['done', 'm1'], (await logOf(w, id)) + k.out());
  const bare = path.join(home, 'repos', 't', 'repo.git'); // its own home's (#87)
  assert.equal(await logOf(w, id), `a\n${w.sha}\n[secret]\nhttps://github.com/t/repo.git\n${posix(bare)}/objects\n`);
  assert.equal(fs.existsSync(path.join(bare, 'worktrees')), false);
});

test('a world stops the worker a test started in it before it removes its folder (#20)', { timeout: 60_000 }, async (t) => {
  let folderAtExit = null;
  await t.test('a world with a worker', async (s) => {
    const w = await world(s);
    const k = worker(s, w);
    k.p.on('exit', () => (folderAtExit = fs.existsSync(w.dir)));
  });
  assert.equal(folderAtExit, true); // Windows will not remove a folder a live process has open
});

test('a slot run carries its JOBQ_RUN (#32)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const k = worker(t, w);
  const id = (await w.submit({ cmd: `bash -c 'echo "run $JOBQ_RUN"'` })).json.id;
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'done', `${await logOf(w, id)}\n${k.out()}`);
  assert.match(await logOf(w, id), new RegExp(`^run m1-${id}-1-[0-9a-f]{12}\n$`));
});

test('a worker stops a cancelled job, its whole group, and the job is cancelled', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const k = worker(t, w);
  const id = (await w.submit({ cmd: 'echo started; sleep 30 & sleep 30; echo never' })).json.id;
  await w.until(async () => /started/.test(await logOf(w, id)));
  const t0 = Date.now();
  await w.api('POST', `/api/jobs/${id}/cancel`, {}, 'agents');
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'cancelled', k.out());
  assert.ok(Date.now() - t0 < 15_000, `took ${Date.now() - t0} ms`);
  assert.doesNotMatch(await logOf(w, id), /never/);
});

// #91: a job outlives its worker. Its output and exit go to files in its run folder; a worker
// started again on the same boot reads them on from where the last one was. On Windows it finds a
// plain run by its Job Object (#159); the tests below that name pids, groups, sessions or ps are POSIX.
const POSIX_TREE = process.platform === 'win32' && 'POSIX pids, groups and ps: a Windows plain run is a Job Object (#159)';
// The run's processes, as the job wrote its pids to a file.
const pidsIn = (f) => fs.readFileSync(f, 'utf8').split(/\s+/).filter(Boolean).map(Number);
const gone = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };
// #163: a run's marks (JOBQ_RUN, its systemd scope) are its own on the machine. Another worker
// there whose run has the same machine name, job id and attempt (a second server, a test world)
// stops only its own: a cancel there never reaches this run. Only Linux finds a run's processes by
// its mark (/proc): elsewhere the test would pass with or without #163 (#171 review).
test('a cancel by another worker on the machine, of a run with the same machine, id and attempt, never reaches this run (#163)', { skip: process.platform !== 'linux' && 'Linux: a run\'s processes are found by its mark in /proc', timeout: 90_000 }, async (t) => {
  const a = await world(t);
  const b = await world(t);
  await a.on('m1');
  await b.on('m1');
  const ka = worker(t, a);
  worker(t, b);
  const go = path.join(a.dir, 'go').replace(/\\/g, '/');
  // It ends once go is there; a failed run ends by itself within a minute, never left running.
  const ida = (await a.submit({ cmd: `echo ready; for i in $(seq 600); do [ -e '${go}' ] && break; sleep 0.1; done; [ -e '${go}' ] && echo finished` })).json.id;
  await a.until(async () => /ready/.test(await logOf(a, ida)));
  const idb = (await b.submit({ cmd: 'echo ready; sleep 60' })).json.id;
  assert.equal(ida, idb);
  await b.until(async () => /ready/.test(await logOf(b, idb)));
  await b.api('POST', `/api/jobs/${idb}/cancel`, {}, 'agents');
  await settled(b, idb);
  assert.equal((await b.job(idb)).state, 'cancelled');
  fs.writeFileSync(go, '');
  await settled(a, ida);
  const j = await a.job(ida);
  assert.deepEqual([j.state, j.exit, j.attempt], ['done', 0, 1], ka.out());
  assert.match(await logOf(a, ida, 1), /finished/);
});

// #163: after a restart, a run is found by its own mark, as it was saved. A run a worker older than
// #163 launched is saved with no runId, and its processes carry the old mark, <machine>-<id>-<attempt>:
// a restarted worker finds them by that. Here only the mark can find what is left of the run: an
// orphan in a session of its own (its parent gone), never seen at a beat, its leader's group killed
// while no worker ran. It is picked up again, and goes with a cancel.
for (const old of [false, true]) {
  test(`after a restart, a run whose only process left is an unseen orphan is found by its mark: ${old ? 'the old mark of a run launched before #163' : 'its own, as saved'}`, { skip: process.platform !== 'linux' && 'Linux: the mark is read from /proc', timeout: 60_000 }, async (t) => {
    const w = await world(t);
    await w.on('m1');
    const a = worker(t, w);
    const pids = path.join(w.dir, 'pids');
    const id = (await w.submit({ cmd: `(${old ? 'JOBQ_RUN=${JOBQ_RUN%-*} ' : ''}perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' sleep 60 & echo $! > "${pids}"); echo $$ >> "${pids}"; echo started; sleep 60` })).json.id;
    await w.until(async () => /started/.test(await logOf(w, id)));
    const [orphan, shell] = pidsIn(pids);
    t.after(() => { try { process.kill(orphan, 'SIGKILL'); } catch {} }); // a failed run leaves nothing marked behind
    const mark = fs.readFileSync(`/proc/${orphan}/environ`, 'utf8').split('\0').find((x) => x.startsWith('JOBQ_RUN='));
    if (old) assert.equal(mark, `JOBQ_RUN=m1-${id}-1`);
    else assert.match(mark, new RegExp(`^JOBQ_RUN=m1-${id}-1-[0-9a-f]{12}$`));
    await a.kill();
    // The leader's group killed while no worker runs: no exit, only the orphan left.
    const pgid = Number(fs.readFileSync(`/proc/${shell}/stat`, 'utf8').split(') ')[1].split(' ')[2]);
    process.kill(-pgid, 'SIGKILL');
    await w.until(async () => gone(shell), 15_000);
    // The orphan never seen; as an older worker saved the run, no runId either.
    const file = path.join(a.home, 'state.json');
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const r of st.runs) {
      if (old) delete r.runId;
      r.procs = r.procs.filter(([p]) => p !== orphan);
    }
    fs.writeFileSync(file, JSON.stringify(st));
    const b = worker(t, w, { name: 'w2', home: a.home });
    await w.until(async () => /cache tidy at start/.test(b.out()));
    assert.match(b.out(), new RegExp(`job ${id} attempt 1: picked up again`));
    await w.api('POST', `/api/jobs/${id}/cancel`, {}, 'agents');
    await settled(w, id);
    assert.equal((await w.job(id)).state, 'cancelled', b.out());
    await w.until(async () => gone(orphan), 15_000);
  });
}

// #163: a run's systemd scope is named by its own mark, so another worker's run with the same machine
// name, id and attempt never takes its name (systemd-run would refuse the second). A stand-in
// systemd-run records the name and runs the command.
test('a systemd run\'s scope is named jobq-<its JOBQ_RUN> (#163)', { skip: process.platform === 'win32' && 'no systemd-run', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const bin = path.join(w.dir, 'bin');
  const units = path.join(w.dir, 'units');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'systemd-run'), `#!/bin/sh\nfor a; do case "$a" in --unit=*) echo "\${a#--unit=}" >> '${units}';; esac; done\nwhile [ $# -gt 0 ]; do case "$1" in -p) shift 2;; -*) shift;; *) break;; esac; done\nexec "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const k = worker(t, w, { extra: { runner: 'systemd' }, env: { PATH: `${bin}${path.delimiter}${isolatedPath()}` } }); // no folder of the machine's own profile (#184)
  const id = (await w.submit({ cmd: 'echo "mark $JOBQ_RUN"' })).json.id;
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'done', k.out());
  const mark = (await logOf(w, id)).match(/^mark (\S+)$/m)?.[1];
  assert.match(mark, new RegExp(`^m1-${id}-1-[0-9a-f]{12}$`));
  assert.deepEqual(fs.readFileSync(units, 'utf8').trim().split('\n'), [`jobq-${mark}`]);
});

// A planned stop: TERM, as systemd, launchd or the keeper stop a worker.
const stopWorker = async (k) => { k.p.kill('SIGTERM'); await new Promise((r) => (k.p.exitCode !== null || k.p.signalCode !== null ? r() : k.p.on('exit', r))); };

for (const [how, end] of [['dies', (k) => k.kill()], ['is stopped (TERM)', stopWorker]])
  test(`a worker that ${how} mid-job: the next one picks the job up; one attempt, its whole log once, its exit (#91)`, { timeout: 60_000 }, async (t) => {
    const w = await world(t);
    await w.on('m1');
    const a = worker(t, w);
    const go = path.join(w.dir, 'go').replace(/\\/g, '/');
    const id = (await w.submit({ cmd: `echo first; while [ ! -e "${go}" ]; do sleep 0.1; done; echo second; exit 3` })).json.id;
    await w.until(async () => /first/.test(await logOf(w, id)));
    await end(a);
    fs.writeFileSync(go, ''); // it goes on with no worker
    const b = worker(t, w, { name: 'w2', home: a.home });
    await settled(w, id);
    const j = await w.job(id);
    assert.deepEqual([j.state, j.attempt, j.losses, j.exit], ['failed', 1, 0, 3], b.out());
    assert.equal(await logOf(w, id), 'first\nsecond\n', b.out());
    assert.match(b.out(), new RegExp(`job ${id} attempt 1: picked up again`));
  });

// #353: a worker follows the server's commit by itself, under load: it fetches the server's tar beside
// its app, swaps the folders while its run goes on, and the next worker (its service starts it) picks
// the run up. The app: `git archive` of this tree, as a machine's is (its version.txt says commit A).
test('a worker run from an archive follows the server\'s commit: it swaps its app with its run going on, and the next worker picks the run up (#353)', { timeout: 90_000 }, async (t) => {
  const B = 'b'.repeat(40);
  const base = tmp(t, 'apps');
  const app = path.join(base, 'app');
  fs.mkdirSync(app);
  const tar = (dir) => execFileSync('tar', ['-c', '-C', dir, '.'], { maxBuffer: 256 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-C', app], { input: execFileSync('git', ['-C', path.dirname(WORKER), 'archive', '--format=tar', 'HEAD'], { maxBuffer: 256 * 1024 * 1024 }) });
  const A = fs.readFileSync(path.join(app, 'version.txt'), 'utf8').trim();
  assert.match(A, /^[0-9a-f]{40}$/, 'the archive says its commit');
  // B's tar: the same files, its version.txt saying B. Given only once the test lets it go.
  const src = path.join(base, 'src-b');
  fs.cpSync(app, src, { recursive: true });
  fs.writeFileSync(path.join(src, 'version.txt'), B + '\n');
  let release;
  const gate = new Promise((r) => (release = r));
  const fetched = [];
  const w = await world(t, { jobq: B, jobqTar: async (sha) => (fetched.push(sha), await gate, tar(src)) });
  // The machine's own files, which no archive has.
  fs.mkdirSync(path.join(app, 'local', 'workers'), { recursive: true });
  fs.writeFileSync(path.join(app, 'local', 'workers', 'm1.json'), '{"mine":true}');
  await w.on('m1');
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo first; while [ ! -e "${go}" ]; do sleep 0.1; done; echo second; exit 3` })).json.id;
  const a = worker(t, w, { script: path.join(app, 'worker.mjs') });
  await telling(w.until(async () => /first/.test(await logOf(w, id))), a);
  // Still on A, its update fetching: the page says so.
  await telling(w.until(async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').updating?.phase === 'fetching'), a);
  release();
  const code = await telling(Promise.race([new Promise((r) => (a.p.exitCode !== null ? r(a.p.exitCode) : a.p.on('exit', r))), new Promise((_, no) => setTimeout(() => no(new Error('the worker did not restart for its update')), 30_000))]), a);
  assert.equal(code, 0, a.out());
  assert.deepEqual(fetched, [B]);
  assert.equal(fs.readFileSync(path.join(app, 'version.txt'), 'utf8').trim(), B, 'the app is B now');
  assert.equal(fs.readFileSync(path.join(base, `app.prev-${A.slice(0, 7)}`, 'version.txt'), 'utf8').trim(), A, 'A kept beside it');
  assert.equal(fs.readFileSync(path.join(app, 'local', 'workers', 'm1.json'), 'utf8'), '{"mine":true}', 'its config carried over');
  assert.equal((await w.job(id)).state, 'running', 'its run went on');
  // Its service starts it again, from the same folder.
  fs.writeFileSync(go, '');
  const b = worker(t, w, { name: 'w2', home: a.home, script: path.join(app, 'worker.mjs') });
  await settled(w, id);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses, j.exit], ['failed', 1, 0, 3], b.out());
  assert.equal(await logOf(w, id), 'first\nsecond\n', b.out());
  const m1 = (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1');
  assert.deepEqual([m1.jobq, m1.jobqSince, m1.updating], [B, null, null], b.out());
  assert.deepEqual(fetched, [B], 'on B, it fetches nothing more');
});

// #200: each wait has its own share of the test's minute, so a red names the step it waited on (each
// share is over 3 times the most it took beside a full PC suite: 5.7 s, 0.8 s, 4.4 s), not only that
// the minute ran out.
test('a job that ends while no worker runs: the next worker reports its exit, log and kept files (#91)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo first; while [ ! -e "${go}" ]; do sleep 0.1; done; echo k > k.txt; echo last`, keep: ['k.txt'] })).json.id;
  await w.until(async () => /first/.test(await logOf(w, id)), 20_000);
  await a.kill();
  fs.writeFileSync(go, '');
  const out = path.join(a.home, 'runs', `${id}-1`, 'io', 'exit');
  await w.until(async () => fs.existsSync(out), 10_000); // ended, with no worker
  const b = worker(t, w, { name: 'w2', home: a.home });
  await settled(w, id, undefined, 25_000);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses], ['done', 1, 0], b.out());
  assert.equal(await logOf(w, id), 'first\nlast\n');
  const files = await w.api('GET', `/api/jobs/${id}/files`);
  assert.equal(files.status, 200, b.out());
});

// The leader writes its exit, then ends. A restarted worker that looked for the exit first and only
// then for the leader would find neither when the leader ends between the two looks.
test('a leader that ends while the restarted worker looks for it: its exit is reported, never lost (#91)', { skip: POSIX_TREE, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const f = (n) => path.join(w.dir, n).replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo $PPID > "${f('leader')}"; echo first; while [ ! -e "${f('go')}" ]; do sleep 0.1; done; exit 3` })).json.id;
  await w.until(async () => /first/.test(await logOf(w, id)));
  await stopWorker(a);
  // The next worker's first look at the processes: the job ends, and its leader is gone, before it.
  const bin = path.join(w.dir, 'bin');
  fs.mkdirSync(bin);
  const exit = path.join(a.home, 'runs', `${id}-1`, 'io', 'exit').replace(/\\/g, '/');
  fs.writeFileSync(path.join(bin, 'ps'), `#!/usr/bin/env bash
if [ ! -e "${f('looked')}" ]; then
  : > "${f('looked')}"; : > "${f('go')}"
  while [ ! -e "${exit}" ] || kill -0 "$(cat "${f('leader')}")" 2>/dev/null; do sleep 0.05; done
fi
exec ${spawnSync('bash', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim()} "$@"
`, { mode: 0o755 });
  const b = worker(t, w, { name: 'w2', home: a.home, env: { PATH: `${bin}${path.delimiter}${isolatedPath()}` } });
  await settled(w, id);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses, j.exit], ['failed', 1, 0, 3], b.out());
  assert.ok(fs.existsSync(f('looked')), b.out());
});

test('cancelled after a restart: the whole tree goes, a grandchild in a session of its own too (#91)', { skip: POSIX_TREE, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const pids = path.join(w.dir, 'pids').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' sleep 60 & echo $! > "${pids}"; echo $$ >> "${pids}"; echo started; wait` })).json.id;
  await w.until(async () => /started/.test(await logOf(w, id)));
  const [grand, leader] = pidsIn(pids);
  // Seen at a beat (pid and start time): what a restarted worker knows it by.
  await w.until(async () => JSON.parse(fs.readFileSync(path.join(a.home, 'state.json'), 'utf8')).runs.some((r) => r.procs.some(([p]) => p === grand)));
  await a.kill();
  const b = worker(t, w, { name: 'w2', home: a.home });
  await w.until(async () => new RegExp(`job ${id} attempt 1: picked up again`).test(b.out()));
  await w.api('POST', `/api/jobs/${id}/cancel`, {}, 'agents');
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'cancelled', b.out());
  await w.until(async () => gone(grand) && gone(leader), 15_000);
});

test('a worker stopped during a cancel: the next one finishes the cancel, nothing of the job is left (#91)', { skip: POSIX_TREE, timeout: 90_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const pids = path.join(w.dir, 'pids').replace(/\\/g, '/');
  // It ignores TERM: only the KILL 10 s later ends it, so the stop comes while the cancel waits.
  const id = (await w.submit({ cmd: `trap '' TERM; echo $$ > "${pids}"; echo started; sleep 60; echo never` })).json.id;
  await w.until(async () => /started/.test(await logOf(w, id)));
  const [leader] = pidsIn(pids);
  await w.api('POST', `/api/jobs/${id}/cancel`, {}, 'agents');
  await w.until(async () => new RegExp(`job ${id} attempt 1: stop`).test(a.out()));
  await stopWorker(a);
  assert.equal(gone(leader), false, 'the stop came before the KILL');
  const b = worker(t, w, { name: 'w2', home: a.home });
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'cancelled', b.out());
  assert.ok(gone(leader), b.out());
  assert.doesNotMatch(await logOf(w, id), /never/);
});

test('a saved run whose pid now belongs to another process (another start time) is not adopted, nor that process killed (#91)', { skip: POSIX_TREE, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const pids = path.join(w.dir, 'pids').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo $$ > "${pids}"; echo started; sleep 60` })).json.id;
  await w.until(async () => /started/.test(await logOf(w, id)));
  await a.kill();
  const state = path.join(a.home, 'state.json');
  const st = JSON.parse(fs.readFileSync(state, 'utf8'));
  // The job is gone with no exit (its whole group killed), and its pid is someone else's now:
  for (const r of st.runs) try { process.kill(-r.pgid, 'SIGKILL'); } catch {}
  await w.until(async () => gone(pidsIn(pids)[0]));
  const decoy = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(decoy.pid, 'SIGKILL'); } catch {} });
  for (const r of st.runs) Object.assign(r, { pgid: decoy.pid, procs: [[decoy.pid, 'Thu Jan  1 00:00:00 1970'.replace(/\s+/g, ' ')]] });
  fs.writeFileSync(state, JSON.stringify(st));
  const b = worker(t, w, { name: 'w2', home: a.home });
  await w.until(async () => (await w.job(id)).attempt === 2 || /reported lost/.test(b.out()));
  assert.match(b.out(), new RegExp(`job ${id} attempt 1: .*reported lost`));
  assert.equal(gone(decoy.pid), false, 'the decoy lives');
});

test('after a reboot (another boot id) a saved run is lost, never picked up: its pids mean nothing now (#91)', { skip: POSIX_TREE, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const pids = path.join(w.dir, 'pids').replace(/\\/g, '/');
  const mark = path.join(w.dir, 'second').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `[ -e "${mark}" ] || { touch "${mark}"; echo $$ > "${pids}"; echo first; sleep 30; }; echo finished` })).json.id;
  await w.until(async () => /first/.test(await logOf(w, id)));
  await a.kill();
  const [leader] = pidsIn(pids);
  t.after(() => { try { process.kill(-leader, 'SIGKILL'); } catch {} });
  const state = path.join(a.home, 'state.json');
  fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(fs.readFileSync(state, 'utf8')), boot: 'another-boot' }));
  const b = worker(t, w, { name: 'w2', home: a.home });
  await settled(w, id);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses], ['done', 2, 1], b.out());
  assert.match(await logOf(w, id, 1), /first\n[\s\S]*the worker restarted after a reboot; this run was lost/);
  assert.match(b.out(), new RegExp(`job ${id} attempt 1: left by the last worker before a reboot, reported lost`));
});

// #121 N4: an exit file the leader wrote is digits; one that is not (empty: a crash before its bytes
// reached the disk) says nothing of how the job ended, so it is a failure, never a success.
test('an exit file with no number in it ends the job failed, not done (#121 N4)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo first; while [ ! -e "${go}" ]; do sleep 0.1; done` })).json.id;
  await w.until(async () => /first/.test(await logOf(w, id)), 20_000);
  await a.kill();
  fs.writeFileSync(go, '');
  const exit = path.join(a.home, 'runs', `${id}-1`, 'io', 'exit');
  await w.until(async () => fs.existsSync(exit), 10_000);
  fs.writeFileSync(exit, '');
  const b = worker(t, w, { name: 'w2', home: a.home });
  await settled(w, id, undefined, 25_000);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses, j.exit], ['failed', 1, 0, 1], b.out());
});

// #87: a job leaves nothing running. What it left when it ended (a daemon in a session of its own,
// gone before any beat saw it, and a nohup'd one) is stopped by its mark, and its log names each. The
// daemons are node, not sleep: a Mac's ps -E shows no environment for a platform binary (/bin/sleep).
test('a job leaves nothing running: what it left at its end is stopped, and its log names it (#87)', { skip: POSIX_TREE, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  worker(t, w);
  const pids = path.join(w.dir, 'pids').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' node -e 'setTimeout(() => {}, 600000)' & echo $! > "${pids}"; nohup node -e 'setTimeout(() => {}, 601000)' > /dev/null 2>&1 & echo $! >> "${pids}"; echo started` })).json.id;
  await settled(w, id);
  const [a, b] = pidsIn(pids);
  t.after(() => { for (const p of [a, b]) try { process.kill(p, 'SIGKILL'); } catch {} });
  assert.equal((await w.job(id)).exit, 0, await logOf(w, id));
  assert.deepEqual([gone(a), gone(b)], [true, true]);
  assert.match(await logOf(w, id), new RegExp(`^started\\n\\[jobq\\] left running: (node ${a}, node ${b}|node ${b}, node ${a}); stopped\\n$`));
});

// #323: the worker says a run's command at its start cut to 120 characters, and marks the cut with '…':
// a reader (and the real-profile guard) can tell a cut path from a whole one.
test('a worker says a long command cut at 120 characters, the cut marked … (#323)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const k = worker(t, w);
  const cmd = `echo started # ${'x'.repeat(150)}`;
  const id = (await w.submit({ cmd })).json.id;
  await settled(w, id);
  assert.equal((await w.job(id)).exit, 0, await logOf(w, id));
  assert.ok(k.out().includes(`) ${cmd.slice(0, 119)}…\n`), k.out());
});

// #121 N5: a stop (TERM) that comes while the worker looks for a run's leader (its pid and start
// time, from ps) waits for that look. Saved before it, the run was not launched yet as far as the
// next worker knew: reported lost and run again, while on a Mac (no marker) its leader ran on.
// The stand-in ps holds the first look made once the leader runs, until the test lets it go.
test('a worker stopped while it looks for a new run\'s leader keeps the run: the next one picks it up (#121 N5)', { skip: POSIX_TREE, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const f = (n) => path.join(w.dir, n).replace(/\\/g, '/');
  const home = path.join(w.dir, 'home-n5');
  const lead = path.join(home, 'runs', '1-1', 'sh', 'lead.sh').replace(/\\/g, '/');
  const bin = path.join(w.dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ps'), `#!/usr/bin/env bash
if [ -e "${f('hold')}" ] && pgrep -f "${lead}" > /dev/null; then
  : > "${f('looking')}"
  while [ -e "${f('hold')}" ]; do sleep 0.05; done
fi
exec ${spawnSync('bash', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim()} "$@"
`, { mode: 0o755 });
  fs.writeFileSync(f('hold'), '');
  const a = worker(t, w, { home, env: { PATH: `${bin}${path.delimiter}${isolatedPath()}` } });
  const id = (await w.submit({ cmd: `echo first; while [ ! -e "${f('go')}" ]; do sleep 0.1; done; exit 3` })).json.id;
  assert.equal(id, 1);
  await telling(w.until(async () => fs.existsSync(f('looking')), 20_000), a);
  a.p.kill('SIGTERM');
  await telling(w.until(async () => /SIGTERM: the runs go on/.test(a.out()), 10_000), a);
  fs.rmSync(f('hold'));
  await new Promise((r) => (a.p.exitCode !== null || a.p.signalCode !== null ? r() : a.p.on('exit', r)));
  fs.writeFileSync(f('go'), '');
  const b = worker(t, w, { name: 'w2', home });
  await telling(settled(w, id, undefined, 25_000), b);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses, j.exit], ['failed', 1, 0, 3], a.out() + b.out());
  assert.match(b.out(), new RegExp(`job ${id} attempt 1: picked up again`));
});

// #121 N5, review of #226: a claim whose reply comes while a stop waits for a launch must not start a
// run after the stop has saved and gone. Here the stop waits for the first run's leader look (held by
// the stand-in ps), and the proxy holds the next claim until then: its reply brings the second job.
// Started then, that job's run was saved claimed but never launched (or its leader ran, unsaved): the
// next worker reported it lost and ran it again. Kept as a claim not yet answered, the next worker
// asks again with the same request and gets the same claim: both jobs end in their first attempt.
test('a claim answered while a stop waits for a launch is left for the next worker: no run starts after the stop (#121 N5, review of #226)', { skip: POSIX_TREE, timeout: 90_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const f = (n) => path.join(w.dir, n).replace(/\\/g, '/');
  const home = path.join(w.dir, 'home-n5b');
  const bin = path.join(w.dir, 'bin');
  fs.mkdirSync(bin);
  const realPs = spawnSync('bash', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(bin, 'ps'), `#!/usr/bin/env bash
for n in 1 2; do
  if [ -e "${f('hold-')}$n" ] && pgrep -f "${home.replace(/\\/g, '/')}/runs/$n-1/sh/lead.sh" > /dev/null; then
    : > "${f('looking-')}$n"
    while [ -e "${f('hold-')}$n" ]; do sleep 0.05; done
  fi
done
exec ${realPs} "$@"
`, { mode: 0o755 });
  for (const n of [1, 2]) fs.writeFileSync(f(`hold-${n}`), '');
  // The proxy: once a claim has brought the first job, the next one waits for the test.
  let first = false, held = false, release;
  const gate = new Promise((r) => (release = r));
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const claim = req.url === '/api/claim';
    if (claim && first) held = true, await gate;
    const r = await passOn(w, req, Buffer.concat(chunks));
    if (claim && r?.status === 200) first = true;
    r?.to(res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { release(); srv.closeAllConnections(); srv.close(r); }));
  const a = worker(t, w, { home, url: `http://127.0.0.1:${srv.address().port}`, env: { PATH: `${bin}${path.delimiter}${isolatedPath()}` } });
  const cmd = `echo started; while [ ! -e "${f('go')}" ]; do sleep 0.1; done; exit 3`;
  const one = (await w.submit({ cmd })).json.id;
  await telling(w.until(async () => fs.existsSync(f('looking-1')) && held, 20_000), a);
  const two = (await w.submit({ lane: 'other', cmd })).json.id;
  a.p.kill('SIGTERM');
  await telling(w.until(async () => /SIGTERM: the runs go on/.test(a.out()), 10_000), a);
  release();
  // The answer taken in (the second run started) or left (said), while the stop still waits.
  await telling(w.until(async () => new RegExp(`job ${two} attempt 1: |claim answered after the stop`).test(a.out()), 10_000), a);
  fs.rmSync(f('hold-1'));
  const gone = () => a.p.exitCode !== null || a.p.signalCode !== null;
  await telling(w.until(async () => gone() || fs.existsSync(f('looking-2')), 20_000), a);
  fs.rmSync(f('hold-2'));
  await telling(w.until(async () => gone(), 20_000), a);
  fs.writeFileSync(f('go'), '');
  const b = worker(t, w, { name: 'w2', home });
  for (const id of [one, two]) await telling(settled(w, id, undefined, 30_000), b);
  const jobs = await Promise.all([one, two].map((id) => w.job(id)));
  assert.deepEqual(jobs.map((j) => [j.id, j.state, j.attempt, j.losses, j.exit]), [[one, 'failed', 1, 0, 3], [two, 'failed', 1, 0, 3]], a.out() + b.out());
});

// #121 N9: one worker per home. A second start on a live worker's home (the keeper's, or one by
// hand) leaves it alone: two would both pick up the same saved runs.
test('a second worker on a live worker\'s home does not start (#121 N9)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  await w.until(async () => /worker for m1/.test(a.out()), 20_000);
  const b = worker(t, w, { name: 'w2', home: a.home });
  await w.until(async () => b.p.exitCode !== null, 20_000);
  assert.equal(b.p.exitCode, 0, b.out());
  assert.match(b.out(), new RegExp(`a worker runs already \\(pid ${a.p.pid}\\)`));
  assert.doesNotMatch(b.out(), /worker for m1/);
});

// A run that burns 6 s of CPU time, however long that takes on a crowded machine, and then writes the share
// of a core it got on average. Its peak is never under that: half of it leaves room for the run's two ends.
const burn = (file) => `const t = Date.now(); while (process.cpuUsage().user < 6e6) for (let i = 0; i < 1e6; i++); fs.writeFileSync('${file}', String(6000 / (Date.now() - t)));`;
const shareIn = (file) => Number(fs.readFileSync(file, 'utf8'));

// #159: a plain run's beats carry its CPU use on every OS: on Windows from its Job Object, elsewhere
// from /proc or ps. Its peak reaches the job, as #156's idle flag and the 5-minute hold rule read it.
test('a plain run that keeps a core busy reports its CPU use: its peak reaches the job, on every OS (#159)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  worker(t, w);
  const burnt = path.join(tmp(t, 'peak'), 'burnt').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `node -e "${burn(burnt)}"` })).json.id;
  await settled(w, id);
  const j = await w.job(id);
  assert.equal(j.state, 'done', JSON.stringify(j));
  assert.ok(j.peak >= shareIn(burnt) / 2, `peak ${j.peak}, its share ${shareIn(burnt)}`);
  // Its history row keeps its whole CPU time: 6 s of one core, and what starting node takes.
  const { cpu_s, waits } = w.q.db.prepare('SELECT cpu_s, waits FROM history WHERE job = ?').get(id);
  assert.ok(cpu_s >= 3 && cpu_s < 12, `cpu_s ${cpu_s}`);
  assert.ok(JSON.parse(waits).loop > 0, waits); // #401: and the loopback's round trip while it ran
});

// A deploy restarts every worker: what a run used before it stays in its record.
test('a run picked up by a new worker keeps the peak and the CPU time the last one saw', { timeout: 90_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const d = tmp(t, 'peak-kept');
  const f = (n) => path.join(d, n).replace(/\\/g, '/');
  const a = worker(t, w);
  // Busy for 6 s of CPU time, then all but idle while the new worker looks.
  const id = (await w.submit({ cmd: `node -e "${burn(f('burnt'))} const i = setInterval(() => fs.existsSync('${f('go')}') && clearInterval(i), 200)"` })).json.id;
  await w.until(async () => fs.existsSync(f('burnt')), 40_000);
  a.p.kill('SIGTERM');
  await w.until(async () => a.p.exitCode !== null || a.p.signalCode !== null, 20_000);
  const [saw] = JSON.parse(fs.readFileSync(path.join(a.home, 'state.json'), 'utf8')).runs;
  assert.ok(saw.peak >= shareIn(f('burnt')) / 2 && saw.used >= 2, `saved: peak ${saw.peak}, used ${saw.used}, its share ${shareIn(f('burnt'))}`);
  const b = worker(t, w, { name: 'w2', home: a.home });
  await w.until(async () => /picked up again/.test(b.out()), 20_000);
  fs.writeFileSync(f('go'), '');
  await settled(w, id);
  const j = await w.job(id);
  assert.ok(j.state === 'done' && j.peak >= saw.peak, `${j.state}, peak ${j.peak}: ${b.out()}`);
  const { cpu_s } = w.q.db.prepare('SELECT cpu_s FROM history WHERE job = ?').get(id);
  assert.ok(cpu_s >= 3 && cpu_s < 12, `cpu_s ${cpu_s}`);
});

// #321: on a Mac someone works at, a plain run yields to them: background QoS (ps reads its priority
// as 4, a normal process's as 31) and nice 10, which its children inherit; a machine that only runs
// jobs runs them as they come.
const PRI = (pid) => `ps -o pri=,ni= -p ${pid} | awk '{print $1, $2}'`;
for (const yieldToUser of [true, false])
  test(`a Mac worker ${yieldToUser ? 'whose user comes first runs a plain run and its children at background QoS and nice 10' : 'that only runs jobs runs them at normal priority'} (#321)`, { skip: process.platform !== 'darwin' && 'taskpolicy: a Mac', timeout: 60_000 }, async (t) => {
    const w = await world(t);
    await w.on('m1');
    const k = worker(t, w, { extra: yieldToUser ? { yieldToUser } : {} });
    const id = (await w.submit({ cmd: `echo "run $(${PRI('$$')})"; sleep 2 & echo "child $(${PRI('$!')})"; wait` })).json.id;
    await settled(w, id);
    const log = await logOf(w, id);
    if (yieldToUser) assert.equal(log, 'run 4 10\nchild 4 10\n', k.out());
    else assert.match(log, /^run (?!4 )\d+ 0\nchild (?!4 )\d+ 0\n$/, k.out());
  });

test('yieldToUser: a run starts under taskpolicy -b and nice 10, each exec-ing the next (its leader stays the pid spawned); a Mac\'s plain runner only (#321)', () => {
  assert.deepEqual(yielding({ yieldToUser: true }, ['/bin/bash', 'run.sh']), ['taskpolicy', ['-b', 'nice', '-n', '10', '/bin/bash', 'run.sh']]);
  assert.deepEqual(yielding({}, ['/bin/bash', 'run.sh']), ['/bin/bash', ['run.sh']]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-yield-'));
  try {
    const cfg = (extra) => { const f = path.join(dir, 'w.json'); fs.writeFileSync(f, JSON.stringify({ machine: 'm', url: 'http://x', tokenFile: 't', home: dir, ...extra })); return f; };
    assert.throws(() => loadConfig(cfg({ yieldToUser: 'yes' })), /yieldToUser: true or false/);
    assert.throws(() => loadConfig(cfg({ yieldToUser: true, runner: 'systemd' })), /yieldToUser: a Mac's plain runner only/);
    if (process.platform === 'darwin') assert.equal(loadConfig(cfg({ yieldToUser: true })).yieldToUser, true);
    else assert.throws(() => loadConfig(cfg({ yieldToUser: true })), /yieldToUser: a Mac's plain runner only/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// #165: a cancel ends the whole run, on every OS. The busy process is a grandchild of the run's
// leader (lead.sh, run.sh, the command), and it writes its own pid: on Windows, Git Bash's fork and
// exec break the parent chain, and taskkill /T missed it.
test('a cancelled plain run leaves no process of it alive, on every OS (#165)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const pid = path.join(w.dir, 'pid').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `P="${pid}" node -e "require('fs').writeFileSync(process.env.P, String(process.pid)); setInterval(() => {}, 1000)"` })).json.id;
  await w.until(async () => fs.existsSync(pid) && fs.readFileSync(pid, 'utf8') !== '');
  const busy = Number(fs.readFileSync(pid, 'utf8'));
  t.after(() => { try { process.kill(busy, 'SIGKILL'); } catch {} });
  await w.api('POST', `/api/jobs/${id}/cancel`, {}, 'agents');
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'cancelled', a.out());
  await w.until(async () => gone(busy), 15_000);
});

test('winjob: built once into the worker\'s home; with no csc it says so (#159)', { skip: process.platform !== 'win32' && 'Windows', timeout: 120_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-winjob-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.throws(() => winjobExe(home, path.join(home, 'no-windows')), /no csc\.exe in .*\.NET Framework 4/);
  fs.writeFileSync(path.join(home, 'winjob-0123456789ab.exe'), ''); // an older build
  const exe = winjobExe(home);
  const at = fs.statSync(exe).mtimeMs;
  assert.equal(winjobExe(home, path.join(home, 'no-windows')), exe, 'not built again: no csc needed');
  assert.equal(fs.statSync(exe).mtimeMs, at);
  assert.deepEqual(fs.readdirSync(home), [path.basename(exe)]);
  assert.equal(spawnSync(exe, ['cpu', `test-none-${process.pid}`]).status, 2, 'no such job');
  // #177: a home not made yet is made; a csc that fails says what it printed.
  const fresh = path.join(home, 'fresh');
  assert.equal(path.dirname(winjobExe(fresh)), fresh);
  const csc = path.join(home, 'win', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  fs.mkdirSync(path.dirname(csc), { recursive: true });
  fs.copyFileSync(process.execPath, csc); // node as csc: it refuses csc's options, on stderr
  assert.throws(() => winjobExe(path.join(home, 'other'), path.join(home, 'win')), /building winjob with .*csc\.exe failed: .*bad option: -utf8output/); // its messages in UTF-8, as they are read (#184)
});

// #197: a csc that hangs (a stand-in that sleeps, built with the real csc) is stopped at the time
// limit, with a reason: the build runs inside a beat, and a hung one would stop the beats.
test('winjob: a csc that hangs is stopped at the build\'s time limit, with a reason (#197)', { skip: process.platform !== 'win32' && 'Windows', timeout: 60_000 }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-winjob-hang-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const real = cscOf();
  assert.ok(real, 'no csc.exe (.NET Framework 4)');
  const root = path.join(home, 'win');
  const csc = path.join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  fs.mkdirSync(path.dirname(csc), { recursive: true });
  fs.writeFileSync(path.join(home, 'sleep.cs'), 'class P { static void Main() { System.Threading.Thread.Sleep(600000); } }');
  execFileSync(real, ['-nologo', `-out:${csc}`, path.join(home, 'sleep.cs')], { windowsHide: true, stdio: 'pipe' });
  const t0 = Date.now();
  assert.throws(() => winjobExe(path.join(home, 'w'), root, 2000), /building winjob with .*csc\.exe took over 2 s: stopped/);
  assert.ok(Date.now() - t0 < 20_000, `${Date.now() - t0} ms`);
  assert.equal(spawnSync('tasklist', ['/FI', `IMAGENAME eq csc.exe`, '/FO', 'CSV', '/V'], { encoding: 'utf8' }).stdout.includes(csc), false, 'not left running');
});

// #177 review: a holder on its own, running node scripts that wait for files (no fixed waits).
const untilTrue = async (fn, ms = 15_000) => {
  for (const end = Date.now() + ms; !(await fn()); ) {
    if (Date.now() > end) throw new Error(`untilTrue: not true after ${ms} ms: ${fn}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
function holderScripts(dir) {
  const f = (n) => path.join(dir, n).replace(/\\/g, '/');
  // The job: a child that ends on child-go, then itself on go.
  fs.writeFileSync(f('child.js'), `const fs = require('fs'); fs.writeFileSync('${f('child-up')}', ''); setInterval(() => fs.existsSync('${f('child-go')}') && process.exit(0), 50);`);
  fs.writeFileSync(f('job.js'), `const fs = require('fs'); require('child_process').spawn(process.execPath, ['${f('child.js')}'], { stdio: 'ignore' }); setInterval(() => fs.existsSync('${f('go')}') && process.exit(0), 50);`);
  return f;
}
const holderCpu = (exe, name) => spawnSync(exe, ['cpu', name], { encoding: 'utf8' }).stdout.trim().split(' ').map(Number);

test('winjob: a job down to fewer live processes says so; its holder ends when nothing of it runs (#177 S2)', { skip: process.platform !== 'win32' && 'Windows', timeout: 120_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-winjob-'));
  const name = `test-s2-${process.pid}`;
  const exe = winjobExe(home);
  t.after(() => (spawnSync(exe, ['kill', name]), fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }))); // the job first: it holds files there
  const f = holderScripts(home);
  const h = spawn(exe, ['run', name, process.execPath, f('job.js')], { stdio: 'ignore', detached: true });
  await untilTrue(() => fs.existsSync(f('child-up')));
  const [, before] = holderCpu(exe, name);
  assert.ok(before >= 2, `live ${before}`);
  fs.writeFileSync(f('child-go'), '');
  await untilTrue(() => holderCpu(exe, name)[1] < before);
  fs.writeFileSync(f('go'), '');
  await new Promise((r) => (h.exitCode !== null ? r() : h.on('exit', r)));
  assert.equal(spawnSync(exe, ['cpu', name]).status, 2, 'its name is gone with it');
});

// #266: `winjob kill` returns only once every process of the job has ended, so what they held is free.
// TerminateJobObject alone only starts their end: a world's folder removed right after it was refused
// (EPERM) on a loaded PC. Eight processes with their cwd and an open file in one folder, three rounds:
// the folder goes at once after each kill, with no retries.
test('winjob: kill returns once every process of the job has ended; their folder can be removed at once (#266)', { skip: process.platform !== 'win32' && 'Windows', timeout: 120_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-winjob-'));
  const exe = winjobExe(home);
  const names = [];
  t.after(() => { for (const n of names) spawnSync(exe, ['kill', n]); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  // winjob runs "<exe>" "<arg>": each round's script names its folder. The job's first process (this
  // script) holds a file there too, and says its pid: the kill must wait for it as well.
  const many = (d) => `const { spawn } = require('child_process');
const fs = require('fs');
fs.openSync(${JSON.stringify(d)} + '/root-held', 'w');
fs.writeFileSync(${JSON.stringify(d)} + '/root-' + process.pid, '');
const code = "require('fs').openSync('held', 'w'); require('fs').writeFileSync('up-' + process.pid, ''); setInterval(() => {}, 1000);";
for (let i = 0; i < 8; i++) spawn(process.execPath, ['-e', code], { cwd: ${JSON.stringify(d)}, stdio: 'ignore' });
setInterval(() => {}, 1000);
`;
  for (let round = 0; round < 3; round++) {
    const d = path.join(home, `hold-${round}`);
    fs.mkdirSync(d);
    const js = path.join(home, `many-${round}.js`);
    fs.writeFileSync(js, many(d));
    const name = `test-266-${process.pid}-${round}`;
    names.push(name);
    const h = spawn(exe, ['run', name, process.execPath, js], { stdio: 'ignore', detached: true });
    await untilTrue(() => fs.readdirSync(d).filter((f) => f.startsWith('up-')).length === 8);
    const pids = fs.readdirSync(d).filter((f) => /^(up|root)-\d+$/.test(f)).map((f) => f.split('-')[1]);
    const k = spawnSync(exe, ['kill', name], { encoding: 'utf8' });
    assert.equal(k.status, 0, k.stderr);
    // Every process of the job was waited for, its first (the script) too.
    const waited = k.stdout.trim().split(/\s+/);
    assert.deepEqual(pids.filter((p) => !waited.includes(p)), [], `waited for ${waited}, the job's are ${pids}`);
    fs.rmSync(d, { recursive: true }); // no retries: every holder of it has ended
    await new Promise((r) => (h.exitCode !== null ? r() : h.on('exit', r)));
  }
});

test('winjob: an older build a live holder still runs does not stop the worker\'s start; it goes once free (#177 B1)', { skip: process.platform !== 'win32' && 'Windows', timeout: 120_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-winjob-'));
  const name = `test-b1-${process.pid}`;
  const exe = winjobExe(home);
  const old = path.join(home, 'winjob-0123456789ab.exe');
  t.after(() => (spawnSync(exe, ['kill', name]), fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }))); // the job first: it holds files there
  fs.copyFileSync(exe, old);
  fs.rmSync(exe); // this start builds again, as after an upgrade that changed winjob.cs
  const f = holderScripts(home);
  const h = spawn(old, ['run', name, process.execPath, f('job.js')], { stdio: 'ignore', detached: true });
  await untilTrue(() => fs.existsSync(f('child-up')));
  assert.equal(winjobExe(home), exe);
  assert.ok(fs.existsSync(old), 'in use: kept');
  fs.writeFileSync(f('child-go'), '');
  fs.writeFileSync(f('go'), '');
  await new Promise((r) => (h.exitCode !== null ? r() : h.on('exit', r)));
  assert.equal(winjobExe(home), exe, 'nothing to build: the start still tidies');
  assert.equal(fs.existsSync(old), false, 'free now: gone');
});

// #177 S3: a holder that cannot start the run says why, in the run's log, and that is its reason.
test('Windows: a plain run whose holder cannot start it fails with the holder\'s reason in its log (#177 S3)', { skip: process.platform !== 'win32' && 'Windows', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const k = worker(t, w, { extra: { bash: path.join(w.dir, 'no-bash.exe') } });
  const id = (await w.submit({ cmd: 'echo never' })).json.id;
  await settled(w, id);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.exit], ['failed', 127], k.out());
  const log = await logOf(w, id);
  assert.match(log, /\[jobq\] could not start: winjob: CreateProcess .*no-bash\.exe \(error 2\)/, log);
  assert.doesNotMatch(log, /killed from outside jobq/);
});

// #184: holder faults no real job can cause, in builds of winjob.cs this test makes itself (the
// product has no test branch): one whose job never reaches its completion port (only the 1-s recheck
// can end it), and one whose first recheck query fails. Each recheck leaves a tick in a file.
const WINJOB_CS = fileURLToPath(new URL('../winjob.cs', import.meta.url));
function winjobVariant(t, edits, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-winjob-variant-'));
  const exe = path.join(dir, 'winjob.exe');
  t.after(() => (spawnSync(exe, ['kill', name]), fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))); // the job first: it holds files there
  let src = fs.readFileSync(WINJOB_CS, 'utf8').replace(/\r\n/g, '\n'); // a CRLF checkout (core.autocrlf) has the same lines
  for (const [from, to] of edits) {
    assert.equal(src.split(from).length, 2, `winjob.cs has this once: ${from}`);
    src = src.replace(from, to);
  }
  fs.writeFileSync(path.join(dir, 'winjob.cs'), src);
  const csc = cscOf();
  assert.ok(csc, 'no csc.exe (.NET Framework 4)');
  execFileSync(csc, ['-nologo', '-utf8output', `-out:${exe}`, path.join(dir, 'winjob.cs')], { windowsHide: true, stdio: 'pipe' });
  return { exe, dir };
}
const NO_PORT = ['if (port == IntPtr.Zero || !SetInformationJobObject(job, 7, ref p, Marshal.SizeOf(p)))', 'if (port == IntPtr.Zero)'];
const TICKS = (failFirst) => ['  static long[] Accounting(IntPtr job) {\n', `  static int calls;\n  static long[] Accounting(IntPtr job) {\n    System.IO.File.AppendAllText(Environment.GetEnvironmentVariable("JOBQ_TEST_TICKS"), "x");\n    if (${failFirst ? '++calls == 1' : 'false'}) return null;\n`];
const holderOf = (exe, name, f, ticks) => spawn(exe, ['run', name, process.execPath, f('job.js')], { stdio: 'ignore', detached: true, env: { ...childEnv(path.dirname(ticks)), JOBQ_TEST_TICKS: ticks } });

// #180: with no csc the worker still beats and says why; it retries, and runs jobs once csc is there.
test('a Windows worker that cannot build winjob beats, says why and runs nothing; once csc is there it runs jobs, by itself (#180)', { skip: process.platform !== 'win32' && 'Windows', timeout: 120_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const root = path.join(w.dir, 'win');
  fs.mkdirSync(path.join(root, 'Microsoft.NET'), { recursive: true });
  const k = worker(t, w, { extra: { cscRoot: root } });
  const m1 = async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1');
  await w.until(async () => (await m1()).cannot);
  assert.match((await m1()).cannot, /^no csc\.exe in .*Microsoft\.NET \(\.NET Framework 4\)/, k.out());
  const id = (await w.submit({ cmd: 'echo ran' })).json.id;
  await w.until(async () => JSON.stringify((await w.job(id)).place ?? '').includes('cannot run jobs'));
  assert.equal((await w.job(id)).state, 'queued');
  // .NET Framework installed: the real one's folder, where this root looks for it.
  const framework = path.dirname(path.dirname(cscOf()));
  const link = path.join(root, 'Microsoft.NET', path.basename(framework));
  fs.symlinkSync(framework, link, 'junction');
  w.ends.push(async () => fs.unlinkSync(link)); // the link alone, before the world's folder goes
  await settled(w, id);
  assert.deepEqual([(await w.job(id)).state, (await m1()).cannot], ['done', null], k.out());
  assert.match(await logOf(w, id), /^ran$/m);
});

// #180 review: a red leaves no run behind: its go file is written, and the world's folder (which holds
// the file) stays until the run has ended (its exit there) or is gone (reported, or cancelled and
// removed), or the folder could go before the job sees the file.
const endsRun = (w, go, exit) => w.ends.push(async () => {
  fs.writeFileSync(go, '');
  await w.until(async () => fs.existsSync(exit) || !fs.existsSync(path.dirname(path.dirname(exit))), 20_000).catch(() => {});
});

// #180 review: until the server has had n more beats of the worker, counted at the proxy in front
// of it (a claim, refused or not, moves lastBeat too, so lastBeat cannot count them). A worker's beats
// never overlap: once the n+1th has come, the n before it are answered.
const beats = async (w, seen, n) => {
  const want = seen.beats + n + 1;
  await w.until(async () => seen.beats >= want);
};

// #180 review B1: the server last heard m1 with no reason (it restarted, or the last worker could run
// jobs), and the new worker's first claim may come before its first beat: the claim says it too.
test('a Windows worker that cannot build winjob claims nothing, even before its first beat is heard (#180)', { skip: process.platform !== 'win32' && 'Windows', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  await w.beat('m1');
  const id = (await w.submit({ cmd: 'echo ran' })).json.id;
  const root = path.join(w.dir, 'win');
  fs.mkdirSync(path.join(root, 'Microsoft.NET'), { recursive: true });
  const { url, seen } = await claimCounter(t, w);
  const k = worker(t, w, { url, extra: { cscRoot: root } });
  await w.until(async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').cannot);
  await beats(w, seen, 3);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt], ['queued', 0], k.out());
});

// #180 review B2: saved runs a worker that cannot build winjob cannot watch are kept as they were (in
// its beats and state.json, never reported lost: one requeued would run twice, uncapped), and picked
// up once winjob builds.
test('a Windows worker restarted while it cannot build winjob keeps its saved runs, and picks them up once it can (#180)', { skip: process.platform !== 'win32' && 'Windows', timeout: 120_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `printf toolarge > "$JOBQ_CACHE/item"; echo first; while [ ! -e "${go}" ]; do sleep 0.1; done; echo second; exit 3` })).json.id;
  await w.until(async () => /first/.test(await logOf(w, id)));
  endsRun(w, go, path.join(a.home, 'runs', `${id}-1`, 'io', 'exit'));
  await a.kill();
  // A new winjob.cs, and no csc to build it: the old build is not this version's (its holder still
  // runs it, so it is moved, not removed).
  const exe = fs.readdirSync(a.home).find((f) => /^winjob-\w+\.exe$/.test(f));
  fs.renameSync(path.join(a.home, exe), path.join(a.home, `${exe}.old`));
  const root = path.join(w.dir, 'win');
  fs.mkdirSync(path.join(root, 'Microsoft.NET'), { recursive: true });
  const { url, seen } = await claimCounter(t, w);
  const b = worker(t, w, { url, name: 'w2', home: a.home, extra: { cscRoot: root, cacheRepoBytes: 5 } });
  await w.until(async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').cannot);
  await w.until(async () => /cache tidy at start/.test(b.out()));
  assert.ok(fs.existsSync(path.join(jobEnv({}, { home: a.home }, { repo: 't/repo' }).JOBQ_CACHE, 'item')), `its cache is its run's still: ${b.out()}`);
  w.T += 60_000; // past the server's claim grace: a run its beats did not list would be dead now
  await beats(w, seen, 3);
  let j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses], ['running', 1, 0], b.out());
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.home, 'state.json'), 'utf8')).runs.length, 1, 'kept in state.json');
  const framework = path.dirname(path.dirname(cscOf()));
  const link = path.join(root, 'Microsoft.NET', path.basename(framework));
  fs.symlinkSync(framework, link, 'junction');
  w.ends.push(async () => fs.unlinkSync(link));
  await w.until(async () => new RegExp(`job ${id} attempt 1: picked up again`).test(b.out()));
  fs.writeFileSync(go, '');
  await settled(w, id);
  j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses, j.exit], ['failed', 1, 0, 3], b.out());
  assert.equal(await logOf(w, id), 'first\nsecond\n', b.out());
});

// #180 review: while a kept run is taken back (here its first look, winjob's cpu, waits for a file), it
// is in state.json still: a save then (the claims save each answer, a stop saves too) keeps it, or the
// next worker would take its folder for nobody's while it runs on. No claim is taken meanwhile. A stop
// for it, cancelled while it is kept, is said once, and done once it is taken back.
const GATED = ['    if (a.Length == 2 && (a[0] == "cpu" || a[0] == "kill")) {', '    string gate = Environment.GetEnvironmentVariable("JOBQ_TEST_GATE");\n    if (gate != null && a.Length == 2 && a[0] == "cpu") {\n      System.IO.File.WriteAllText(gate + ".asked", "");\n      while (!System.IO.File.Exists(gate)) System.Threading.Thread.Sleep(50);\n    }\n    if (a.Length == 2 && (a[0] == "cpu" || a[0] == "kill")) {'];
test('a kept run stays in state.json while the worker takes it back, nothing is claimed meanwhile, and its stop waits for it (#180)', { skip: process.platform !== 'win32' && 'Windows', timeout: 120_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo first; while [ ! -e "${go}" ]; do sleep 0.1; done; echo second; exit 3` })).json.id;
  await w.until(async () => /first/.test(await logOf(w, id)));
  endsRun(w, go, path.join(a.home, 'runs', `${id}-1`, 'io', 'exit'));
  await a.kill();
  const exe = fs.readdirSync(a.home).find((f) => /^winjob-\w+\.exe$/.test(f));
  fs.renameSync(path.join(a.home, exe), path.join(a.home, `${exe}.old`));
  const root = path.join(w.dir, 'win');
  fs.mkdirSync(path.join(root, 'Microsoft.NET'), { recursive: true });
  const gate = path.join(w.dir, 'gate');
  const { exe: gated } = winjobVariant(t, [GATED], `test-gate-${process.pid}`);
  const other = (await w.submit({ cmd: 'echo other' })).json.id; // waits for m1
  const { url, seen } = await claimCounter(t, w);
  const b = worker(t, w, { url, name: 'w2', home: a.home, extra: { cscRoot: root }, env: { JOBQ_TEST_GATE: gate } });
  w.ends.push(async () => fs.writeFileSync(gate, '')); // a red leaves no winjob waiting on it
  await telling(w.until(async () => /kept as it was until winjob builds/.test(b.out())), b);
  await w.api('POST', `/api/jobs/${id}/cancel`, {}, 'agents');
  const waits = new RegExp(`job ${id} attempt 1: stop \\(cancel\\) waits until winjob builds`, 'g');
  await telling(w.until(async () => b.out().match(waits)), b);
  await beats(w, seen, 3);
  assert.equal(b.out().match(waits).length, 1, 'said once');
  // This version's build is there now (no csc needed): the next retry takes it, and takes the run back.
  fs.copyFileSync(gated, path.join(a.home, exe));
  await telling(w.until(async () => fs.existsSync(`${gate}.asked`)), b);
  const state = path.join(a.home, 'state.json');
  const runsIn = () => { try { return JSON.parse(fs.readFileSync(state, 'utf8')).runs.map((r) => r.id); } catch { return null; } };
  const at = fs.statSync(state).mtimeMs;
  await telling(w.until(async () => fs.statSync(state).mtimeMs > at && runsIn() !== null), b); // saved while it is taken back
  assert.deepEqual(runsIn(), [id], b.out());
  assert.deepEqual([(await w.job(other)).state], ['queued'], 'no claim while it is taken back');
  fs.writeFileSync(gate, '');
  await telling(w.until(async () => new RegExp(`job ${id} attempt 1: picked up again`).test(b.out())), b);
  await telling(settled(w, id), b);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses], ['cancelled', 1, 0], b.out());
});

test('replaceFile: a rename refused for a moment (EPERM, EBUSY, EACCES) is tried again; one that keeps failing, or fails otherwise, is given back, never thrown (#219)', { timeout: 10_000 }, () => {
  const err = (code) => Object.assign(new Error(`${code}: rename`), { code });
  const pauses = [];
  const pause = (ms) => pauses.push(ms);
  let n = 0;
  assert.equal(replaceFile('a', 'b', { rename: () => { if (n++ < 2) throw err('EPERM'); }, pause }), null);
  assert.deepEqual([n, pauses.length], [3, 2]);
  for (const code of ['EBUSY', 'EACCES']) {
    n = 0;
    assert.equal(replaceFile('a', 'b', { rename: () => { n++; throw err(code); }, pause }).code, code);
    assert.equal(n, REPLACE_TRIES, code);
  }
  n = 0;
  assert.equal(replaceFile('a', 'b', { rename: () => { n++; throw err('ENOENT'); }, pause }).code, 'ENOENT');
  assert.equal(n, 1, 'not tried again');
});

// #219: on Windows a rename over a file that another process has open is refused (EPERM): an AV scan,
// the indexer, a reader of state.json (the #180 test's poll killed a worker so). A save never kills
// the worker: it tries again a little, then says so and keeps the last state.json, and saves again at
// its next save (the claim loop saves every beat).
test('Windows: a state.json held open elsewhere does not kill the worker: it says so, and saves once it is let go (#219)', { skip: process.platform !== 'win32' && 'a rename over an open file works on POSIX', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  await telling(w.until(async () => /worker for m1/.test(a.out()), 20_000), a);
  const state = path.join(a.home, 'state.json');
  const fd = fs.openSync(state, 'r');
  let open = true;
  t.after(() => open && fs.closeSync(fd));
  // As Windows does it: while it is open, a rename over it is refused.
  fs.writeFileSync(`${state}.probe`, '');
  assert.throws(() => fs.renameSync(`${state}.probe`, state), { code: 'EPERM' });
  fs.rmSync(`${state}.probe`);
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo first; while [ ! -e "${go}" ]; do sleep 0.1; done` })).json.id;
  await telling(w.until(async () => /state\.json could not be replaced \(EPERM\)/.test(a.out()), 20_000), a);
  assert.equal(a.p.exitCode, null, a.out());
  fs.closeSync(fd);
  open = false;
  const runsIn = () => { try { return JSON.parse(fs.readFileSync(state, 'utf8')).runs.map((r) => r.id); } catch { return []; } };
  await telling(w.until(async () => runsIn().includes(id), 10_000), a);
  assert.match(a.out(), /state\.json saved again/);
  fs.writeFileSync(go, '');
  await telling(settled(w, id, undefined, 25_000), a);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses], ['done', 1, 0], a.out());
});

// #219: a state.json.tmp it cannot write (here a folder in its place) is said the same way, on every
// OS; once it can, it saves again.
test('a state.json.tmp that cannot be written does not kill the worker: it says so, and saves once it can (#219)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  const tmp = path.join(home, 'state.json.tmp');
  fs.mkdirSync(tmp, { recursive: true });
  const a = worker(t, w, { home });
  await telling(w.until(async () => /state\.json could not be replaced \(E[A-Z]+\)/.test(a.out()), 20_000), a);
  fs.rmSync(tmp, { recursive: true });
  await telling(w.until(async () => /state\.json saved again/.test(a.out()), 20_000), a);
  assert.equal(a.p.exitCode, null, a.out());
});

// #212: a winjob cpu query that fails (or times out) says nothing of the job: unknown, asked again at
// the next look, never "gone". A restarted worker whose first query fails picks its run up again; with
// "gone" it reported a live run lost and killed it. The stand-in fails its first cpu call only: each
// call is a process of its own, so the once is a file.
const FAIL_ONCE = ['    if (a.Length == 2 && (a[0] == "cpu" || a[0] == "kill")) {', '    string once = Environment.GetEnvironmentVariable("JOBQ_TEST_FAIL_ONCE");\n    if (once != null && a.Length == 2 && a[0] == "cpu" && !System.IO.File.Exists(once)) {\n      System.IO.File.WriteAllText(once, "");\n      return Fail("QueryInformationJobObject");\n    }\n    if (a.Length == 2 && (a[0] == "cpu" || a[0] == "kill")) {'];
test('a restarted worker whose first look at a run fails picks it up again: a failed query is not a run gone (#212)', { skip: process.platform !== 'win32' && 'Windows', timeout: 120_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo first; while [ ! -e "${go}" ]; do sleep 0.1; done; echo last` })).json.id;
  await w.until(async () => /first/.test(await logOf(w, id)));
  endsRun(w, go, path.join(a.home, 'runs', `${id}-1`, 'io', 'exit'));
  await a.kill();
  const exe = fs.readdirSync(a.home).find((f) => /^winjob-\w+\.exe$/.test(f));
  const { exe: failing } = winjobVariant(t, [FAIL_ONCE], `test-once-${process.pid}`);
  fs.renameSync(path.join(a.home, exe), path.join(a.home, `${exe}.old`)); // its run's holder still runs it
  fs.copyFileSync(failing, path.join(a.home, exe)); // this version's build, as far as the worker knows
  const once = path.join(w.dir, 'once');
  const b = worker(t, w, { name: 'w2', home: a.home, env: { JOBQ_TEST_FAIL_ONCE: once } });
  await telling(w.until(async () => new RegExp(`job ${id} attempt 1: (picked up again|left by the last worker)`).test(b.out())), b);
  assert.ok(fs.existsSync(once), `its first query failed: ${b.out()}`);
  assert.match(b.out(), new RegExp(`job ${id} attempt 1: picked up again`));
  fs.writeFileSync(go, '');
  await telling(settled(w, id), b);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses, j.exit], ['done', 1, 0, 0], b.out());
  assert.equal(await logOf(w, id), 'first\nlast\n');
});

// #440: on a Mac (and on Linux without a cgroup) a run lives while ps lists it. On a machine out of memory ps gave
// no answer in its 30 s, the empty list was taken for "gone", and the worker reported live runs lost, killed them
// and ran them again (29 Dec 2026: four in twenty minutes). No answer is "not known". The stand-in ps ends as
// one does that is stopped at its limit, while a file is there.
const mutePs = (t, w) => {
  const bin = path.join(w.dir, 'bin');
  const mute = path.join(w.dir, 'mute');
  const asked = path.join(w.dir, 'asked');
  fs.mkdirSync(bin);
  const real = execFileSync('sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'ps'), `#!/bin/sh\n[ -e '${mute}' ] || exec ${real} "$@"\necho x >> '${asked}'\nkill -9 $$\n`, { mode: 0o755 });
  const looks = () => (fs.existsSync(asked) ? fs.readFileSync(asked, 'utf8').length / 2 : 0);
  return { env: { PATH: `${bin}:${childEnv(w.dir).PATH}` }, on: () => fs.writeFileSync(mute, ''), off: () => fs.rmSync(mute), looks };
};
test('a run whose worker gets no answer from ps goes on, and ends with its own exit in its first attempt (#440)', { skip: POSIX_TREE, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const ps = mutePs(t, w);
  const k = worker(t, w, { env: ps.env });
  const go = path.join(w.dir, 'go');
  const id = (await w.submit({ cmd: `echo first; for i in $(seq 400); do [ -e '${go}' ] && break; sleep 0.1; done; echo last` })).json.id;
  await w.until(async () => /first/.test(await logOf(w, id)));
  ps.on();
  await telling(w.until(async () => ps.looks() >= 5), k); // some beats, each with no answer
  assert.deepEqual([(await w.job(id)).state, (await w.job(id)).attempt], ['running', 1], k.out());
  ps.off();
  await telling(w.until(async () => /ps answers again/.test(k.out())), k);
  fs.writeFileSync(go, '');
  await telling(settled(w, id), k);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses, j.exit], ['done', 1, 0, 0], k.out());
  assert.equal(await logOf(w, id), 'first\nlast\n');
  assert.equal((k.out().match(/ps gave no answer/g) ?? []).length, 1, k.out());
});
test('a restarted worker that gets no answer from ps picks its run up again (#440)', { skip: POSIX_TREE, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const ps = mutePs(t, w);
  const a = worker(t, w, { env: ps.env });
  const go = path.join(w.dir, 'go');
  const id = (await w.submit({ cmd: `echo first; for i in $(seq 400); do [ -e '${go}' ] && break; sleep 0.1; done; echo last` })).json.id;
  await w.until(async () => /first/.test(await logOf(w, id)));
  await a.kill();
  ps.on();
  const b = worker(t, w, { name: 'w2', home: a.home, env: ps.env });
  await telling(w.until(async () => new RegExp(`job ${id} attempt 1: (picked up again|left by the last worker)|reported lost`).test(b.out())), b);
  assert.match(b.out(), new RegExp(`job ${id} attempt 1: picked up again`));
  ps.off();
  fs.writeFileSync(go, '');
  await telling(settled(w, id), b);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses, j.exit], ['done', 1, 0, 0], b.out());
});
test('a run stopped while ps gives no answer: its end is said, and its slot freed, only once ps shows it gone (#440)', { skip: POSIX_TREE, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const ps = mutePs(t, w);
  const k = worker(t, w, { env: ps.env });
  const id = (await w.submit({ cmd: 'echo first; sleep 50' })).json.id;
  await w.until(async () => /first/.test(await logOf(w, id)));
  ps.on();
  await telling(w.until(async () => ps.looks() >= 2), k);
  await w.api('POST', `/api/jobs/${id}/cancel`, {}, 'agents');
  const n = ps.looks();
  await telling(w.until(async () => ps.looks() >= n + 5), k);
  assert.doesNotMatch(k.out(), new RegExp(`job ${id} attempt 1: exit`));
  ps.off();
  await telling(settled(w, id), k);
  assert.equal((await w.job(id)).state, 'cancelled', k.out());
  await telling(w.until(async () => new RegExp(`job ${id} attempt 1: exit 143`).test(k.out())), k);
  assert.doesNotMatch(k.out(), /would not die/);
});

// #217: since #212 a failed winjob cpu query is "unknown", and the run counts as running; a run whose
// every query fails would go unseen. 12 failed looks in a row are said once, and said again only after
// a look answers and the failures start over. The stand-in fails while a file is there and counts its
// looks in another.
const CPU_FAILS = ['    if (a.Length == 2 && (a[0] == "cpu" || a[0] == "kill")) {', '    string ctl = Environment.GetEnvironmentVariable("JOBQ_TEST_CPU_FAILS");\n    if (ctl != null && a.Length == 2 && a[0] == "cpu") {\n      System.IO.File.AppendAllText(ctl + ".looks", "x");\n      if (System.IO.File.Exists(ctl)) return Fail("QueryInformationJobObject");\n    }\n    if (a.Length == 2 && (a[0] == "cpu" || a[0] == "kill")) {'];
test('a run whose winjob cpu query keeps failing is said once per run of failures, so a broken winjob shows (#217)', { skip: process.platform !== 'win32' && 'Windows', timeout: 120_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  const name = path.basename(winjobExe(path.join(w.dir, 'build'))); // this version's file name
  const { exe } = winjobVariant(t, [CPU_FAILS], `test-fails-${process.pid}`);
  fs.mkdirSync(home, { recursive: true });
  fs.copyFileSync(exe, path.join(home, name)); // already built, as far as the worker knows
  const ctl = path.join(w.dir, 'fails');
  fs.writeFileSync(ctl, '');
  const looks = () => (fs.existsSync(`${ctl}.looks`) ? fs.statSync(`${ctl}.looks`).size : 0);
  const k = worker(t, w, { home, env: { JOBQ_TEST_CPU_FAILS: ctl } });
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo first; while [ ! -e "${go}" ]; do sleep 0.1; done; echo last` })).json.id;
  endsRun(w, go, path.join(home, 'runs', `${id}-1`, 'io', 'exit'));
  const said = () => (k.out().match(new RegExp(`job ${id} attempt 1: winjob cpu has failed 12 times in a row \\(winjob: QueryInformationJobObject`, 'g')) ?? []).length;
  await telling(w.until(async () => said() === 1), k);
  const n = looks();
  await telling(w.until(async () => looks() >= n + 12), k); // 12 more failed looks: still said once
  assert.equal(said(), 1, k.out());
  fs.rmSync(ctl); // the queries answer again
  const m = looks();
  await telling(w.until(async () => looks() >= m + 3), k);
  fs.writeFileSync(ctl, ''); // and fail again: a new run of failures
  await telling(w.until(async () => said() === 2), k);
  fs.writeFileSync(go, '');
  await telling(settled(w, id), k);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses, j.exit], ['done', 1, 0, 0], k.out());
});

// #121 (review of #221): the take-back's look at a saved run is one of its 12 failed cpu looks (#217):
// the run picked up starts from it, not from 0. The stand-in fails the restarted worker's first 12
// looks only: said with the take-back's look counted, never without it (11, then an answer).
const CPU_FIRST_12 = ['    if (a.Length == 2 && (a[0] == "cpu" || a[0] == "kill")) {', '    string first = Environment.GetEnvironmentVariable("JOBQ_TEST_CPU_FIRST");\n    if (first != null && a.Length == 2 && a[0] == "cpu") {\n      System.IO.File.AppendAllText(first, "x");\n      if (new System.IO.FileInfo(first).Length <= 12) return Fail("QueryInformationJobObject");\n    }\n    if (a.Length == 2 && (a[0] == "cpu" || a[0] == "kill")) {'];
test('a restarted worker counts its take-back look at a run among the 12 failed cpu looks it says (#121, #217)', { skip: process.platform !== 'win32' && 'Windows', timeout: 120_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  const name = path.basename(winjobExe(path.join(w.dir, 'build'))); // this version's file name
  const { exe } = winjobVariant(t, [CPU_FIRST_12], `test-first-${process.pid}`);
  fs.mkdirSync(home, { recursive: true });
  fs.copyFileSync(exe, path.join(home, name)); // already built, as far as the worker knows
  const a = worker(t, w, { home });
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo first; while [ ! -e "${go}" ]; do sleep 0.1; done; echo last` })).json.id;
  await telling(w.until(async () => /first/.test(await logOf(w, id)), 20_000), a);
  await a.kill();
  const first = path.join(w.dir, 'first');
  const looks = () => (fs.existsSync(first) ? fs.statSync(first).size : 0);
  const b = worker(t, w, { name: 'w2', home, env: { JOBQ_TEST_CPU_FIRST: first } });
  await telling(w.until(async () => looks() >= 14 && new RegExp(`job ${id} attempt 1: picked up again`).test(b.out()), 30_000), b);
  assert.match(b.out(), new RegExp(`job ${id} attempt 1: winjob cpu has failed 12 times in a row`));
  fs.writeFileSync(go, '');
  await telling(settled(w, id, undefined, 25_000), b);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses], ['done', 1, 0], b.out());
});

test('winjob: a job whose port says nothing still ends its holder, by the 1-s recheck, once nothing of it runs (#184)', { skip: process.platform !== 'win32' && 'Windows', timeout: 120_000 }, async (t) => {
  const name = `test-recheck-${process.pid}`;
  const { exe, dir } = winjobVariant(t, [NO_PORT, TICKS(false)], name);
  const f = holderScripts(dir);
  const ticks = path.join(dir, 'ticks');
  const h = holderOf(exe, name, f, ticks);
  const exited = new Promise((r) => h.on('exit', r));
  await untilTrue(() => fs.existsSync(f('child-up')) && fs.existsSync(ticks) && fs.statSync(ticks).size >= 2); // it rechecked twice, the job still up
  assert.equal(h.exitCode, null, 'up while its job runs');
  fs.writeFileSync(f('child-go'), '');
  fs.writeFileSync(f('go'), '');
  assert.equal(await exited, 0);
});

test('winjob: one failed recheck query does not end the holder, so its run lives on (#184)', { skip: process.platform !== 'win32' && 'Windows', timeout: 120_000 }, async (t) => {
  const name = `test-queryfail-${process.pid}`;
  const { exe, dir } = winjobVariant(t, [NO_PORT, TICKS(true)], name);
  const f = holderScripts(dir);
  const ticks = path.join(dir, 'ticks');
  const h = holderOf(exe, name, f, ticks);
  const exited = new Promise((r) => h.on('exit', r));
  await untilTrue(() => h.exitCode !== null || (fs.existsSync(ticks) && fs.statSync(ticks).size >= 2)); // past the failed one
  assert.equal(h.exitCode, null, 'the holder lived through a failed query');
  assert.ok(holderCpu(winjobExe(dir), name)[1] >= 1, 'its run with it'); // asked by the product's winjob: the variant's queries tick and fail
  fs.writeFileSync(f('child-go'), '');
  fs.writeFileSync(f('go'), '');
  assert.equal(await exited, 0);
});

// The owner's login, where the worker's own gh finds it, and git's helper for it (as gh auth
// setup-git leaves it); a stand-in gh that hands out what its config holds and says it is logged in.
// The worker's HOME, APPDATA and git config are the test's: no real login or helper is reachable.
function ghWorld(w) {
  const owner = path.join(w.dir, 'owner-gh');
  fs.mkdirSync(owner);
  fs.writeFileSync(path.join(owner, 'hosts.yml'), 'github.com:\n    oauth_token: owner-secret-token-123\n    user: owner\n');
  const ownerHome = path.join(w.dir, 'owner-home');
  fs.mkdirSync(ownerHome);
  fs.writeFileSync(path.join(ownerHome, '.gitconfig'), '[credential "https://github.com"]\n\thelper = !gh auth git-credential\n');
  const home = path.join(w.dir, 'home-w1');
  fs.mkdirSync(path.join(home, 'tools', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(home, 'tools', 'bin', 'gh'), [
    '#!/bin/sh',
    'f="${GH_CONFIG_DIR:-/nonexistent}/hosts.yml"',
    'tok() { sed -n "s/^    oauth_token: //p" "$f"; }',
    'case "$1 $2" in',
    // With no login in its config: the OS keyring's, where the test made one (#100 item 4).
    '  "auth token") [ -f "$f" ] && tok && exit 0; [ -n "$FAKE_KEYRING" ] && [ -f "$FAKE_KEYRING" ] && echo keyring-secret-token && exit 0; exit 1;;',
    '  "auth git-credential") [ -f "$f" ] && { echo username=x; echo "password=$(tok)"; exit 0; }; exit 1;;',
    '  "auth status") echo \'{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"owner","scopes":"repo, workflow"}]}}\'; exit 0;;',
    'esac',
    'exit 1',
  ].join('\n') + '\n', { mode: 0o755 });
  const env = { GH_CONFIG_DIR: owner, HOME: ownerHome, USERPROFILE: ownerHome, APPDATA: ownerHome, XDG_CONFIG_HOME: ownerHome, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(ownerHome, '.gitconfig') };
  return { home, env };
}
// What a job's gh and git hand out. Only the stand-in gh may run: a real one could find a login in this machine's keyring.
const GH_PROBE = [
  'case "$(command -v gh)" in */tools/bin/gh) ;; *) echo "not-the-stand-in:$(command -v gh)"; exit 3;; esac',
  'gh auth token; echo "token-exit:$?"',
  'git config --get-all credential.https://github.com.helper | sed "s/^/helper:[/; s/$/]/"',
  "printf 'protocol=https\\nhost=github.com\\n\\n' | GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never git credential fill 2>/dev/null | grep -c '^password=.' | sed 's/^/passwords:/'",
].join('\n');

test('a job that did not ask for gh-push gets no GitHub login: not from gh, not from git\'s credential helper (#70 review)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const { home, env } = ghWorld(w);
  const k = worker(t, w, { home, env });
  const id = (await w.submit({ cmd: GH_PROBE })).json.id;
  await settled(w, id);
  const log = await logOf(w, id);
  assert.doesNotMatch(log, /not-the-stand-in/, log + k.out());
  assert.match(log, /token-exit:1/, log + k.out());
  assert.doesNotMatch(log, /owner-secret-token/);
  // The owner's helper, then the reset after it; gh's is not added.
  assert.deepEqual(log.match(/^helper:\[.*\]$/gm), ['helper:[!gh auth git-credential]', 'helper:[]'], log);
  assert.match(log, /^passwords:0$/m, log);
});

// #100 item 4: what a job's gh would find with no config of its own, a login in the OS keyring, the
// machine says (its worker keeps only the exit code; the token gh prints is never kept). A docker
// machine's jobs cannot reach the keyring: it never asks.
test('a plain machine whose job gh finds a login in the OS keyring says so; without one, or on docker, it says nothing (#100)', { timeout: 90_000, skip: process.platform === 'win32' && 'the stand-in gh is a script; on Windows the worker runs gh.exe' }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const { home, env } = ghWorld(w);
  const keyring = path.join(w.dir, 'keyring');
  fs.writeFileSync(keyring, '');
  fs.mkdirSync(path.join(home, 'tools', 'linux'));
  fs.copyFileSync(path.join(home, 'tools', 'bin', 'gh'), path.join(home, 'tools', 'linux', 'gh')); // docker's gh is there
  const gh = async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').github;
  const d = fakeDaemon(w.dir);
  await w.beat('m1', [], { github: { state: 'login' } }); // the world's beats say ok: only the worker's own check says ok from here
  let k = worker(t, w, { name: 'w1', home, env: { ...env, FAKE_KEYRING: keyring, PATH: `${d.bin}${path.delimiter}${isolatedPath()}` }, extra: { runner: 'docker', docker: DOCKER } });
  await w.until(async () => (await gh())?.state === 'ok');
  assert.equal((await gh()).keyring, undefined, k.out()); // docker: its jobs cannot reach it
  await k.kill();
  k = worker(t, w, { name: 'w2', home, env: { ...env, FAKE_KEYRING: keyring } });
  await w.until(async () => (await gh())?.keyring === true);
  assert.deepEqual(await gh(), { state: 'ok', canPush: true, keyring: true });
  assert.doesNotMatch(k.out(), /keyring-secret-token/);
  await k.kill();
  fs.rmSync(keyring);
  k = worker(t, w, { name: 'w3', home, env: { ...env, FAKE_KEYRING: keyring } });
  // Its own check done (its first beats say checking): ok, and no keyring.
  await w.until(async () => { const g = await gh(); return g?.state === 'ok' && g.keyring === undefined; });
});

test('a gh-push job: its gh and git get the login from a config of its own run, the log masks the token, and the config goes with the run\'s folder once it reports (#70 review, #119 B1)', { timeout: 60_000, skip: process.platform === 'win32' && 'the stand-in gh is a script; on Windows the worker runs gh.exe' }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const { home, env } = ghWorld(w);
  const k = worker(t, w, { home, env });
  await w.until(async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').github?.canPush);
  const id = (await w.submit({ needs: ['gh-push'], cmd: GH_PROBE + '\necho "config:$GH_CONFIG_DIR"' })).json.id;
  await settled(w, id);
  const log = await logOf(w, id);
  assert.doesNotMatch(log, /not-the-stand-in/, log + k.out());
  assert.match(log, /token-exit:0/, log + k.out());
  assert.doesNotMatch(log, /owner-secret-token/, log); // masked
  assert.deepEqual(log.match(/^helper:\[.*\]$/gm), ['helper:[!gh auth git-credential]', 'helper:[]', 'helper:[!gh auth git-credential]'], log);
  assert.match(log, /^passwords:1$/m, log);
  assert.match(log, new RegExp(`^config:.*/runs/${id}-1/sh/gh$`, 'm'), log);
  await w.until(async () => !fs.existsSync(path.join(home, 'runs', `${id}-1`)));
});

// #119 B1: a push run that ended, restarted before it reported (its kept files, its log still going
// up). The restarted worker reads io/out again: the token it was given is hidden as before, and
// nothing of it is left on disk once the run reports. The token is printed often, so a log made
// again without it would run past the server's offset by whole tokens.
test('a gh-push run restarted between its end and its report: no token in the server\'s log, none left on disk (#119 B1)', { timeout: 60_000, skip: process.platform === 'win32' && 'the stand-in gh is a script; on Windows the worker runs gh.exe' }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const { home, env } = ghWorld(w);
  let id = null;
  let held = 0; // the first worker's reports, refused: it ends, and its run waits to report
  const url = await proxy(t, w, (req) => (id != null && req.url === `/api/jobs/${id}/done` ? (held++, { status: 503 }) : 0));
  const a = worker(t, w, { home, env, url });
  await w.until(async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').github?.canPush);
  id = (await w.submit({ needs: ['gh-push'], cmd: 'echo start; for i in 1 2 3 4 5 6; do gh auth token; done; echo end' })).json.id;
  await w.until(async () => held > 0);
  await a.kill();
  const b = worker(t, w, { name: 'w2', home, env });
  await settled(w, id);
  const log = await logOf(w, id);
  const j = await w.job(id);
  // Its own exit, read again with the token hidden: not lost and run again.
  assert.deepEqual([j.state, j.attempt, j.losses], ['done', 1, 0], log + b.out());
  assert.equal(log, `start\n${'[secret]\n'.repeat(6)}end\n`, b.out());
  assert.doesNotMatch(log, /owner-secret-token/); // the server's log, read directly (N5)
  const files = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(d, e.name)) : [path.join(d, e.name)]));
  await w.until(async () => !fs.existsSync(path.join(home, 'runs', `${id}-1`)));
  assert.deepEqual(files(home).filter((f) => fs.readFileSync(f, 'latin1').includes('owner-secret-token')), []);
  assert.deepEqual(files(w.data).filter((f) => fs.readFileSync(f, 'latin1').includes('owner-secret-token')), []); // the server's own files
});

// #119 B1: a push run's own gh config gone (broken by hand, say): its output is never read again,
// since nothing could hide the token in it. Its log stays as it was, and the run is lost.
test('a gh-push run whose gh config is gone when the worker restarts: not read again, reported lost (#119 B1)', { timeout: 60_000, skip: process.platform === 'win32' && 'the stand-in gh is a script; on Windows the worker runs gh.exe' }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const { home, env } = ghWorld(w);
  const a = worker(t, w, { home, env });
  await w.until(async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').github?.canPush);
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ needs: ['gh-push'], cmd: `echo start; while [ ! -e "${go}" ]; do sleep 0.1; done; gh auth token; echo end` })).json.id;
  await w.until(async () => /start/.test(await logOf(w, id)));
  await a.kill();
  fs.rmSync(path.join(home, 'runs', `${id}-1`, 'sh', 'gh'), { recursive: true });
  fs.writeFileSync(go, '');
  await w.until(async () => fs.existsSync(path.join(home, 'runs', `${id}-1`, 'io', 'exit')));
  const b = worker(t, w, { name: 'w2', home, env });
  await w.until(async () => (await w.job(id)).losses === 1 || ['failed', 'done'].includes((await w.job(id)).state));
  assert.match(b.out(), new RegExp(`job ${id} attempt 1: left by the last worker, its GitHub config is gone, reported lost`));
  // Its log as the last worker left it (masked), and the note of its end; nothing more of io/out.
  assert.equal(await logOf(w, id, 1), 'start\n\n[jobq: the worker restarted; this run was ended]\n', b.out());
});

// #119 round 2, B1: a secret file changed between a run's claim and a restart. Its log, made again
// from io/out, would hide the new value and show the old one, past the server's offset too. The
// restarted worker sees the secrets are not the ones the run was claimed with (their fingerprint in
// state.json, never a value): its masked log stays as it was, and the run is lost.
test('a secret file changed before the worker restarts: the run is not read again, its old value never reaches the server (#119)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const d = secretsDir(t);
  const old = 'sk_live_OLDOLDOLD_0123456789';
  fs.writeFileSync(path.join(d, 'drift.key'), old + '\n');
  let id = null;
  let held = 0; // the first worker's reports, refused: it ends, and its run waits to report
  const url = await proxy(t, w, (req) => (id != null && req.url === `/api/jobs/${id}/done` ? (held++, { status: 503 }) : 0));
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  const a = worker(t, w, { url, home, extra: { secrets: { site: d } } });
  const key = `${d.replace(/\\/g, '/')}/drift.key`;
  id = (await w.submit({ cmd: `echo start; for i in 1 2 3 4 5 6; do cat '${key}'; done; echo end` })).json.id;
  await w.until(async () => held > 0 && /end/.test(await logOf(w, id, 1)));
  await a.kill();
  fs.writeFileSync(path.join(d, 'drift.key'), 'sk_live_NEWNEWNEW_9876543210\n');
  const b = worker(t, w, { name: 'w2', home, extra: { secrets: { site: d } } });
  await w.until(async () => (await w.job(id)).losses === 1 || (await w.job(id)).state === 'done');
  await settled(w, id);
  const log = await logOf(w, id, 1);
  for (let i = 0; i + 8 <= old.length; i++) assert.equal(log.includes(old.slice(i, i + 8)), false, `${old.slice(i, i + 8)} in ${JSON.stringify(log)}`);
  assert.equal((await w.job(id)).losses, 1, log + b.out());
  assert.match(b.out(), new RegExp(`job ${id} attempt 1: left by the last worker, its secret files changed since it was claimed, reported lost`));
  assert.equal(log, `start\n${'[secret]\n'.repeat(6)}end\n\n[jobq: the worker restarted; this run was ended]\n`, b.out());
});

// #130 item 4: a run whose output was not read again at one restart (its secrets had changed) stays
// so. Its log was kept as that worker had it, notes and all; read again at a later restart, with its
// secret back as at its claim, it would be made anew without them and reported as if never left.
test('a run not read again at one restart is not read again at the next, though its secret is back as at its claim (#130)', { timeout: 90_000 }, async (t) => {
  const w = await world(t);
  const d = secretsDir(t);
  const old = 'sk_live_OLDOLDOLD_0123456789';
  fs.writeFileSync(path.join(d, 'drift.key'), old + '\n');
  let id = null;
  let held = 0; // reports through the proxy, refused: the run waits to report
  const url = await proxy(t, w, (req) => (id != null && req.url === `/api/jobs/${id}/done` ? (held++, { status: 503 }) : 0));
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  const extra = { secrets: { site: d } };
  const a = worker(t, w, { url, home, extra });
  const key = `${d.replace(/\\/g, '/')}/drift.key`;
  id = (await w.submit({ cmd: `echo start; cat '${key}'; echo end` })).json.id;
  await w.until(async () => held > 0 && /end/.test(await logOf(w, id, 1)), 20_000);
  await a.kill();
  fs.writeFileSync(path.join(d, 'drift.key'), 'sk_live_NEWNEWNEW_9876543210\n');
  const b = worker(t, w, { name: 'w2', url, home, extra });
  const n = held;
  await telling(w.until(async () => /its secret files changed since it was claimed, reported lost/.test(b.out()) && held > n, 20_000), b);
  await b.kill();
  fs.writeFileSync(path.join(d, 'drift.key'), old + '\n'); // as at its claim
  const c = worker(t, w, { name: 'w3', home, extra });
  await telling(settled(w, id, undefined, 25_000), c);
  assert.equal((await w.job(id)).losses, 1, c.out());
  assert.match(c.out(), new RegExp(`job ${id} attempt 1: left by the last worker, its output was not read again at an earlier restart, reported lost`));
});

// #119 B2: io/out is the job's output unmasked, until the run reports.
test('a run\'s io folder is its worker user\'s alone (0700) (#119 B2)', { timeout: 60_000, skip: process.platform === 'win32' && 'no POSIX modes' }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const k = worker(t, w);
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo start; while [ ! -e "${go}" ]; do sleep 0.1; done` })).json.id;
  await w.until(async () => /start/.test(await logOf(w, id)));
  assert.equal(fs.statSync(path.join(k.home, 'runs', `${id}-1`, 'io')).mode & 0o777, 0o700);
  fs.writeFileSync(go, '');
  await settled(w, id);
});

// #119 round 2, B2: on Windows a folder's mode means nothing; it takes its parent's ACL, and a PC's
// drive lets BUILTIN\\Users read. The worker makes <home>\\runs its user's and SYSTEM's alone, so every
// run's io/out and gh config under it are too (read back by SID, test/acl.mjs).
// #130 item 1: the worker's token file (examples/worker-windows.json puts it under C:/jobq, which
// Users can read) and state.json (a run's secrets' fingerprint: a reader of it and the token could
// guess a weak secret offline) are the worker user's and SYSTEM's alone too. state.json is written
// anew on every save (a tmp file renamed), so it is its home that is restricted.
test('Windows: the worker\'s token file and state.json are its user\'s and SYSTEM\'s alone, even where others can read (#130)', { timeout: 60_000, skip: process.platform !== 'win32' && 'POSIX modes' }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  fs.mkdirSync(home, { recursive: true });
  execFileSync('icacls', [home, '/grant', '*S-1-5-32-545:(OI)(CI)RX', '*S-1-5-11:(OI)(CI)RX']); // as C:/jobq or a PC's second drive
  const tokenFile = path.join(w.dir, 'm1-token-w1'); // worker() writes it again: its ACL stays
  fs.writeFileSync(tokenFile, '');
  execFileSync('icacls', [tokenFile, '/grant', '*S-1-5-32-545:R']);
  assert.ok(aclSids(tokenFile).includes('S-1-5-32-545'));
  const k = worker(t, w, { home });
  const id = (await w.submit({ cmd: 'echo hi' })).json.id;
  await settled(w, id);
  await w.until(async () => fs.existsSync(path.join(home, 'state.json')) && /worker for m1/.test(k.out()));
  // Nobody but the two: not Users, not Authenticated Users, not the machine's other accounts.
  for (const f of [tokenFile, home, path.join(home, 'state.json')]) assert.deepEqual([...new Set(aclSids(f))].sort(), [ME, 'S-1-5-18'].sort(), `${f}\n${k.out()}`);
});

test('Windows: a run\'s folders are the worker user\'s and SYSTEM\'s alone, even in a home others can read (#119)', { timeout: 60_000, skip: process.platform !== 'win32' && 'POSIX modes: the 0700 test' }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  fs.mkdirSync(home, { recursive: true });
  execFileSync('icacls', [home, '/grant', '*S-1-5-32-545:(OI)(CI)RX', '*S-1-5-11:(OI)(CI)RX']); // as a PC's second drive
  assert.ok(aclSids(home).includes('S-1-5-32-545'));
  const k = worker(t, w, { home });
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo start; while [ ! -e "${go}" ]; do sleep 0.1; done` })).json.id;
  await w.until(async () => /start/.test(await logOf(w, id)));
  for (const d of [path.join(home, 'runs'), path.join(home, 'runs', `${id}-1`, 'io')]) {
    const sids = aclSids(d);
    assert.deepEqual(sids.filter((x) => OTHERS.includes(x)), [], `${d}: ${sids}\n${k.out()}`);
    assert.ok(sids.includes('S-1-5-18'), `${d}: ${sids}`);
  }
  fs.writeFileSync(go, '');
  await settled(w, id);
});

// #130 item 5: a run's folder that was there before the worker made its home its own (as after an
// upgrade, or a restore): a home others can read is walked whole, that folder too.
test('Windows: a run\'s folder that others could read before the worker started is its user\'s and SYSTEM\'s alone after (#130)', { timeout: 60_000, skip: process.platform !== 'win32' && 'POSIX modes' }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  const a = worker(t, w, { home });
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo start; while [ ! -e "${go}" ]; do sleep 0.1; done` })).json.id;
  await w.until(async () => /start/.test(await logOf(w, id)), 20_000);
  await a.kill();
  const io = path.join(home, 'runs', `${id}-1`, 'io');
  // As before #119 and #130: runs inherits the home's, and the home lets BUILTIN\\Users read.
  execFileSync('icacls', [path.join(home, 'runs'), '/inheritance:e']);
  execFileSync('icacls', [home, '/grant', '*S-1-5-32-545:(OI)(CI)RX']);
  assert.ok(aclSids(io).includes('S-1-5-32-545'), String(aclSids(io)));
  const b = worker(t, w, { name: 'w2', home });
  // The walk goes on beside the start (#230): its line, not the worker's, says it is done (#246).
  await telling(w.until(async () => /own-only: /.test(b.out()), 30_000), b);
  const sids = aclSids(io);
  assert.deepEqual(sids.filter((x) => OTHERS.includes(x)), [], `${io}: ${sids}\n${b.out()}`);
  fs.writeFileSync(go, '');
  await telling(settled(w, id, undefined, 25_000), b);
});

// #140 item 1: a home's ACL reaches only what inherits it. A runs folder with its own protected ACL (a
// copy, a restore) would keep its grants, and later starts check only the home. The worker checks
// runs (every run's unmasked output) on its own, on every start.
test('Windows: a runs folder with its own ACL that others can read is the worker user\'s and SYSTEM\'s alone after start (#140)', { timeout: 60_000, skip: process.platform !== 'win32' && 'POSIX modes' }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs, { recursive: true });
  execFileSync('icacls', [runs, '/inheritance:r', '/grant:r', `*${ME}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)RX']);
  assert.ok(aclSids(runs).includes('S-1-5-32-545'));
  const k = worker(t, w, { home });
  await w.until(async () => /worker for m1/.test(k.out()));
  assert.deepEqual([...new Set(aclSids(runs))].sort(), [ME, 'S-1-5-18'].sort(), k.out());
});

// Review of #230, M2: its walk goes on beside its beats, so it says it starts; it claims nothing, and goes.
test('Windows: a worker that cannot make its home its own claims nothing and goes (#119, #130)', { timeout: 60_000, skip: process.platform !== 'win32' && 'POSIX modes' }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit({ cmd: 'echo ran' })).json.id;
  const home = path.join(w.dir, 'home-w1');
  fs.mkdirSync(home, { recursive: true });
  execFileSync('icacls', [home, '/deny', '*S-1-3-4:(WDAC)']); // not even its owner may change its ACL
  const k = worker(t, w, { home });
  const code = await new Promise((r) => (k.p.exitCode !== null ? r(k.p.exitCode) : k.p.on('exit', r)));
  // What it did, not the tool's wording (icacls breaks its lines where it likes): it says it cannot,
  // and it claims nothing.
  assert.notEqual(code, 0, k.out());
  assert.match(k.out(), /home-w1, .*m1-token-w1: cannot make them this user's and SYSTEM's alone/, k.out());
  assert.doesNotMatch(k.out(), /job \d+ attempt/, k.out());
  assert.equal((await w.job(id)).state, 'queued');
});


// #119 round 2, N2: a run folder state.json does not list (a crash between saving a report and
// removing the folder) holds its output unmasked: the next worker removes it at start.
// #130 item 5: and the folder of a run state.json lists stays, its job goes on to its end.
test('a run folder no state lists is removed at start, its io and gh config with it; a listed one stays (#119, #130)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  const a = worker(t, w, { home });
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo first; while [ ! -e "${go}" ]; do sleep 0.1; done; echo last` })).json.id;
  await w.until(async () => /first/.test(await logOf(w, id)), 20_000);
  await a.kill();
  const orphan = path.join(home, 'runs', '999-1');
  fs.mkdirSync(path.join(orphan, 'io'), { recursive: true });
  fs.mkdirSync(path.join(orphan, 'sh', 'gh'), { recursive: true });
  fs.writeFileSync(path.join(orphan, 'io', 'out'), 'sk_live_unmasked_0123456789\n');
  const k = worker(t, w, { name: 'w2', home });
  await w.until(() => /worker for m1/.test(k.out()) && !fs.existsSync(orphan), 20_000);
  // The listed run stays, and on Windows the walk's mark too (#153: the cleanup takes only <id>-<attempt>).
  assert.deepEqual(fs.readdirSync(path.join(home, 'runs')), [...(process.platform === 'win32' ? ['.jobq-own-only'] : []), `${id}-1`], k.out());
  fs.writeFileSync(go, '');
  await telling(settled(w, id, undefined, 25_000), k);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses], ['done', 1, 0], k.out());
  assert.equal(await logOf(w, id), 'first\nlast\n');
});

// #130 item 2: a state.json that is there but cannot be read lists nothing a start can trust. No run
// folder is removed (a live run's io among them), no container either, and the worker says so. The
// file is kept beside, as state.json.unread: the next save writes state.json anew.
test('a state.json that cannot be read: no run folder is removed, and the worker says so (#130)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  const dir = path.join(home, 'runs', '5-1');
  fs.mkdirSync(path.join(dir, 'io'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'io', 'out'), 'still running\n');
  const torn = '{"boot": "x", "runs": [{"id": 5';
  fs.writeFileSync(path.join(home, 'state.json'), torn);
  const k = worker(t, w, { home });
  await w.until(async () => /worker for m1/.test(k.out()), 20_000);
  assert.ok(fs.existsSync(path.join(dir, 'io', 'out')), k.out());
  assert.match(k.out(), /state\.json could not be read \(.+\): nothing in it is picked up, and no run folder or container is removed/);
  assert.equal(fs.readFileSync(path.join(home, 'state.json.unread'), 'utf8'), torn);
});

// #237: that is for one start. Its runs were never picked up, so they never beat again and the server
// reports them lost; their folders are a lost run's leftovers. The start that read nothing keeps them,
// so someone can look; the next start, with a state.json of its own that lists none, removes them.
test('the start after an unreadable state.json removes the run folders the first start kept (#237)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  const dir = path.join(home, 'runs', '5-1');
  fs.mkdirSync(path.join(dir, 'io'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'io', 'out'), 'sk_live_unmasked_0123456789\n');
  fs.writeFileSync(path.join(home, 'state.json'), '{"boot": "x", "runs": [{"id": 5');
  const a = worker(t, w, { home });
  await w.until(async () => /worker for m1/.test(a.out()), 20_000);
  assert.ok(fs.existsSync(dir), a.out()); // the first start keeps it
  await w.until(() => fs.existsSync(path.join(home, 'state.json')) && JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')).runs?.length === 0);
  await a.kill();
  const b = worker(t, w, { name: 'w2', home });
  await w.until(async () => /worker for m1/.test(b.out()) && !fs.existsSync(dir), 20_000); // the next removes it, secrets and all
  assert.ok(fs.existsSync(path.join(home, 'state.json.unread')), b.out()); // what could not be read stays for whoever looks
});

// #130 item 3: the start-up sweep tells a listed run's folder by where it is, not by how its path is
// written. A home given through a link (or, on Windows, in another case) is the same home: the folder
// of the run it picks up stays.
test('a run picked up again keeps its folder however the home is written: through a link, or in another case on Windows (#130)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  const a = worker(t, w, { home });
  const go = path.join(w.dir, 'go').replace(/\\/g, '/');
  const id = (await w.submit({ cmd: `echo first; while [ ! -e "${go}" ]; do sleep 0.1; done; echo last` })).json.id;
  await w.until(async () => /first/.test(await logOf(w, id)), 20_000);
  await a.kill();
  let other = home.toUpperCase();
  if (process.platform !== 'win32') fs.symlinkSync(home, (other = path.join(w.dir, 'home-link')));
  const b = worker(t, w, { name: 'w2', home: other });
  await telling(w.until(async () => new RegExp(`job ${id} attempt 1: picked up again`).test(b.out()) && /worker for m1/.test(b.out()), 20_000), b);
  assert.ok(fs.existsSync(path.join(home, 'runs', `${id}-1`, 'io', 'out')), b.out());
  fs.writeFileSync(go, '');
  await telling(settled(w, id, undefined, 25_000), b);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, j.losses], ['done', 1, 0], b.out());
  assert.equal(await logOf(w, id), 'first\nlast\n');
});

test('a claim reply lost on the way: the worker asks again with the same request and runs that claim', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  // A proxy that drops the first claim's reply after the server has made the claim.
  let dropped = 0;
  const proxy = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const r = await passOn(w, req, Buffer.concat(chunks));
    if (req.url === '/api/claim' && r?.status === 200 && dropped++ === 0) return req.socket.destroy();
    r?.to(res);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { proxy.closeAllConnections(); proxy.close(r); }));
  const id = (await w.submit({ cmd: 'echo ran' })).json.id;
  const k = worker(t, w, { url: `http://127.0.0.1:${proxy.address().port}` });
  await settled(w, id);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt, dropped], ['done', 1, 2], k.out());
  assert.match(await logOf(w, id), /^ran\n$/);
});

// ---- after the review of #4

test('parseCounts reads coloured output (vitest on a terminal-like pipe)', () => {
  const out = '\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[32m1 passed\x1b[39m\x1b[22m\x1b[90m (1)\x1b[39m\n\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[32m2 passed\x1b[39m\x1b[22m\x1b[90m (2)\x1b[39m\n';
  assert.deepEqual(parseCounts(out), { passed: 2 });
});

test('vitals none says nothing, not even the load: the host of a test must not hold its claims', () => {
  assert.deepEqual(makeVitals('none')(), {});
});

test('LogSink of a job with no output: its end reads as empty (it has no file)', (t) => {
  assert.equal(new LogSink(path.join(tmp(t, 'empty'), 'log')).lastText(), '');
});

test('LogSink redacts secrets, also one split across two writes', (t) => {
  const f = path.join(tmp(t, 'redact'), 'log');
  const s = new LogSink(f, { secrets: ['tok-0123456789abcdef'] });
  s.write(Buffer.from('started\n'));
  assert.equal(fs.readFileSync(f, 'utf8'), 'started\n'); // nothing like a secret is held back
  s.write(Buffer.from('a tok-0123'));
  s.write(Buffer.from('456789abcdef b\nand tok-0123456789abcdef again\n'));
  s.end();
  assert.equal(fs.readFileSync(f, 'utf8'), 'started\na [secret] b\nand [secret] again\n');
  assert.equal(s.size, fs.statSync(f).size);
});

// #196: a secret too large for a regular expression (40 000 'A's): masked all the same, with the others.
test('LogSink masks a secret of 40 000 \'A\'s across two writes, and the others with it (#196)', (t) => {
  const f = path.join(tmp(t, 'huge'), 'log');
  const secret = 'A'.repeat(40000);
  const s = new LogSink(f, { secrets: ['tok-0123456789abcdef', secret] });
  s.write(Buffer.from(`x ${secret.slice(0, 20000)}`));
  s.write(Buffer.from(`${secret.slice(20000)} y tok-0123456789abcdef z\n`));
  s.end();
  assert.equal(fs.readFileSync(f, 'utf8'), 'x [secret] y [secret] z\n');
});

// #196: the held tail (6789abc, the start of a secret) is inside AAAAtok-0123456789, which starts
// inside the huge one: that one is found whole first, so none of its A's is written or held in part.
test('LogSink: a secret that starts inside a found one does not cut it, nor does the hold (#196)', (t) => {
  const f = path.join(tmp(t, 'parts'), 'log');
  const huge = 'A'.repeat(40000);
  const s = new LogSink(f, { secrets: [huge, 'AAAAtok-0123456789', '6789abcdefgh'] });
  s.write(Buffer.from(`x ${huge}tok-0123456789abc`));
  s.write(Buffer.from('defgh y\n'));
  s.end();
  const out = fs.readFileSync(f, 'utf8');
  assert.equal(out.match(/A{12,}/), null, `${out.length} characters, a run of A's left`);
  assert.equal(out, 'x [secret]tok-012345[secret] y\n');
});

// #201 review: what the log holds back is found in one pass, not looked at again place by place, so a
// write costs the same however long the secrets. Each took seconds before (d880896: 2.6 s and 7.6 s).
// A generous bound: a slow machine stays well under it, a pass per place does not.
test('LogSink: a 30 KB write that may still grow into a 40 000-character secret is held in one pass (#201 review)', (t) => {
  const f = path.join(tmp(t, 'hold-fast'), 'log');
  const s = new LogSink(f, { secrets: ['A'.repeat(40000)] });
  const t0 = performance.now();
  s.write(Buffer.from('A'.repeat(30000) + '==\n')); // base64 -w0 of 22 500 zero bytes: not the secret
  const ms = performance.now() - t0;
  s.end();
  assert.equal(fs.readFileSync(f, 'utf8'), 'A'.repeat(30000) + '==\n');
  assert.ok(ms < 200, `${ms.toFixed(0)} ms`);
});

test('LogSink: 32 KB of secrets back to back, with a long secret given, are masked in one pass and none shows (#201 review)', (t) => {
  const f = path.join(tmp(t, 'mask-fast'), 'log');
  const s = new LogSink(f, { secrets: ['A'.repeat(40000), '11112222', '22221111', 'zzzzzzzz'] });
  const t0 = performance.now();
  s.write(Buffer.from('11112222'.repeat(4000) + '\n'));
  s.write(Buffer.from('11112222'.repeat(4000) + '1111222'));
  s.write(Buffer.from('2\n'));
  const ms = performance.now() - t0;
  s.end();
  assert.equal(fs.readFileSync(f, 'utf8'), '[secret]'.repeat(4000) + '\n' + '[secret]'.repeat(4001) + '\n');
  assert.ok(ms < 200, `${ms.toFixed(0)} ms`);
});

// #201 review: the log is the same however its bytes are cut into writes, and no secret shows whole.
// Secrets of few letters, so they overlap and nest, with two-byte UTF-8 ones: a cut may split a letter.
test('LogSink: any cut of the output into writes gives the log of one write, and no secret shows (#201 review)', (t) => {
  const d = tmp(t, 'cuts');
  let seed = 1;
  const r = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32);
  const abc = 'abЖ✓';
  const word = (n) => Array.from({ length: n }, () => abc[Math.floor(r() * abc.length)]).join('');
  const logOf = (name, secrets, parts) => {
    const f = path.join(d, name);
    const s = new LogSink(f, { secrets });
    for (const b of parts) s.write(b);
    s.end();
    return fs.existsSync(f) ? fs.readFileSync(f) : Buffer.alloc(0);
  };
  for (let k = 0; k < 300; k++) {
    const secrets = Array.from({ length: 1 + Math.floor(r() * 4) }, () => word(8 + Math.floor(r() * 6)));
    const text = Buffer.from(word(Math.floor(r() * 120)));
    const cuts = [...new Set(Array.from({ length: Math.floor(r() * 6) }, () => Math.floor(r() * text.length)))].sort((a, b) => a - b);
    const parts = [0, ...cuts].map((c, i, a) => text.subarray(c, a[i + 1] ?? text.length));
    const whole = logOf(`w${k}`, secrets, [text]);
    const cut = logOf(`c${k}`, secrets, parts);
    const why = JSON.stringify({ k, secrets, text: text.toString(), cuts });
    assert.deepEqual(cut, whole, why);
    for (const x of secrets) assert.ok(!whole.includes(Buffer.from(x)), why);
  }
});

test('LogSink replaces the longest secret first: one inside or at the start of another leaves none of the outer one', (t) => {
  const f = path.join(tmp(t, 'nested'), 'log');
  const s = new LogSink(f, { secrets: ['MIDDLE12', 'aaaaMIDD', 'aaaaMIDDLE12bbbb'] });
  s.write(Buffer.from('x aaaaMIDDLE12bbbb y MIDDLE12 z aaaaMIDD.\n'));
  s.end();
  assert.equal(fs.readFileSync(f, 'utf8'), 'x [secret] y [secret] z [secret].\n');
});

test('LogSink: a secret across two writes is hidden whole, also when a shorter one inside it ends before the cut (#11)', (t) => {
  const f = path.join(tmp(t, 'across'), 'log');
  const s = new LogSink(f, { secrets: ['abcdefghij\nxyz12', 'abcdefghij'] }); // a key file whole, and its line of 8+
  s.write(Buffer.from('log abcdefghij\nx'));
  s.write(Buffer.from('yz12 done\n'));
  s.end();
  assert.equal(fs.readFileSync(f, 'utf8'), 'log [secret] done\n');
});

test('LogSink: a whole secret across the place the log holds back from is held too, not written in part', (t) => {
  const f = path.join(tmp(t, 'span'), 'log');
  const s = new LogSink(f, { secrets: ['zzzzMIDDLE12', 'MIDDLE12345678'] });
  s.write(Buffer.from('a zzzzMIDDLE1234')); // MIDDLE1234 may grow into the second; the first is whole around it
  s.write(Buffer.from('5678 b\n'));
  s.end();
  assert.equal(fs.readFileSync(f, 'utf8'), 'a [secret]345678 b\n'); // the part overlap leaves 345678 (docs/worker.md)
});

test('LogSink: a log that ends in the start of a secret shows none of its 8 or more characters (#11)', (t) => {
  for (const [end, want] of [['end tok-0123456789', 'end [secret]'], ['end tok-01', 'end tok-01'], ['end abcdefghij\nxy', 'end [secret]']]) {
    const f = path.join(tmp(t, 'ends'), 'log');
    const s = new LogSink(f, { secrets: ['tok-0123456789abcdef', 'abcdefghij\nxyz12', 'abcdefghij'] });
    s.write(Buffer.from(end));
    s.end();
    assert.equal(fs.readFileSync(f, 'utf8'), want, JSON.stringify(end));
  }
});

test('LogSink with a 1 KB key file\'s secrets (38) takes 5000 writes in well under the beat', (t) => {
  // The worker's event loop also sends the beats and the cancels: a write must cost microseconds.
  const lines = Array.from({ length: 37 }, (_, i) => `${String(i).padStart(2, '0')}MIGTAgEAMBMGByqGSM49AgEGCC`);
  const s = new LogSink(path.join(tmp(t, 'fast'), 'log'), { secrets: [lines.join('\n'), ...lines] });
  const out = [];
  s.put = (b) => out.push(b); // the redaction only: the file's own appends cost the same with no secrets
  const line = Buffer.from('  ✓ 12 tests/e2e/back.spec.ts:239:1 › a buyer who arrives by a link keeps the old cart (3.9s) -M\n');
  // The sink's own time: the best of 5 rounds. A loaded machine slows some rounds, not the sink;
  // process CPU would count this process's other threads too (the GC, libuv: 109 ms for 60 of wall, #17).
  let ms = Infinity;
  for (let k = 0; k < 5; k++) {
    const t0 = performance.now();
    for (let i = 0; i < 5000; i++) s.write(line);
    ms = Math.min(ms, performance.now() - t0);
  }
  s.end();
  assert.ok(ms < 100, `${ms.toFixed(0)} ms`);
  assert.equal(Buffer.concat(out).toString(), line.toString().repeat(25000));
});

test('runScript keeps only files this run wrote, not older ones the globs also match', (t) => {
  const d = tmp(t, 'fresh');
  const p = (f) => path.join(d, f).replace(/\\/g, '/');
  fs.mkdirSync(path.join(d, 'keep'));
  fs.mkdirSync(path.join(d, 'out', 'old-dir'), { recursive: true });
  for (const f of ['out/stale.txt', 'out/old-dir/stale2.txt']) {
    fs.writeFileSync(path.join(d, f), 'old\n');
    fs.utimesSync(path.join(d, f), new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
  }
  fs.writeFileSync(path.join(d, 'cmd.sh'), 'echo new > out/fresh.txt; echo new > out/old-dir/fresh2.txt\n');
  fs.writeFileSync(path.join(d, 'keep.txt'), 'out/*.txt\nout/old-dir\n');
  fs.writeFileSync(path.join(d, 'run.sh'), runScript({ cmdFile: p('cmd.sh'), keepFile: p('keep.txt'), keepDir: p('keep') }));
  const r = spawnSync(BASH, [p('run.sh')], { cwd: d, env: childEnv(d) });
  assert.equal(r.status, 0, String(r.stderr));
  assert.ok(fs.existsSync(path.join(d, 'keep', 'out', 'fresh.txt')));
  assert.ok(fs.existsSync(path.join(d, 'keep', 'out', 'old-dir', 'fresh2.txt')));
  assert.ok(!fs.existsSync(path.join(d, 'keep', 'out', 'stale.txt')));
  assert.ok(!fs.existsSync(path.join(d, 'keep', 'out', 'old-dir', 'stale2.txt')));
});

test('runScript keeps a file the run wrote in the same clock tick as its stamp (#38: Linux file times are coarse)', (t) => {
  const d = tmp(t, 'tick');
  const p = (f) => path.join(d, f).replace(/\\/g, '/');
  fs.mkdirSync(path.join(d, 'keep'));
  fs.mkdirSync(path.join(d, 'tmp'));
  // The stamp is the only file in this TMPDIR: the command gives its file exactly the stamp's time.
  fs.writeFileSync(path.join(d, 'cmd.sh'), 'echo new > same.txt; touch -r "$(ls -d "$TMPDIR"/*)" same.txt\n');
  fs.writeFileSync(path.join(d, 'keep.txt'), 'same.txt\n');
  fs.writeFileSync(path.join(d, 'run.sh'), runScript({ cmdFile: p('cmd.sh'), keepFile: p('keep.txt'), keepDir: p('keep') }));
  const r = spawnSync(BASH, [p('run.sh')], { cwd: d, env: { ...childEnv(d), TMPDIR: p('tmp') } });
  assert.equal(r.status, 0, String(r.stderr));
  assert.ok(fs.existsSync(path.join(d, 'keep', 'same.txt')), 'a file as new as the stamp is kept');
});

test('the image build is capped as a run is (the classic builder honours these; BuildKit would not)', () => {
  const b = imageBuildArgs({ tag: 't-tmp', ctx: 'ctx' });
  for (const f of ['--cpuset-cpus=0-3', '--cpu-quota=400000', '--memory=8g', '--memory-swap=8g']) assert.ok(b.includes(f), f);
  assert.deepEqual(b.slice(-3), ['-t', 't-tmp', 'ctx']);
});

test('makeVitals: the size of the machine\'s browser folder, once it is known where (#444)', { skip: process.platform === 'win32' && 'du is not on Windows\' own path' }, async (t) => {
  const d = tmp(t, 'browsers');
  fs.writeFileSync(path.join(d, 'a'), Buffer.alloc(30 << 20, 1));
  const read = makeVitals('linux', { disk: d, browsers: () => d });
  await untilTrue(() => read().browsersGB != null);
  assert.ok(Math.abs(read().browsersGB - 0.03) < 0.011, String(read().browsersGB));
  assert.equal('browsersGB' in makeVitals('linux', { disk: d, browsers: () => undefined })(), false);
});

test('makeVitals: named by what it reads, never by machine; a temps file comes from the config; an unknown kind is refused (#52)', async (t) => {
  const d = tmp(t, 'temps');
  const kv = path.join(d, 'temps.txt');
  fs.writeFileSync(kv, 'cpu=81 fan1=3000\n');
  for (const k of ['wsl', 'windows', 'linux', 'mac', 'none']) assert.equal(typeof makeVitals(k, { disk: d, temps: kv }), 'function', k);
  for (const k of ['laptop', 'pc', 'box', 'nosuch']) assert.throws(() => makeVitals(k, { disk: d }), new RegExp(`vitals: no kind ${k} \\(wsl, windows, linux, mac or none\\)`));
  // The temperature comes from the config's file, in each kind's format.
  const js = path.join(d, 'temps.json');
  fs.writeFileSync(js, JSON.stringify({ cpu_temp: 77 }));
  const read = async (v) => {
    for (let i = 0; i < 500 && v().cpuTemp == null; i++) await new Promise((r) => setTimeout(r, 10)); // until its first poll is in
    return v().cpuTemp;
  };
  assert.equal(await read(makeVitals('wsl', { disk: d, temps: kv })), 81);
  assert.equal(await read(makeVitals('windows', { disk: d, temps: js })), 77);
});

test('serial: a failed step does not reject the ones after it', async () => {
  const one = serial();
  await assert.rejects(one(async () => { throw new Error('build failed'); }));
  assert.equal(await one(async () => 'built'), 'built');
});

test('installsOf: nothing when the lockfile is unchanged and node_modules is there', (t) => {
  const slot = path.join(tmp(t, 'slot'), 'app-s1');
  fs.mkdirSync(path.join(slot, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(slot, 'app', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(slot, 'package-lock.json'), '{"v":1}');
  fs.writeFileSync(path.join(slot, 'app', 'pnpm-lock.yaml'), 'v: 1');
  const first = installsOf(slot);
  assert.deepEqual(first.map((i) => [path.basename(i.dir), i.tool]), [['app-s1', 'npm'], ['app', 'pnpm']]);
  for (const i of first) fs.writeFileSync(i.hashFile, i.hash); // as run.sh does after a good install
  assert.deepEqual(installsOf(slot), []);
  fs.writeFileSync(path.join(slot, 'package-lock.json'), '{"v":2}');
  assert.deepEqual(installsOf(slot).map((i) => i.tool), ['npm']);
  fs.rmSync(path.join(slot, 'app', 'node_modules'), { recursive: true });
  assert.deepEqual(installsOf(slot).map((i) => i.tool), ['npm', 'pnpm']);
});

test('dockerCleanup: a restarted worker removes the containers its home made, but not the ones of runs it picks up (#91, #168)', async () => {
  const calls = [];
  // Its own, one it picks up, another worker's with the same machine name, one with no home label
  // (from before #168: any worker's on this daemon, so no one's to remove, #184).
  const fake = async (cmd, args) => (calls.push([cmd, ...args]), { code: 0, out: args[0] === 'ps' ? 'abc111 C:/jobq/pc\r\ndef222 C:/jobq/pc\nfee333 D:/other home/pc\nold444 \n' : '' });
  await dockerCleanup(fake, 'pc', 'C:/jobq/pc', ['def222fullid']);
  assert.deepEqual(calls, [['docker', 'ps', '-a', '--no-trunc', '--filter', 'label=jobq.machine=pc', '--format', '{{.ID}} {{.Label "jobq.home"}}'], ['docker', 'rm', '-f', 'abc111']]);
  calls.length = 0;
  await dockerCleanup(async (cmd, args) => (calls.push([cmd, ...args]), { code: 0, out: args[0] === 'ps' ? 'def222fullid C:/jobq/pc\n' : '' }), 'pc', 'C:/jobq/pc', ['def222fullid']);
  assert.deepEqual(calls.map((c) => c[1]), ['ps'], 'nothing removed');
});

// #296: a docker run's work volume goes with its slot. Only a folder removed from outside takes a slot
// away, so the worker looks at its start: each jobq-work-* volume of its machine (or with no machine
// label: from before #296) that is none of its slots' goes; another machine's never.
test('pruneWorkVolumes: a work volume whose slot is gone goes; its slots\', another machine\'s and other volumes stay; a failed rm is said (#296)', async (t) => {
  const { pruneWorkVolumes } = await import('../worker.mjs');
  assert.equal(typeof pruneWorkVolumes, 'function');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-vols-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const co = path.join(d, 'checkouts');
  for (const f of ['o/app-s1', 'o/app-s1.locks', 'p/lib-s3']) fs.mkdirSync(path.join(co, f), { recursive: true });
  const vol = (rel) => workVolume(path.join(co, rel));
  const listed = [[vol('o/app-s1'), 'pc'], [vol('o/app-s2'), 'pc'], [vol('p/lib-s3'), ''], [vol('p/lib-s4'), ''], [workVolume(path.join(d, 'mac-home', 'o', 'app-s2')), 'mac'], ['jobq-workers-cache', 'pc'], ['my-jobq-work-1', 'pc'], ['jobq-work-scratch', ''], ['jobq-work-x-0123456789abcdef', ''], ['jobq-work-x-0123456789ab-old', 'pc']]; // only jobq's own names, jobq-work-<slot>-<12 hex>, ever go
  const out = listed.map((l) => l.join('\t')).join('\r\n') + '\n';
  const calls = [];
  const said = [];
  const fake = (rm) => async (cmd, args) => (calls.push([cmd, ...args]), args[1] === 'ls' ? { code: 0, out } : rm);
  await pruneWorkVolumes(fake({ code: 0, out: '' }), 'pc', co, (x) => said.push(x));
  assert.deepEqual(calls, [
    ['docker', 'volume', 'ls', '--filter', 'name=jobq-work-', '--format', '{{.Name}}\t{{.Label "jobq.machine"}}'],
    ['docker', 'volume', 'rm', vol('o/app-s2'), vol('p/lib-s4')],
  ]);
  calls.length = 0;
  said.length = 0;
  await pruneWorkVolumes(fake({ code: 1, out: `Error response from daemon: remove ${vol('o/app-s2')}: volume is in use\n` }), 'pc', co, (x) => said.push(x));
  assert.equal(calls.length, 2);
  assert.deepEqual(said, [`work volumes: Error response from daemon: remove ${vol('o/app-s2')}: volume is in use`]); // said, never thrown
  // No checkouts yet: every jobq-work-* volume of this machine is none of its slots'.
  calls.length = 0;
  await pruneWorkVolumes(fake({ code: 0, out: '' }), 'pc', path.join(d, 'none'), () => {});
  assert.deepEqual(calls[1], ['docker', 'volume', 'rm', vol('o/app-s1'), vol('o/app-s2'), vol('p/lib-s3'), vol('p/lib-s4')]);
});

// #301: only a folder that is not there is no slots. One it cannot read (EACCES, a home mid-move under
// #99) would make every live slot's volume look slotless: the prune is skipped, and says why.
test('pruneWorkVolumes: a slots folder it cannot read removes nothing and says why; a missing one or a stray file is no slots (#301)', async (t) => {
  const { pruneWorkVolumes } = await import('../worker.mjs');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-vols-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const co = path.join(d, 'checkouts');
  for (const f of ['o/app-s1', 'p/lib-s3']) fs.mkdirSync(path.join(co, f), { recursive: true });
  const vol = (rel) => workVolume(path.join(co, rel));
  const out = [vol('o/app-s1'), vol('p/lib-s3'), vol('o/app-s2')].map((v) => `${v}\tpc`).join('\n') + '\n';
  let calls;
  const fake = async (cmd, args) => (calls.push(args.slice(0, 2).join(' ')), args[1] === 'ls' ? { code: 0, out } : { code: 0, out: '' });
  const denied = (p) => Object.assign(new Error(`EACCES: permission denied, scandir '${p}'`), { code: 'EACCES' });
  for (const bad of [co, path.join(co, 'p')]) {
    calls = [];
    const said = [];
    await pruneWorkVolumes(fake, 'pc', co, (x) => said.push(x), { readdir: (p) => { if (p === bad) throw denied(p); return fs.readdirSync(p); } });
    assert.deepEqual(calls, ['volume ls'], `nothing removed when ${bad} cannot be read`);
    assert.deepEqual(said, [`work volumes: not pruned: EACCES: permission denied, scandir '${bad}'`]);
  }
  // A stray file where an owner's folder would be holds no slots; the rest goes on as before.
  fs.writeFileSync(path.join(co, 'stray'), '');
  calls = [];
  const rm = [];
  await pruneWorkVolumes(async (cmd, args) => (calls.push(args.slice(0, 2).join(' ')), args[1] === 'rm' && rm.push(...args.slice(2)), args[1] === 'ls' ? { code: 0, out } : { code: 0, out: '' }), 'pc', co, () => {});
  assert.deepEqual(rm, [vol('o/app-s2')]);
});

test('dockerCleanup: a home is its home however it is written: through a link, in another case on Windows, with a trailing space (#184)', async (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-home-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const real = path.join(d, 'real');
  const link = path.join(d, 'link');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link, 'junction'); // a junction: no rights needed on Windows; a symlink elsewhere
  const removed = async (home, labels) => {
    const calls = [];
    const out = labels.map((l, i) => `c${i} ${l}`).join('\n') + '\n';
    await dockerCleanup(async (cmd, args) => (calls.push(args), { code: 0, out: args[0] === 'ps' ? out : '' }), 'pc', home, []);
    return calls.filter((a) => a[0] === 'rm').flatMap((a) => a.slice(2));
  };
  const cased = process.platform === 'win32' ? [real.toUpperCase(), real.toLowerCase()] : [];
  assert.deepEqual(await removed(link, [real, link, ...cased, path.join(d, 'other')]), ['c0', 'c1', ...cased.map((_, i) => `c${i + 2}`)]);
  const spaced = path.join(d, 'pc ');
  assert.deepEqual(await removed(spaced, [spaced, path.join(d, 'pc')]), ['c0']);
});

// The worker's own call of it: a stand-in docker that keeps a log of what it is asked.
test('a restarted docker worker removes its machine\'s other containers, never the one of a run it picks up (#91)', { skip: process.platform === 'win32' && 'a stand-in docker is a bash script', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  // The run it picks up is one the server knows (claimed on m1), as after a real restart: an unknown one
  // is stopped at the first beat ('unknown'), and that stop's own rm -f keep111 raced the read below
  // (job 2303, 18 Dec: red under a full suite's load, green alone).
  await w.on('m1');
  const id = (await w.submit({ cores: 1 })).json.id;
  assert.equal((await w.claim('m1')).json.id, id);
  const home = path.join(w.dir, 'home-d');
  const dir = path.join(home, 'runs', `${id}-1`);
  fs.mkdirSync(path.join(dir, 'io'), { recursive: true });
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ boot: await bootId(), request: null, runs: [
    { id, attempt: 1, dir, container: `jobq-m1-${id}-1`, containerId: 'keep111', procs: [], launched: true, maskSig: maskSig(TOK.m1, []) }, // no secrets configured
  ] }));
  const bin = path.join(w.dir, 'bin');
  fs.mkdirSync(bin);
  const calls = path.join(w.dir, 'docker-calls');
  // #296: its slot s1 is there, s2 went; another machine's volume on the same daemon stays.
  const slots = path.join(home, 'checkouts', 't');
  fs.mkdirSync(path.join(slots, 'repo-s1'), { recursive: true });
  const [keepVol, goneVol, otherVol] = [workVolume(path.join(slots, 'repo-s1')), workVolume(path.join(slots, 'repo-s2')), workVolume(path.join(w.dir, 'elsewhere', 'repo-s2'))];
  fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env bash
echo "$*" >> "${calls}"
case "$1" in
  ps) sleep 1; printf 'keep111 %s\\ngone222 %s\\n' "${home}" "${home}" ;; # both its home's (#168); a slow daemon, as under load (#270)
  inspect) printf 'keep111\\t${id}-1\\ttrue\\t0\\n' ;;
  volume) [ "$2" = ls ] && printf '%s\\tm1\\n%s\\tm1\\n%s\\tm2\\n' "${keepVol}" "${goneVol}" "${otherVol}" ;; # #296
esac
`, { mode: 0o755 });
  const k = worker(t, w, { home, env: { PATH: `${bin}${path.delimiter}${isolatedPath()}` }, extra: { runner: 'docker', docker: DOCKER } });
  // Its start-up is over (said after the take-back and its cleanup), as #121 N1 below waits for too.
  await w.until(async () => /worker for m1/.test(k.out()), 20_000);
  assert.match(k.out(), new RegExp(`job ${id} attempt 1: picked up again`));
  // Read after several beats, not at the first: whatever its beats bring has come by then.
  await new Promise((r) => setTimeout(r, 1000));
  assert.doesNotMatch(k.out(), /: stop \(/);
  const rm = fs.readFileSync(calls, 'utf8').split('\n').filter((l) => l.startsWith('rm '));
  assert.deepEqual(rm, ['rm -f gone222'], k.out());
  await w.until(async () => fs.readFileSync(calls, 'utf8').includes('volume rm'), 20_000);
  assert.deepEqual(fs.readFileSync(calls, 'utf8').split('\n').filter((l) => l.startsWith('volume rm')), [`volume rm ${goneVol}`], k.out()); // #296
});

// #168: two jobq servers (or a server and a test world) with the same machine name on one docker
// daemon. A stand-in daemon that keeps its containers in a folder both worlds' workers share: names,
// labels, and an io mount the job's exit goes to (FAKE_HOLD: it runs until removed).
function fakeDaemon(dir) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env bash
D="${path.join(dir, 'containers')}"; mkdir -p "$D"
each() { for f in "$D"/*; do [ -e "$f" ] && "$@" "$f"; done; }
case "$1" in
  image) case "$4" in *User*) echo "$FAKE_USER" ;; *) [ "$3" = -f ] && echo /work ;; esac; exit 0 ;;
  stats) echo 0.00%; exit 0 ;;
  run) shift; name= labels= io= user= mounts=
    while [ $# -gt 0 ]; do case "$1" in
      --rm) exit 1 ;;
      --name) name=$2; shift ;;
      --user) user=$2; shift ;;
      --label) labels="$labels $2"; shift ;;
      --mount) mounts="$mounts$2 "; case "$2" in *,dst=/jobq-io) io=\${2#type=bind,src=}; io=\${io%,dst=/jobq-io} ;;
        *,dst=/jobq,readonly) sh=\${2#type=bind,src=}; cp "\${sh%,dst=/jobq,readonly}/lead.sh" "$D/../lead-$name"; cp "\${sh%,dst=/jobq,readonly}/run.sh" "$D/../run-$name" ;; esac; shift ;;
    esac; shift; done
    if grep -lqx "name=$name" "$D"/* 2>/dev/null; then echo "Conflict. The container name \\"/$name\\" is already in use" >&2; exit 125; fi
    id=$(printf '%s' "$name $RANDOM $RANDOM" | sha256sum | cut -c1-64)
    { echo "name=$name"; for l in $labels; do echo "label $l"; done; echo "io=$io"; } > "$D/$id"
    [ -e "$D/../lead-$name" ] && printf %s "$user" > "$D/../user-$name" && printf %s "$mounts" > "$D/../mounts-$name"
    [ -n "$FAKE_RUN_FAIL" ] && { echo 'docker: Error response from daemon: failed to start' >&2; exit 125; } # made, then failed (#121 N2)
    [ -n "$FAKE_HOLD" ] || { echo ran > "$io/out"; echo 0 > "$io/exit"; }
    echo "$id"
    [ -z "$FAKE_RUN_WARN" ] || echo 'WARNING: the image platform does not match the host' ;; # a line after the id (#121 N3)
  inspect) f=$(grep -lx "name=$4" "$D"/* 2>/dev/null | head -1); [ -n "$f" ] || exit 1
    io=$(sed -n 's/^io=//p' "$f"); run=$(sed -n 's/^label jobq.run=//p' "$f")
    if [ -e "$io/exit" ]; then printf '%s\\t%s\\tfalse\\t%s\\n' "$(basename "$f")" "$run" "$(cat "$io/exit")"; else printf '%s\\t%s\\ttrue\\t0\\n' "$(basename "$f")" "$run"; fi ;;
  ps) shift; filters= fmt=
    while [ $# -gt 0 ]; do case "$1" in --filter) filters="$filters \${2#label=}"; shift ;; --format) fmt=1; shift ;; esac; shift; done
    for f in "$D"/*; do [ -e "$f" ] || continue; ok=1; for x in $filters; do grep -qx "label $x" "$f" || ok=; done
      [ -n "$ok" ] && if [ -n "$fmt" ]; then echo "$(basename "$f") $(sed -n 's/^label jobq.home=//p' "$f")"; else basename "$f"; fi; done ;;
  rm) shift; [ "$1" = -f ] && shift
    for x in "$@"; do for f in "$D"/*; do [ -e "$f" ] || continue; case "$(basename "$f")" in "$x"*) rm -f "$f" ;; esac; [ -e "$f" ] && grep -qx "name=$x" "$f" && rm -f "$f"; done; done ;;
esac
exit 0
`, { mode: 0o755 });
  return { bin, containers: () => (fs.existsSync(path.join(dir, 'containers')) ? fs.readdirSync(path.join(dir, 'containers')) : []),
    // Each run's lead.sh, and the --user its container got ('' for none), by its container's name.
    runs: () => Object.fromEntries(fs.readdirSync(dir).filter((f) => f.startsWith('lead-')).map((f) => [f.slice(5), fs.readFileSync(path.join(dir, f), 'utf8')])),
    users: () => Object.fromEntries(fs.readdirSync(dir).filter((f) => f.startsWith('user-')).map((f) => [f.slice(5), fs.readFileSync(path.join(dir, f), 'utf8')])),
    // Each run's --mount values, by its container's name.
    mounts: () => Object.fromEntries(fs.readdirSync(dir).filter((f) => f.startsWith('mounts-')).map((f) => [f.slice(7), fs.readFileSync(path.join(dir, f), 'utf8').trim().split(' ')])) };
}

test('two servers\' workers with the same machine name on one docker daemon neither block nor remove each other\'s containers (#168)', { skip: process.platform === 'win32' && 'a stand-in docker is a bash script', timeout: 90_000 }, async (t) => {
  const a = await world(t);
  const b = await world(t);
  const d = fakeDaemon(a.dir);
  const extra = { runner: 'docker', docker: { image: 'app-runner', imageFiles: ['a.txt'] } };
  const env = { PATH: `${d.bin}${path.delimiter}${isolatedPath()}` };
  for (const w of [a, b]) await w.on('m1');
  const kb = worker(t, b, { extra, env });
  await b.until(async () => /worker for m1/.test(kb.out()));
  // A's job 1, attempt 1 runs on; B's job 1, attempt 1 comes while it does.
  const ka = worker(t, a, { extra, env: { ...env, FAKE_HOLD: '1' } });
  const ida = (await a.submit({ cmd: 'true' })).json.id;
  await a.until(async () => d.containers().length === 1);
  const [theirs] = d.containers();
  // Named and labelled by its run's mark (#163): m1-<id>-<attempt>-<12 hex>.
  const made = fs.readFileSync(path.join(a.dir, 'containers', theirs), 'utf8');
  const mark = made.match(/^label jobq\.run=(m1-1-1-[0-9a-f]{12})$/m)?.[1];
  assert.ok(mark, made);
  assert.match(made, new RegExp(`^name=jobq-${mark}$`, 'm'));
  const idb = (await b.submit({ cmd: 'true' })).json.id;
  assert.equal(ida, idb);
  await settled(b, idb);
  assert.deepEqual([(await b.job(idb)).state, (await b.job(idb)).exit], ['done', 0], kb.out() + (await logOf(b, idb)));
  // B's worker starts again: its sweep is of its own containers only.
  await kb.kill();
  const kb2 = worker(t, b, { name: 'w2', home: kb.home, extra, env });
  await b.until(async () => /worker for m1/.test(kb2.out()));
  assert.deepEqual(d.containers(), [theirs], kb2.out());
  assert.equal((await a.job(ida)).state, 'running', ka.out());
});

test('a docker run labelled by its mark is picked up again by its restarted worker and ends as itself (#184)', { skip: process.platform === 'win32' && 'a stand-in docker is a bash script', timeout: 90_000 }, async (t) => {
  const w = await world(t);
  const d = fakeDaemon(w.dir);
  const extra = { runner: 'docker', docker: { image: 'app-runner', imageFiles: ['a.txt'] } };
  const env = { PATH: `${d.bin}${path.delimiter}${isolatedPath()}`, FAKE_HOLD: '1' };
  await w.on('m1');
  const a = worker(t, w, { extra, env });
  const id = (await w.submit({ cmd: 'true' })).json.id;
  await w.until(async () => d.containers().length === 1 && (await w.job(id)).state === 'running');
  const [c] = d.containers();
  const made = fs.readFileSync(path.join(w.dir, 'containers', c), 'utf8');
  assert.match(made, /^label jobq\.run=m1-1-1-[0-9a-f]{12}$/m); // the new label form
  await a.kill();
  const b = worker(t, w, { name: 'w2', home: a.home, extra, env });
  await w.until(async () => /picked up again/.test(b.out()));
  assert.deepEqual(d.containers(), [c], b.out());
  const io = made.match(/^io=(.*)$/m)[1];
  fs.writeFileSync(path.join(io, 'out'), 'ran\n');
  fs.writeFileSync(path.join(io, 'exit'), '0\n');
  await settled(w, id);
  assert.deepEqual([(await w.job(id)).state, (await w.job(id)).exit], ['done', 0], b.out());
});

// #121 N1: the containers a restarted worker keeps are those of the runs it picks up. A run it then
// reports lost (its container stopped with no exit, or its secrets changed while it runs) loses
// its container too: kept, it ran on uncapped, or sat there until the next restart.
test('a restarted docker worker removes the containers of the runs it reports lost (#121 N1)', { skip: process.platform === 'win32' && 'a stand-in docker is a bash script', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const home = path.join(w.dir, 'home-d');
  const dirs = [5, 6].map((id) => path.join(home, 'runs', `${id}-1`));
  for (const d of dirs) fs.mkdirSync(path.join(d, 'io'), { recursive: true });
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ boot: await bootId(), request: null, runs: [
    { id: 5, attempt: 1, dir: dirs[0], container: 'jobq-m1-5-1', containerId: 'c5', procs: [], launched: true, maskSig: maskSig(TOK.m1, []) }, // stopped, no exit: gone
    { id: 6, attempt: 1, dir: dirs[1], container: 'jobq-m1-6-1', containerId: 'c6', procs: [], launched: true, maskSig: 'its secrets were others' }, // running
  ] }));
  const bin = path.join(w.dir, 'bin');
  fs.mkdirSync(bin);
  const calls = path.join(w.dir, 'docker-calls');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env bash
echo "$*" >> "${calls}"
case "$1" in
  ps) printf 'c5 %s\\nc6 %s\\n' "${home}" "${home}" ;;
  inspect) case "$4" in jobq-m1-5-1) printf 'c5\\t5-1\\tfalse\\t0\\n' ;; jobq-m1-6-1) printf 'c6\\t6-1\\ttrue\\t0\\n' ;; esac ;;
esac
`, { mode: 0o755 });
  const k = worker(t, w, { home, env: { PATH: `${bin}${path.delimiter}${isolatedPath()}` }, extra: { runner: 'docker', docker: DOCKER } });
  await w.until(async () => /worker for m1/.test(k.out()), 20_000);
  assert.equal((k.out().match(/reported lost/g) ?? []).length, 2, k.out());
  const removed = fs.readFileSync(calls, 'utf8').split('\n').filter((l) => l.startsWith('rm ')).flatMap((l) => l.split(' ').slice(2));
  assert.deepEqual(removed.sort(), ['c5', 'c6'], k.out());
});

// #121 N2: with no --rm, a docker run that fails after the daemon made its container leaves it.
test('a docker run that fails after its container is made leaves no container (#121 N2)', { skip: process.platform === 'win32' && 'a stand-in docker is a bash script', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const d = fakeDaemon(w.dir);
  await w.on('m1');
  const k = worker(t, w, { extra: { runner: 'docker', docker: { image: 'app-runner', imageFiles: ['a.txt'] } }, env: { PATH: `${d.bin}${path.delimiter}${isolatedPath()}`, FAKE_RUN_FAIL: '1' } });
  const id = (await w.submit({ cmd: 'true' })).json.id;
  await telling(settled(w, id), k);
  assert.match(await logOf(w, id), /could not start its container/, k.out());
  assert.deepEqual(d.containers(), [], k.out());
});

// #121 N3: a run's container id is the 64-hex line docker run prints, not whatever line comes last:
// with another line after it, a cancel removed nothing and the container ran on.
test('a docker run whose start prints a line after the id is still its container: a cancel removes it (#121 N3)', { skip: process.platform === 'win32' && 'a stand-in docker is a bash script', timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const d = fakeDaemon(w.dir);
  await w.on('m1');
  const k = worker(t, w, { extra: { runner: 'docker', docker: { image: 'app-runner', imageFiles: ['a.txt'] } }, env: { PATH: `${d.bin}${path.delimiter}${isolatedPath()}`, FAKE_HOLD: '1', FAKE_RUN_WARN: '1' } });
  const id = (await w.submit({ cmd: 'true' })).json.id;
  await telling(w.until(async () => d.containers().length === 1 && (await w.job(id)).state === 'running', 20_000), k);
  await w.api('POST', `/api/jobs/${id}/cancel`, {}, 'agents');
  await telling(settled(w, id), k);
  assert.deepEqual(d.containers(), [], k.out());
  assert.equal((await w.job(id)).state, 'cancelled', k.out());
});

// #102: a job runs as docker.user, or off a Linux host its image's USER: its container starts as root,
// whose lead makes its work folders the user's and drops to it (setpriv); one with neither runs as root.
// On a Linux host the user is the worker's own (review of #281): the run's host folders (/out, /jobq-io,
// /pair) are never given away, so the worker still removes them; an image with another USER is refused.
test('a docker run as docker.user or an image\'s USER starts as root and its lead drops to it; root runs as before; a Linux host runs only as the worker (#102)', { skip: process.platform === 'win32' && 'a stand-in docker is a bash script', timeout: 90_000 }, async (t) => {
  const linux = process.platform === 'linux';
  const own = linux ? `${process.getuid()}:${process.getgid()}` : null;
  for (const [user, image, as] of [[undefined, 'node', linux ? 'refused' : 'node'], [undefined, 'root', null], [undefined, '', null], [linux ? 'worker' : '1000:1000', 'node', linux ? own : '1000:1000']]) {
    const w = await world(t);
    const d = fakeDaemon(w.dir);
    await w.on('m1');
    const k = worker(t, w, { extra: { runner: 'docker', docker: { image: 'app-runner', imageFiles: ['a.txt'], volumes: ['app-nuget:/nuget', '/host/sdk:/sdk', 'fonts:/fonts:ro'], ...(user ? { user } : {}) } }, env: { PATH: `${d.bin}${path.delimiter}${isolatedPath()}`, FAKE_USER: image } });
    const id = (await w.submit({ cmd: 'true' })).json.id;
    await telling(settled(w, id), k);
    const what = `${user ?? 'no docker.user'}, image USER ${image || 'none'}: ${k.out()}`;
    if (as === 'refused') {
      assert.equal((await w.job(id)).state, 'failed', what);
      assert.match(await logOf(w, id), /\[jobq\] the image runs as node: set docker\.user "worker" on a Linux host/, what);
      assert.deepEqual(d.runs(), {}, what); // no container started
      await k.kill();
      continue;
    }
    assert.equal((await w.job(id)).state, 'done', what);
    await w.until(() => !fs.existsSync(path.join(k.home, 'runs', `${id}-1`))); // its run folder goes, as every run's
    const [[name, lead]] = Object.entries(d.runs());
    assert.equal(d.users()[name], as ? '0:0' : '', what);
    if (!as) { assert.doesNotMatch(lead, /setpriv/, what); await k.kill(); continue; }
    const [u, g] = as.split(':');
    assert.match(lead, g ? new RegExp(`^jobq_u='${u}'; jobq_g='${g}' `, 'm') : /^jobq_u='node'; jobq_g=\$\(id -g 'node'\)/m, what);
    assert.match(lead, /^HOME="\$jobq_h" setpriv --reuid="\$jobq_u" --regid="\$jobq_g" --clear-groups --inh-caps=-all "\$BASH" '\/jobq\/run\.sh' >> '\/jobq-io\/out' 2>&1$/m);
    assert.match(lead, /^for d in '\/jobq-work' '\/jobq-work\/node_modules'; do/m, what); // never a host folder
    assert.match(lead, /^for d in '\/jobq-work' '\/nuget'; do .* find "\$d"/m); // its lasting work copy (#48) and writable named volume, whole; never a host folder or a read-only one
    assert.match(lead, /^for m in '\/nuget' '\/sdk' '\/fonts'; do case "\$m" in "\$jobq_h"\/\*\)/m, what); // every mount's parents under HOME (#288)
    await k.kill();
  }
});

test('docker.user: "uid:gid" or "worker"; on a Linux host only the worker\'s own; an image\'s USER, root for none; its config\'s writable named volumes (#102)', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-user-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const cfg = (user) => {
    const f = path.join(d, 'c.json');
    fs.writeFileSync(f, JSON.stringify({ machine: 'pc', url: 'http://x', tokenFile: 't', home: 'h', runner: 'docker', docker: { ...DOCKER, user } }));
    return f;
  };
  for (const bad of ['1000', 'node', '1000:', ':1000', 'a:b', 7, ''])
    assert.throws(() => loadConfig(cfg(bad)), /docker\.user: "uid:gid", or "worker"/, String(bad));
  if (process.platform === 'linux') {
    assert.equal(loadConfig(cfg('worker')).docker.user, 'worker');
    const own = `${process.getuid()}:${process.getgid()}`;
    assert.equal(loadConfig(cfg(own)).docker.user, own);
    for (const other of [`${process.getuid() + 1}:${process.getgid()}`, `${process.getuid()}:${process.getgid() + 1}`])
      assert.throws(() => loadConfig(cfg(other)), /docker\.user on a Linux host is "worker" \(or its own uid:gid\): the run's host folders and its gh login are the worker's/, other);
  } else {
    assert.equal(loadConfig(cfg('1000:1000')).docker.user, '1000:1000');
    assert.throws(() => loadConfig(cfg('worker')), /docker\.user "worker" is the worker's own uid:gid: a Linux host only/);
  }
  assert.deepEqual(['', 'root', '0', '0:0', 'root:root', '\n'].map(imageUser), [null, null, null, null, null, null]);
  assert.deepEqual(['node', '1000:1000', ' app\n', 'root2'].map(imageUser), ['node', '1000:1000', 'app', 'root2']);
  assert.deepEqual(namedVolumes({ volumes: ['nuget:/root/.nuget', 'a:/a', '/host/x:/x', './x:/x', 'C:\\x:/x', 'f.v-1:/f:rw', 'ro:/r:ro', 'z:/z:ro,z', 'n:rel'] }), ['/root/.nuget', '/f']);
  assert.deepEqual(namedVolumes({}), []);
  const a = (asUser) => dockerArgs({ name: 'n', machine: 'pc', run: '1-1', image: 'i', cpus: 2, slot: 's', shDir: 'h', ioDir: 'io', keepDir: 'k', env: {}, kind: 'unit', asUser, docker: {} });
  assert.deepEqual(a(true).slice(0, 9), ['run', '-d', '--init', '--pull', 'never', '--name', 'n', '--user', '0:0']);
  assert.ok(!a(false).includes('--user'));
});

// #102: the lead as root makes the job's folders its user's (a volume's whole), then drops to it;
// with no setpriv in the image the run fails at once with why, never running as root. Stand-ins for
// setpriv, chown and getent keep their calls; the PATH holds only the tools the lead uses.
test('a lead with a user gives it its folders, then runs the job through setpriv as it; no setpriv: a plain failure, the job never run (#102)', { skip: process.platform === 'win32' && 'the stand-ins are bash scripts' }, (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-lead-user-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const p = (f) => path.join(d, f);
  for (const f of ['io', 'work', 'vol/sub', 'bin', 'home/u']) fs.mkdirSync(p(f), { recursive: true });
  fs.writeFileSync(p('vol/sub/x'), '');
  const which = (x) => spawnSync('bash', ['-c', `command -v ${x}`], { encoding: 'utf8' }).stdout.trim();
  const bash = which('bash'), sq = (x) => `'${x}'`;
  for (const x of ['mkdir', 'mv', 'cut', 'find', 'id', 'sleep', 'cat', 'grep']) fs.symlinkSync(which(x), p(`bin/${x}`));
  const stub = (n, body) => fs.writeFileSync(p(`bin/${n}`), `#!${bash}\n${body}\n`, { mode: 0o755 });
  stub('chown', `printf '%s\\n' "$*" >> ${sq(p('chowns'))}`);
  stub('getent', `[ "$1 $2" = "passwd 4242" ] && echo "u:x:4242:4343::${p('home/u')}:/bin/sh"`);
  stub('setpriv', `printf '%s\\n' "$*" > ${sq(p('setpriv'))}; while [ "\${1#--}" != "$1" ]; do shift; done; exec "$@"`);
  fs.writeFileSync(p('run.sh'), 'echo "job ran as HOME=$HOME"\n');
  const lead = (as) => leadScript({ script: p('run.sh'), out: p('io/out'), exit: p('io/exit'), limit: 600, as });
  const as = { id: '4242:4343', home: p('none'), own: [p('work/new'), p('work'), p('gone')], deep: [p('vol')] };
  fs.writeFileSync(p('lead.sh'), lead(as));
  const env = { PATH: p('bin') };
  const r = spawnSync(bash, [p('lead.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(p('io/out'), 'utf8'), `job ran as HOME=${p('home/u')}\n`);
  assert.equal(fs.readFileSync(p('io/exit'), 'utf8'), '0\n');
  assert.equal(fs.readFileSync(p('setpriv'), 'utf8'), `--reuid=4242 --regid=4343 --clear-groups --inh-caps=-all ${bash} ${p('run.sh')}\n`);
  const chowns = fs.readFileSync(p('chowns'), 'utf8').trim().split('\n');
  assert.deepEqual(chowns.slice(0, 2), [`4242:4343 ${p('work/new')}`, `4242:4343 ${p('work')}`]); // made first; one that is not there is passed
  assert.ok(fs.existsSync(p('work/new')));
  assert.deepEqual(chowns.slice(2).join(' ').split(' ').filter((x) => x !== '-h' && x !== '4242:4343').sort(), [p('vol'), p('vol/sub'), p('vol/sub/x')]);
  // No HOME of its own in the image: the given one, made its.
  stub('getent', 'exit 2');
  fs.rmSync(p('io'), { recursive: true }); fs.mkdirSync(p('io'));
  assert.equal(spawnSync(bash, [p('lead.sh')], { env, encoding: 'utf8' }).status, 0);
  assert.equal(fs.readFileSync(p('io/out'), 'utf8'), `job ran as HOME=${p('none')}\n`);
  assert.ok(fs.readFileSync(p('chowns'), 'utf8').includes(`4242:4343 ${p('none')}\n`));
  // No setpriv: why, exit 1, and the job never ran.
  fs.rmSync(p('bin/setpriv')); fs.rmSync(p('io'), { recursive: true }); fs.mkdirSync(p('io'));
  assert.equal(spawnSync(bash, [p('lead.sh')], { env, encoding: 'utf8' }).status, 1);
  assert.equal(fs.readFileSync(p('io/out'), 'utf8'), '[jobq] docker.user needs setpriv in the image (util-linux)\n');
  assert.equal(fs.readFileSync(p('io/exit'), 'utf8'), '1\n');
  // A folder it cannot have: why, and the job never ran.
  stub('setpriv', 'exec "$@"'); stub('chown', 'exit 1'); fs.rmSync(p('io'), { recursive: true }); fs.mkdirSync(p('io'));
  assert.equal(spawnSync(bash, [p('lead.sh')], { env, encoding: 'utf8' }).status, 1);
  assert.equal(fs.readFileSync(p('io/out'), 'utf8'), `[jobq] could not give ${p('work/new')} to 4242\n`);
  assert.doesNotMatch(lead(null), /setpriv|chown/); // no user: as before
});

// #48 fix 3: a docker run's work copy lasts, a volume of its slot's own: each run brings it to its
// commit as a host slot is brought (checkout -f and a clean of all but node_modules, #407). A first run, or a copy that cannot be brought, is made fresh from the slot.
// Here the container's folders are a test's own: the mirror, the slot, the work copy and its
// node_modules (a volume of its own: never removed).
test('a docker run\'s work copy lasts: brought to the job\'s commit, its ignored outputs gone; one that cannot be brought is made fresh (#48)', (t) => {
  const d = tmp(t, 'work');
  const p = (f) => path.join(d, f).replace(/\\/g, '/');
  const env = { ...childEnv(d), GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: d, env, encoding: 'utf8' }).trim();
  git('init', '-q', 'up');
  fs.writeFileSync(path.join(d, 'up', '.gitignore'), 'out/\n');
  fs.writeFileSync(path.join(d, 'up', 'a.txt'), 'one\n');
  git('-C', 'up', 'add', '-A'); git('-C', 'up', 'commit', '-qm', 'c1');
  const c1 = git('-C', 'up', 'rev-parse', 'HEAD');
  git('clone', '-q', '--bare', 'up', 'mirror.git');
  git('clone', '-q', '--shared', '--no-checkout', 'mirror.git', 'src');
  git('-C', 'src', 'checkout', '-q', '--detach', c1);
  // #293: the slot's own objects borrow the worker's repo by a host path (on a PC a Windows one) that
  // the container cannot use: the work copy never reaches it, and git in the run says nothing of it.
  fs.appendFileSync(path.join(d, 'src', '.git', 'objects', 'info', 'alternates'), 'C:/jobq/pc/repos/o/r.git/objects\n');
  fs.mkdirSync(path.join(d, 'work', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(d, 'work', 'node_modules', 'm'), '');
  fs.mkdirSync(path.join(d, 'keep'));
  fs.writeFileSync(path.join(d, 'keep.txt'), '');
  const run = (sha, cmd) => {
    fs.writeFileSync(path.join(d, 'cmd.sh'), cmd + '\n');
    fs.writeFileSync(path.join(d, 'run.sh'), runScript({ container: true, sha, paths: { src: p('src'), work: p('work'), objects: p('mirror.git/objects') }, cmdFile: p('cmd.sh'), keepFile: p('keep.txt'), keepDir: p('keep') }));
    const r = spawnSync(BASH, [p('run.sh')], { cwd: d, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stderr, /alternate/, r.stderr);
    return r.stdout;
  };
  // #286: its refs too are the job's commit only: the slot's clone's (refs/remotes/origin/…) are not copied in.
  const first = run(c1, 'echo "start refs: $(git for-each-ref | grep -c .)"; mkdir -p out && echo built > out/x && echo stray > stray.txt && echo edit >> a.txt && git update-ref refs/remotes/origin/main HEAD && git tag t1');
  assert.match(first, /^start refs: 0$/m);
  assert.match(first, /^\[jobq\] work copy: fresh from its slot$/m);
  // The next commit comes as the worker brings one: fetched into its repo (the mirror), the slot checked out at it.
  fs.writeFileSync(path.join(d, 'up', 'a.txt'), 'two\n');
  git('-C', 'up', 'commit', '-qam', 'c2');
  const c2 = git('-C', 'up', 'rev-parse', 'HEAD');
  git('-C', 'mirror.git', 'fetch', '-q', path.join(d, 'up'), `${c2}:refs/jobq/c2`);
  git('-C', 'src', 'checkout', '-q', '--detach', c2);
  fs.writeFileSync(path.join(d, 'work', '.git', 'index.lock'), ''); // left by a run that was killed
  // node_modules: its own volume, untracked here (this repo does not ignore it), and never cleaned.
  const second = run(c2, "[ -e out ] || echo no-out; cat a.txt; [ -e stray.txt ] || echo no-stray; git status --porcelain | grep -vx '?? node_modules/'; echo end; echo \"refs: $(git for-each-ref | grep -c .)\"");
  assert.match(second, /^refs: 0$/m); // #286: the last run's remote ref and tag are gone
  assert.match(second, new RegExp(`^\\[jobq\\] work copy: kept from its slot's last run, brought to ${c2.slice(0, 9)}$`, 'm'));
  assert.match(second, /^no-out\ntwo\nno-stray\nend$/m); // its build output gone, its tracked files the commit's, no stray file, a clean tree
  assert.ok(fs.existsSync(path.join(d, 'work', 'node_modules', 'm')), 'its node_modules volume is never cleaned');
  fs.rmSync(path.join(d, 'work', '.git', 'HEAD')); // a copy git cannot bring
  const third = run(c2, '[ -e out/x ] && echo has-out || echo no-out; cat a.txt');
  assert.match(third, /^\[jobq\] work copy: fresh from its slot\nno-out\ntwo$/m);
  assert.ok(fs.existsSync(path.join(d, 'work', 'node_modules', 'm')));
});

test('a docker run mounts its slot\'s own work volume at /jobq-work, before its node_modules volume (#48)', () => {
  const v = workVolume('C:/jobq/pc/checkouts/org/app-s3');
  assert.match(v, /^jobq-work-app-s3-[0-9a-f]{12}$/);
  assert.equal(workVolume('C:/jobq/pc/checkouts/org/app-s3'), v);
  assert.notEqual(workVolume('C:/jobq/other/checkouts/org/app-s3'), v); // another home's slot
  assert.notEqual(workVolume('C:/jobq/pc/checkouts/org/app-s4'), v);
  assert.match(workVolume('/h/checkouts/o/we+ird name-s1'), /^jobq-work-we_ird_name-s1-[0-9a-f]{12}$/);
  const a = dockerArgs({ name: 'n', machine: 'pc', run: '1-1', image: 'i', cpus: 2, slot: 's', objects: 'o', work: v, shDir: 'h', ioDir: 'io', keepDir: 'k', env: {}, kind: 'unit', docker: {} });
  const at = (m) => a.indexOf(m);
  const work = `type=volume,src=${v},volume-label=jobq.machine=pc,dst=/jobq-work`; // labelled with its machine, for the prune (#296)
  assert.ok(at(work) > 0 && at(work) < at('type=volume,dst=/jobq-work/node_modules'), a.join(' '));
});

// #48 fix 3: the worker gives a slot's every run the same work volume.
test('two docker runs of one slot share its work volume (#48)', { skip: process.platform === 'win32' && 'a stand-in docker is a bash script', timeout: 90_000 }, async (t) => {
  const w = await world(t);
  const d = fakeDaemon(w.dir);
  await w.on('m1');
  const k = worker(t, w, { extra: { runner: 'docker', docker: { image: 'app-runner', imageFiles: ['a.txt'] } }, env: { PATH: `${d.bin}${path.delimiter}${isolatedPath()}` } });
  const ids = [];
  for (let i = 0; i < 2; i++) ids.push((await w.submit({ cmd: 'true' })).json.id), await telling(settled(w, ids[i]), k);
  const work = Object.values(d.mounts()).map((ms) => ms.find((m) => m.endsWith(',dst=/jobq-work')));
  assert.equal(work.length, 2, k.out());
  assert.match(work[0], /^type=volume,src=jobq-work-repo-s1-[0-9a-f]{12},volume-label=jobq\.machine=m1,dst=\/jobq-work$/); // its machine's, for the prune (#296)
  assert.equal(work[1], work[0]);
  // Each run's script brings the copy to its own job's commit.
  const scripts = fs.readdirSync(w.dir).filter((f) => f.startsWith('run-')).map((f) => fs.readFileSync(path.join(w.dir, f), 'utf8'));
  assert.equal(scripts.length, 2);
  for (const s of scripts) assert.ok(s.includes(`checkout -q -f --detach '${(await w.job(ids[0])).sha}'`), s);
});

// #288: a mount under the user's HOME (a PC's NuGet volume at ~/.nuget/packages, in an image with no
// ~/.nuget) makes Docker create its parents as root, and the user could not write its own HOME's
// ~/.nuget/NuGet. The lead gives the user each folder from a mount's parent up to HOME, HOME too, one by
// one (never into a mount), and only those on the container's own root filesystem: a folder inside a
// bind is a host folder, and is never changed. A stand-in stat says which device a path is on.
test('a lead with a user gives it the folders Docker made between its HOME and each mount under it, none of a bind\'s and none outside HOME (#288)', { skip: process.platform === 'win32' && 'the stand-ins are bash scripts' }, (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-lead-home-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const p = (f) => path.join(d, f);
  const h = p('home/u');
  for (const f of ['io', 'bin', 'home/u/.nuget/packages', 'home/u/a/b/c', 'home/u/bind/sub/v', 'cache/x']) fs.mkdirSync(p(f), { recursive: true });
  const which = (x) => spawnSync('bash', ['-c', `command -v ${x}`], { encoding: 'utf8' }).stdout.trim();
  const bash = which('bash'), sq = (x) => `'${x}'`;
  for (const x of ['mkdir', 'mv', 'cut', 'find', 'id', 'sleep', 'cat', 'grep', 'dirname']) fs.symlinkSync(which(x), p(`bin/${x}`));
  const stub = (n, body) => fs.writeFileSync(p(`bin/${n}`), `#!${bash}\n${body}\n`, { mode: 0o755 });
  stub('chown', `printf '%s\\n' "$*" >> ${sq(p('chowns'))}`);
  stub('getent', `[ "$1 $2" = "passwd 4242" ] && echo "u:x:4242:4343::${h}:/bin/sh"`);
  stub('setpriv', 'while [ "${1#--}" != "$1" ]; do shift; done; exec "$@"');
  // Device 2: the bind at ~/bind and all inside it, and the mounts themselves; the rest is the root's, 1.
  stub('stat', `case "$3" in ${h}/bind|${h}/bind/*|${h}/.nuget/packages|${h}/a/b/c|${p('cache/x')}) echo 2 ;; *) echo 1 ;; esac`);
  fs.writeFileSync(p('run.sh'), 'echo ran\n');
  const as = { id: '4242:4343', home: p('none'), own: [p('work')], deep: [], mounts: [`${h}/.nuget/packages`, `${h}/a/b/c`, `${h}/bind`, `${h}/bind/sub/v`, p('cache/x')] };
  fs.writeFileSync(p('lead.sh'), leadScript({ script: p('run.sh'), out: p('io/out'), exit: p('io/exit'), limit: 600, as }));
  const r = spawnSync(bash, [p('lead.sh')], { env: { PATH: p('bin') }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(p('io/out'), 'utf8'), 'ran\n');
  const given = [...new Set(fs.readFileSync(p('chowns'), 'utf8').trim().split('\n').filter((l) => l !== `4242:4343 ${p('work')}`))].sort();
  assert.deepEqual(given, [`4242:4343 ${h}`, `4242:4343 ${h}/.nuget`, `4242:4343 ${h}/a`, `4242:4343 ${h}/a/b`].sort());
  // A folder it cannot have: why, and the job never ran.
  stub('chown', `[ "$2" = ${sq(p('work'))} ]`); fs.rmSync(p('io'), { recursive: true }); fs.mkdirSync(p('io'));
  assert.equal(spawnSync(bash, [p('lead.sh')], { env: { PATH: p('bin') }, encoding: 'utf8' }).status, 1);
  assert.equal(fs.readFileSync(p('io/out'), 'utf8'), `[jobq] could not give ${h}/.nuget to 4242\n`);
  // Its mount points: named and bound, a Windows source's colon passed over, a relative one none.
  assert.deepEqual(mountPoints({ volumes: ['nuget:/home/u/.nuget/packages', 'C:\\x:/x', '/host:/h:ro', 'n:rel'] }), ['/home/u/.nuget/packages', '/x', '/h']);
  assert.deepEqual(mountPoints({}), []);
});

test('containerState: a container is the run\'s only by its saved id and its run label (#91)', () => {
  const out = 'f00d\t4-1\ttrue\t0\n';
  assert.deepEqual(containerState(out, 'f00d', '4-1'), { ours: true, running: true, exit: 0 });
  assert.deepEqual(containerState('f00d\t4-1\tfalse\t3\n', 'f00d', '4-1'), { ours: true, running: false, exit: 3 });
  assert.equal(containerState(out, 'beef', '4-1').ours, false); // the name, reused by another container
  assert.equal(containerState(out, 'f00d', '5-1').ours, false);
  assert.equal(containerState('', 'f00d', '4-1').ours, false); // gone
  // #168: a run's label is its mark; one started before #168 has <id>-<attempt>.
  assert.equal(containerState(out, 'f00d', ['m1-4-1-0123456789ab', '4-1']).ours, true);
  assert.equal(containerState('f00d\tm1-4-1-0123456789ab\ttrue\t0', 'f00d', ['m1-4-1-0123456789ab', '4-1']).ours, true);
  assert.equal(containerState(out, 'f00d', ['m1-5-1-0123456789ab', '5-1']).ours, false);
});

test('poller: a reader that stalls is not started again, and a sample never waits for it', async () => {
  let calls = 0;
  const get = poller(() => (calls++, new Promise(() => {})), 10, {});
  await new Promise((r) => setTimeout(r, 120));
  // Never waits: the sample is there at once, not a promise of one (#81: no wall clock, it flaked under load).
  const sample = get();
  assert.ok(!(sample instanceof Promise), 'the sample waited for the stalled reader');
  assert.deepEqual(sample, {});
  assert.equal(calls, 1);
});

test('pmset without a CPU speed limit (Apple silicon): throttling unknown, not "no"', () => {
  assert.equal(parsePmset('Note: No thermal warning level has been recorded\nNote: No CPU power status has been recorded\n'), null);
});

// #87: a Mac's mark, from ps -E: the whole word, never a longer or shorter run id. A command that
// names the mark counts too: ps -E cannot tell its arguments from its environment.
test('markedIn: the pids whose environment (ps -E) carries the run\'s mark', () => {
  const out = [
    '  100 sleep 600 HOME=/u JOBQ_RUN=m1-5-1-abc PATH=/bin',
    '  101 node x.js JOBQ_RUN=m1-5-1-abc',
    '  102 sleep 1 JOBQ_RUN=m1-5-1-abcd',
    '  103 sleep 2 JOBQ_RUN=m1-5-1-ab',
    '  104 grep JOBQ_RUN=m1-5-1-abc',
    '  105 bash',
  ].join('\n');
  assert.deepEqual(markedIn(out, 'm1-5-1-abc'), [100, 101, 104]);
  assert.deepEqual(markedIn('', 'm1-5-1-abc'), []);
});

test('the process tree: the group, and descendants in groups of their own', () => {
  const rows = parsePs(['  100     1   100 Sat Dec 13 03:12:01 2026 bash run.sh', '  101   100   100 Sat Dec 13 03:12:01 2026 npx playwright test', '  102   101   102 Sat Dec 13 03:12:02 2026 node server.js', '  103   102   102 Sat Dec 13 03:12:03 2026 node worker', '  104   100   100 Sat Dec 13 03:12:04 2026 sleep 3', '  200     1   200 Sat Dec 13 01:00:00 2026 unrelated'].join('\n'));
  assert.deepEqual(rows[0], { pid: 100, ppid: 1, pgid: 100, start: 'Sat Dec 13 03:12:01 2026', args: 'bash run.sh' });
  assert.deepEqual(treeOf(rows, 100).map((p) => p.pid).sort(), [100, 101, 102, 103, 104]);
  // The leader gone: its group, and what its members started, are still found.
  assert.deepEqual(treeOf(rows.filter((p) => p.pid !== 100), 100).map((p) => p.pid).sort(), [101, 102, 103, 104]);
});

// A proxy's own call to the server. One that fails (a kept-alive socket the server just closed, #18; a
// server its test has stopped) is a connection lost on the way, as a network loses one: never an error
// nobody waits for, which turned this whole file red after its test had passed.
async function passOn(w, req, body) {
  try {
    const r = await fetch(w.base + req.url, { method: req.method, headers: { 'content-type': req.headers['content-type'] ?? 'application/json', 'x-jobq-token': req.headers['x-jobq-token'] }, body: req.method === 'GET' ? undefined : body });
    const out = Buffer.from(await r.arrayBuffer());
    return { status: r.status, to: (res) => res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' }).end(out) };
  } catch {
    req.socket.destroy();
    return null;
  }
}

test('a test\'s proxy whose server has stopped loses the connection, and leaves no error behind', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const url = await proxy(t, w, () => 0);
  await w.stop();
  await assert.rejects(fetch(`${url}/api/state`, { signal: AbortSignal.timeout(20_000) }), (e) => e.name === 'TypeError'); // lost at once, not left hanging
});

// A proxy in front of the server: hook(req) may return 'drop', a number of ms to delay, or a status to answer.
async function proxy(t, w, hook) {
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const h = await hook(req);
    if (h === 'drop') return req.socket.destroy();
    if (typeof h === 'object' && h?.status) return res.writeHead(h.status, { 'content-type': 'application/json' }).end(h.body ?? '{"error":"proxy says no"}');
    if (typeof h === 'number') await new Promise((r) => setTimeout(r, h));
    (await passOn(w, req, Buffer.concat(chunks)))?.to(res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }));
  return `http://127.0.0.1:${srv.address().port}`;
}

test('after a restart, a lost run keeps its slot until it is reported: no two runs share one', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = worker(t, w);
  const mark = path.join(w.dir, 'a-second').replace(/\\/g, '/');
  const A = (await w.submit({ cmd: `[ -e "${mark}" ] || { touch "${mark}"; echo first; sleep 20; }; pwd` })).json.id;
  await w.until(async () => /first/.test(await logOf(w, A)));
  await a.kill();
  const J = (await w.submit({ lane: 'other', cmd: 'pwd; sleep 4' })).json.id;
  // The restored run's report is slow, so the next claim comes first.
  const url = await proxy(t, w, (req) => (req.url === `/api/jobs/${A}/done` ? 1500 : 0));
  const b = worker(t, w, { name: 'w2', home: a.home, url });
  await settled(w, A);
  await settled(w, J);
  const [a2, j] = [(await logOf(w, A, 2)).trim(), (await logOf(w, J)).trim()];
  assert.notEqual(a2, j, `both ran in ${j}\n${b.out()}`);
});

test('kept files that will not upload: given up after a few tries, and other jobs are not held up', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  // Each try of A's upload takes 0.6 s before its 503, so its tries (~3 s) span B's end.
  let A = null;
  let tries = 0;
  const done = [];
  const url = await proxy(t, w, async (req) => {
    if (req.method === 'PUT') return tries++, await new Promise((r) => setTimeout(r, 600)), { status: 503 };
    if (/\/done$/.test(req.url)) done.push([Number(req.url.split('/')[3]), tries]);
    return 0;
  });
  const k = worker(t, w, { url });
  // One core each: two runs must fit on any 2-CPU host (#268: no run shares a CPU).
  A = (await w.submit({ cmd: 'echo k > k.txt', keep: ['k.txt'], cores: 1 })).json.id;
  const B = (await w.submit({ lane: 'other', cmd: 'sleep 1.5; echo b', cores: 1 })).json.id;
  await settled(w, B);
  await settled(w, A);
  assert.equal((await w.job(A)).state, 'done');
  assert.match(await logOf(w, A), /gave up uploading the kept files after 5 tries/, k.out());
  // B ended while A was still trying, and was reported before A: no shared finish chain.
  const [first, second] = done;
  assert.deepEqual([first[0], second[0]], [B, A], k.out());
  assert.ok(first[1] >= 1 && first[1] < 5, `B reported after ${first[1]} of A's tries`);
});

// 31 Dec: the server was out of reach for 30 minutes. Every job that ended meanwhile used up its five tries in a
// minute and lost its files, though its result could not be handed in before the network was back either.
test('kept files wait while the server is out of reach, however long: no try counts until it answers a beat', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  let tries = 0;
  let lost = 0;
  const url = await proxy(t, w, (req) => {
    if (req.method === 'PUT') tries++;
    // From the first piece on nothing gets through, beats and pieces, for 60 requests: far more than five tries.
    return tries > 0 && lost < 60 ? (lost++, 'drop') : 0;
  });
  const k = worker(t, w, { url });
  const id = (await w.submit({ cmd: 'echo k > k.txt', keep: ['k.txt'], cores: 1 })).json.id;
  await settled(w, id);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.exit, j.files, tries > 15], ['done', 0, true, true], `${tries} tries\n${k.out()}`);
});

test('kept files the server never takes are given up, though each try is cut off: it answers the beats', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  let tries = 0;
  const url = await proxy(t, w, (req) => (req.method === 'PUT' ? (tries++, 'drop') : 0));
  const k = worker(t, w, { url });
  const id = (await w.submit({ cmd: 'echo k > k.txt', keep: ['k.txt'], cores: 1 })).json.id;
  await settled(w, id);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.files], ['done', false], k.out());
  // A try may end before the next beat has its answer: that one counts with the next.
  assert.ok(tries >= 5 && tries <= 10, `${tries} tries`);
  assert.match(await logOf(w, id), /gave up uploading the kept files after 5 tries/);
});

test('kept files that never get any further are given up: no piece is sent for ever', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  let sent = 0;
  const url = await proxy(t, w, (req) => (req.method === 'PUT' ? (sent++, { status: 200, body: '{"have":0}' }) : 0));
  const k = worker(t, w, { url });
  const id = (await w.submit({ cmd: 'echo k > k.txt', keep: ['k.txt'], cores: 1 })).json.id;
  await settled(w, id);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.files, sent], ['done', false, 5], k.out());
  assert.match(await logOf(w, id), /gave up uploading the kept files \(the server still has 0 of \d+ bytes after 5 pieces\)/);
});

// 215 MB went up anew five times (30 Dec): a piece that is lost is sent again, the ones before it are
// not. And while they go up, the run holds no core.
test('kept files go up in pieces: a lost one is sent again alone, and the run is over meanwhile', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const sent = [];
  let over = null;
  let lost = false;
  const url = await proxy(t, w, async (req) => {
    if (req.method !== 'PUT') return 0;
    const at = Number(new URL(req.url, 'http://x').searchParams.get('at'));
    sent.push(at);
    if (at > 0 && !lost) return lost = true, await w.until(async () => (over = (await w.job(id)).over) != null), 'drop'; // the second piece, once
    return 0;
  });
  worker(t, w, { url });
  // 9 MB that gzip cannot make smaller: three pieces.
  const id = (await w.submit({ cmd: 'head -c 9437184 /dev/urandom > big.bin; cksum < big.bin', keep: ['big.bin'], cores: 1 })).json.id;
  await settled(w, id);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.files], ['done', true]);
  assert.ok(over >= j.started, String(over)); // the server knew its command had ended while the files were on their way
  const P = 4 << 20;
  assert.deepEqual(sent, [0, P, P, 2 * P]);
  const tgz = Buffer.from(await (await fetch(`${w.base}/api/jobs/${id}/files`)).arrayBuffer());
  fs.writeFileSync(path.join(w.dir, 'got.tgz'), tgz);
  execFileSync('tar', ['-xzf', 'got.tgz'], { cwd: w.dir });
  assert.equal(fs.statSync(path.join(w.dir, 'big.bin')).size, 9437184);
});

test('a saved group id is trusted only while a recorded process (pid and start time) is still in that group', () => {
  const rows = parsePs(['  100     1   100 Sat Dec 13 01:00:00 2026 bash run.sh', '  101   100   100 Sat Dec 13 01:00:01 2026 node x'].join('\n'));
  assert.equal(groupTrusted(rows, 100, new Map([[101, 'Sat Dec 13 01:00:01 2026']])), true);
  // The pids came back after a reuse: other start times, so not the run's group.
  assert.equal(groupTrusted(rows, 100, new Map([[100, 'Fri Dec 12 09:00:00 2026'], [101, 'Fri Dec 12 09:00:01 2026']])), false);
  assert.equal(groupTrusted(rows, 100, new Map()), false);
  // A recorded process that moved to a group of its own does not vouch for the old group.
  assert.equal(groupTrusted(parsePs('  101     1   101 Sat Dec 13 01:00:01 2026 node x'), 100, new Map([[101, 'Sat Dec 13 01:00:01 2026']])), false);
});

// #48: a run takes a slot of its repo that already has a checkout, so its builds' outputs are reused:
// the one that last ran its own commit, else the one used last; a new slot only when all are held.
// What a slot last ran is its .git/HEAD, and when, that file's time. Another repo's slots, and a folder
// whose checkout never finished (no commit in its HEAD), are never reused.
test('slots: the free slot that last ran the same commit, else the one used last, else a new one; never another repo\'s (#48)', (t) => {
  const dir = tmp(t, 'slots');
  const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), D = 'd'.repeat(40);
  const plant = (name, head, agoMs) => {
    const git = path.join(dir, name, '.git');
    fs.mkdirSync(git, { recursive: true });
    fs.writeFileSync(path.join(git, 'HEAD'), head + '\n');
    const at = new Date(Date.now() - agoMs);
    fs.utimesSync(path.join(git, 'HEAD'), at, at);
  };
  plant('t/repo-s1', A, 60_000);
  plant('t/repo-s2', B, 10_000); // used last
  plant('t/repo-s3', C, 30_000);
  plant('t/repo-s5', 'ref: refs/heads/master', 1_000); // a checkout that never finished
  plant('t/repo2-s1', D, 0); // another repo
  plant('t/reps-s1', D, 0); // another repo, a name as long
  plant('o/repo-s1', D, 0); // another owner
  const at = (n) => path.join(dir, 't', `repo-s${n}`);
  const s = slotTable(dir);
  assert.equal(s.take('t/repo', 'J:1', C), at(3)); // its own commit, before one used later
  assert.equal(s.take('t/repo', 'K:1', D), at(2)); // used last
  assert.equal(s.take('t/repo', 'L:1', D), at(1));
  assert.equal(s.take('t/repo', 'M:1', D), at(4)); // every slot with a checkout is held
  assert.equal(s.take('t/repo', 'N:1', D), at(5)); // new: its checkout starts over
  assert.deepEqual([at(3), at(1), at(4), path.join(dir, 't', 'repo2-s1')].map((x) => slotHead(x)?.last ?? null), [C, A, null, D]);
  assert.equal(slotHead(at(5)), null);
  s.free(at(2), 'K:1');
  s.free(at(1), 'L:1');
  assert.equal(s.take('t/repo', 'P:1', A), at(1)); // its own commit, though s2 was used later
});

test('slots: a held slot is not given out, only its holder frees it, and a run that would not die keeps it', () => {
  const s = slotTable('/h/slots');
  const a = s.take('t/repo', 'A:1');
  assert.equal(posix(a), '/h/slots/t/repo-s1');
  assert.equal(posix(s.take('other/repo', 'other:1')), '/h/slots/other/repo-s1');
  assert.throws(() => s.take('../repo', 'outside'), /invalid repo/);
  assert.equal(posix(s.take('t/repo', 'J:1')), '/h/slots/t/repo-s2');
  s.free(a, 'J:1'); // not its holder
  assert.equal(posix(s.take('t/repo', 'K:1')), '/h/slots/t/repo-s3');
  s.free(a, 'A:1', { stuck: true }); // its processes would not die: they may still write there
  assert.equal(posix(s.take('t/repo', 'L:1')), '/h/slots/t/repo-s4');
  assert.equal(s.stuck(), 1);
  const b = slotTable('/h/slots');
  const s1 = path.join('/h/slots', 't', 'repo-s1'); // as state.json saved it
  b.hold(s1, 'A:1'); // a restored run
  assert.equal(posix(b.take('t/repo', 'J:1')), '/h/slots/t/repo-s2');
  b.free(s1, 'A:1');
  assert.equal(posix(b.take('t/repo', 'M:1')), '/h/slots/t/repo-s1');
  assert.equal(b.stuck(), 0);
});

test('the fixed TMPDIR is emptied once no job runs', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const k = worker(t, w);
  const id = (await w.submit({ cmd: 'echo x > "$TMPDIR/leftover"; mkdir -p "$TMPDIR/dir"' })).json.id;
  await settled(w, id);
  // The worker removes the run folder, then empties the TMPDIR: wait for the TMPDIR itself (#11).
  await w.until(() => fs.readdirSync(path.join(w.dir, 'jobtmp')).length === 0);
});

test('a claim made just before the worker died: the next worker asks again with its request id', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const id = (await w.submit({ cmd: 'echo ran' })).json.id;
  assert.equal((await w.claim('m1', 'req-pending-0001')).json.id, id); // its reply never reached the worker
  const home = path.join(w.dir, 'home-w1');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ boot: 'old', runs: [], request: 'req-pending-0001' }));
  worker(t, w, { home });
  await settled(w, id);
  const j = await w.job(id);
  assert.deepEqual([j.state, j.attempt], ['done', 1]);
});

// ---- job secrets: a folder of files, one secret each (the tower's ~/.site-secrets)
function secretsDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-secrets-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.writeFileSync(path.join(d, 'api.key'), 'sk_live_0123456789abcdef\n');
  fs.writeFileSync(path.join(d, 'signing.p8'), '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49\nAwEHBHkwdwIBAQQg\n-----END PRIVATE KEY-----\n');
  fs.writeFileSync(path.join(d, 'README.txt'), 'Key ID : ABCDE12345 (notes, not a secret)\n');
  fs.writeFileSync(path.join(d, 'pin.txt'), '4321\n'); // too short to hide: said once, at the worker's start
  return d;
}

test('secretValues: each file whole and each of its lines (8 or more characters), never a README', (t) => {
  const v = secretValues({ site: secretsDir(t) });
  for (const x of ['sk_live_0123456789abcdef', 'MIGTAgEAMBMGByqGSM49AgEGCCqGSM49', 'AwEHBHkwdwIBAQQg', '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49\nAwEHBHkwdwIBAQQg\n-----END PRIVATE KEY-----'])
    assert.ok(v.includes(x), x);
  assert.equal(v.some((x) => /ABCDE12345/.test(x)), false);
  assert.deepEqual(secretValues({ gone: path.join(os.tmpdir(), 'jobq-no-such-dir') }), []);
});

test('secretValues: a text file over 4 KB by its lines only; binary files and folders not at all; it says which', (t) => {
  const d = secretsDir(t);
  const big = Array.from({ length: 100 }, (_, i) => String(i).padStart(3, '0') + 'B'.repeat(67)); // 7 KB: a long cert chain
  fs.writeFileSync(path.join(d, 'chain.pem'), big.join('\n') + '\n');
  fs.writeFileSync(path.join(d, 'store.jks'), Buffer.concat([Buffer.from([0xfe, 0xed, 0, 2]), Buffer.from('binarysecret123\n')]));
  fs.mkdirSync(path.join(d, 'old.keys'));
  fs.writeFileSync(path.join(d, 'old.keys', 'inner.key'), 'innersecret0123\n');
  const said = [];
  const v = secretValues({ site: d }, (m) => said.push(m));
  for (const l of [big[0], big[99]]) assert.ok(v.includes(l), l);
  assert.equal(v.some((x) => x.includes('\n' + big[1]) || x.includes('binarysecret123') || x.includes('innersecret0123')), false);
  assert.ok(v.includes('sk_live_0123456789abcdef'));
  assert.deepEqual(said.map((m) => m.match(/(\w+\.\w+): (.*)/).slice(1)).sort(), [
    ['chain.pem', 'over 4 KB: only its lines are hidden in logs'], ['old.keys', 'not a plain file: not read, nothing in it is hidden in logs'],
    ['pin.txt', 'under 8 characters, not hidden in logs'], ['store.jks', 'binary, not hidden in logs'],
  ]);
});

test('secretValues: a file over 64 KB is not read at all (a stray log would be thousands of secrets on every write)', (t) => {
  const d = secretsDir(t);
  const lines = Array.from({ length: 4300 }, (_, i) => `${String(i).padStart(4, '0')} a stray log line, not a secret, long enough`);
  fs.writeFileSync(path.join(d, 'stray.log'), lines.join('\n') + '\n'); // 200 KB
  assert.ok(fs.statSync(path.join(d, 'stray.log')).size > 190 << 10);
  const said = [];
  const v = secretValues({ site: d }, (m) => said.push(m));
  assert.equal(v.some((x) => x.includes('a stray log line')), false);
  assert.ok(v.includes('sk_live_0123456789abcdef'));
  assert.ok(said.some((m) => /stray\.log: over 64 KB, not hidden in logs$/.test(m)), said.join('\n'));
});

test('secretValues does not hang on a pipe in the secrets folder: only plain files are read', { skip: process.platform === 'win32' && 'no mkfifo here' }, (t) => {
  const d = secretsDir(t);
  assert.equal(spawnSync('mkfifo', [path.join(d, 'pipe.key')]).status, 0);
  // In a child: a read that blocks on the pipe would stop this process's own timers too.
  const code = `import { secretValues } from ${JSON.stringify(new URL('../worker.mjs', import.meta.url).href)};
    const said = []; const v = secretValues({ s: ${JSON.stringify(d)} }, (m) => said.push(m));
    console.log(JSON.stringify({ n: v.length, said }));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(r.status, 0, `timed out or failed: ${r.signal ?? ''} ${r.stderr}`);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.ok(out.said.some((m) => /pipe\.key: not a plain file: not read/.test(m)), r.stdout);
});

test('secretValues: a CRLF file gives its lines without the CR', (t) => {
  const d = secretsDir(t);
  fs.writeFileSync(path.join(d, 'win.key'), 'line-one-secret\r\nline-two-secret\r\n');
  const v = secretValues({ site: d });
  for (const x of ['line-one-secret', 'line-two-secret', 'line-one-secret\r\nline-two-secret']) assert.ok(v.includes(x), JSON.stringify(x));
  assert.equal(v.some((x) => x.endsWith('\r')), false);
});

test('a worker keeps its machine\'s secrets out of every log; a job needing one the machine lacks waits, saying why (#114)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const d = secretsDir(t);
  await w.on('m1');
  // Its config names two folders; one is not there, so it offers secrets:site only.
  const k = worker(t, w, { extra: { secrets: { site: d, other: path.join(w.dir, 'no-such-folder') } } });
  await w.until(async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').needs.includes('secrets:site'));
  const show = `cat '${d.replace(/\\/g, '/')}/api.key' '${d.replace(/\\/g, '/')}/signing.p8'; echo shown`;
  const need = (await w.submit({ cmd: show, needs: ['secrets:site'] })).json.id;
  const plain = (await w.submit({ cmd: show, lane: 'other' })).json.id; // no need: its log is cleaned too
  const lacking = (await w.submit({ cmd: 'echo never runs', needs: ['secrets:other'], lane: 'third' })).json;
  assert.match(lacking.place.reason, /m1: has no secrets:other \(.*no-such-folder: missing\)/);
  for (const id of [need, plain]) await settled(w, id);
  for (const id of [need, plain]) {
    const log = await logOf(w, id);
    assert.equal((await w.job(id)).state, 'done', log + k.out());
    assert.match(log, /\[secret\][^]*shown/);
    for (const x of ['sk_live_0123456789abcdef', 'MIGTAgEAMBMGByqGSM49AgEGCCqGSM49', 'AwEHBHkwdwIBAQQg']) assert.equal(log.includes(x), false, x);
  }
  assert.equal((await w.job(lacking.id)).state, 'queued');
  assert.equal(k.out().match(/pin\.txt: under 8 characters, not hidden in logs/g)?.length, 1, k.out()); // once, not per run
});

// The server places by the last beat; a secrets folder can go after it. A proxy keeps telling the
// server the folder is there (its beats a step behind the disk): the worker, at the job's start,
// still finds it gone and fails the job, saying so, and never runs its command.
test('a job placed for a secrets folder that went since the last beat: the worker refuses it at its start, saying so (#114)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const gone = path.join(w.dir, 'gone-secrets');
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = Buffer.concat(chunks);
    if (req.url === '/api/beat') {
      const b = JSON.parse(body.toString('utf8'));
      b.caps = { ...b.caps, 'secrets:other': { ok: true, why: 'as of the last check' } };
      body = Buffer.from(JSON.stringify(b));
    }
    (await passOn(w, req, body))?.to(res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }));
  const k = worker(t, w, { url: `http://127.0.0.1:${srv.address().port}`, extra: { secrets: { other: gone } } });
  await w.until(async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1').needs.includes('secrets:other'));
  const id = (await w.submit({ cmd: 'echo never runs', needs: ['secrets:other'] })).json.id;
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'failed', k.out());
  const log = await logOf(w, id);
  assert.match(log, /this machine has no secrets:other/);
  assert.doesNotMatch(log, /never runs\n/);
});

// #297: a real worker's beat says the jobq it runs; the same tree as the server's: no warning.
test("a worker's beat says the jobq commit it runs, the server's own here, so it is not flagged (#297)", { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  worker(t, w);
  const m1 = async () => {
    const s = (await w.api('GET', '/api/state')).json;
    return [s.jobq, s.machines.find((m) => m.name === 'm1')];
  };
  await w.until(async () => (await m1())[1].jobq != null);
  const [server, m] = await m1();
  assert.match(server, /^([0-9a-f]{40}|unknown)$/);
  assert.deepEqual([m.jobq, m.jobqSince], [server, null]);
});

test('each example worker config is one the worker takes, for a machine of the example config', () => {
  const dir = fileURLToPath(new URL('../examples/', import.meta.url));
  const machines = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).machines;
  for (const f of fs.readdirSync(dir).filter((f) => f.startsWith('worker-'))) {
    const c = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    assert.ok(machines.some((m) => m.name === c.machine), `${f}: machine ${c.machine}`);
    const l = loadConfig(path.join(dir, f)); // a config the worker would refuse fails here (#52)
    assert.ok(VITALS.includes(l.vitals), `${f}: vitals ${l.vitals}`);
  }
});

test('a pair on one machine: the first leaves files in JOBQ_PAIR, its follower finds them there; the folder goes once no job of the pair waits (#47)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const a = (await w.submit({ cmd: 'echo built > "$JOBQ_PAIR/out.txt"; echo "pair $(basename "$JOBQ_PAIR")"' })).json.id;
  const f = (await w.submit({ cmd: 'cat "$JOBQ_PAIR/out.txt"', after: a, same: a })).json.id;
  const k = worker(t, w); // after both: a first that ended before its follower came keeps no folder
  await settled(w, f);
  assert.equal((await w.job(a)).state, 'done', k.out());
  assert.equal(await logOf(w, a), `pair ${a}\n`);
  assert.deepEqual([(await w.job(f)).state, (await w.job(f)).machine], ['done', 'm1'], await logOf(w, f));
  assert.equal(await logOf(w, f), 'built\n');
  await w.until(() => !fs.existsSync(path.join(k.home, 'pairs', String(a))));
});

// ---- persistent caches (#98)
test('repo cache: the worker shares only within a repo, then tidies after the last user (#98)', { timeout: 120_000 }, async (t) => {
  const w = await world(t);
  w.addRepo('other/repo');
  await w.on('m1');
  const k = worker(t, w, { extra: { cacheRepoBytes: 5 } });
  async function run(repo, cmd) {
    const res = await w.submit({ repo, cmd: 'test -d "$JOBQ_CACHE" || exit 40; ' + cmd });
    assert.ok(res.json.id, res.text);
    await settled(w, res.json.id);
    assert.equal((await w.job(res.json.id)).exit, 0, k.out() + await logOf(w, res.json.id));
  }
  await run('t/repo', 'printf mine > "$JOBQ_CACHE/item"');
  await run('other/repo', 'test ! -e "$JOBQ_CACHE/item" && printf other > "$JOBQ_CACHE/item"');
  await run('t/repo', 'test "$(cat "$JOBQ_CACHE/item")" = mine && printf toolarge > "$JOBQ_CACHE/item"');
  const cache = (repo) => jobEnv({}, { home: k.home }, { repo }).JOBQ_CACHE;
  await w.until(() => !fs.existsSync(path.join(cache('t/repo'), 'item')));
  assert.equal(fs.readFileSync(path.join(cache('other/repo'), 'item'), 'utf8'), 'other');
});

test('repo cache: Docker mounts only the repo directory and maps its env inside (#98)', () => {
  const env = jobEnv({}, { home: '/w' }, { repo: 'Owner/App' });
  assert.match(env.JOBQ_CACHE, /^\/w\/cache\/[a-f0-9]{64}$/);
  assert.equal(jobEnv({}, { home: '/w' }, { repo: 'owner/app' }).JOBQ_CACHE, env.JOBQ_CACHE);
  assert.equal(jobEnv({}, { home: '/w' }, {}).JOBQ_CACHE, undefined);
  // The names jobq gives a run are jobq's alone: the config's env sets none of them, for a run that has
  // none either. Its other names it may set (JOBQ_ENV: the CI hooks' env file).
  const own = jobEnv({}, { home: '/w', env: { JOBQ_CACHE: '/shared', JOBQ_PORT: '1', JOBQ_ENV: '/e', KEEP: 'k' } }, {});
  assert.deepEqual([own.JOBQ_CACHE, own.JOBQ_PORT, own.JOBQ_ENV, own.KEEP], [undefined, undefined, '/e', 'k']);
  const inner = dockerEnv(env, 0, { BUILD: '$JOBQ_CACHE/build' });
  assert.equal(inner.JOBQ_CACHE, '/jobq-cache');
  assert.equal(inner.BUILD, '/jobq-cache/build');
  assert.equal(dockerEnv(env, 0, { JOBQ_CACHE: '/shared' }).JOBQ_CACHE, '/jobq-cache');
  const img = dockerEnv(env, 0, { JOBQ_PORT: '9', JOBQ_URL: 'u' }); // nor the image's env; its other names it may
  assert.deepEqual([img.JOBQ_PORT, img.JOBQ_URL], [undefined, 'u']);
  assert.equal(dockerEnv(env, 0, { JOBQ_TIMEOUT: '1' }).JOBQ_TIMEOUT, '725'); // its time limit is jobq's
  assert.equal(jobEnv({}, { home: '/w', env: { JOBQ_TIMEOUT: '1' } }, {}).JOBQ_TIMEOUT, undefined);
  const args = dockerArgs({ cacheDir: env.JOBQ_CACHE, env: inner });
  assert.ok(args.includes('type=bind,src=' + env.JOBQ_CACHE + ',dst=/jobq-cache'));
});

test('repo cache: prune idle entries oldest first per repo then per machine, never following links (#98)', async (t) => {
  const home = tmp(t, 'cache');
  const [a, b, active] = ['a', 'b', 'active'].map((repo) => jobEnv({}, { home }, { repo: 'o/' + repo }).JOBQ_CACHE);
  for (const d of [a, b, active]) fs.mkdirSync(d, { recursive: true });
  const put = (d, name, age) => {
    const p = path.join(d, name);
    fs.writeFileSync(p, '1234');
    fs.utimesSync(p, age, age);
  };
  fs.mkdirSync(path.join(a, 'old'));
  put(path.join(a, 'old'), 'nested', 2);
  fs.utimesSync(path.join(a, 'old'), 2, 2);
  put(a, 'new', 4);
  put(b, 'oldest', 1);
  put(b, 'new', 3);
  put(active, 'pinned', 0);
  const outside = path.join(home, 'outside');
  fs.mkdirSync(outside);
  put(outside, 'safe', 1);
  fs.symlinkSync(outside, path.join(a, 'link'), 'junction');
  const { tidyCaches } = await import('../cache.mjs');
  const tidy = (cacheRepoBytes, cacheBytes) => tidyCaches({ home, cacheRepoBytes, cacheBytes }, new Set([active]));
  await tidy(6, 100);
  assert.deepEqual(fs.readdirSync(a).sort(), ['link', 'new']);
  assert.deepEqual(fs.readdirSync(b), ['new']);
  assert.equal(fs.readFileSync(path.join(outside, 'safe'), 'utf8'), '1234');
  await tidy(6, 4);
  assert.ok(fs.existsSync(path.join(a, 'new')));
  assert.deepEqual(fs.readdirSync(b), []);
  await tidy(1, 1);
  assert.ok(fs.existsSync(path.join(active, 'pinned')));
});

test('repo cache: a link inside an entry counts as a link, never what it points to (#98)', async (t) => {
  const home = tmp(t, 'cache');
  const d = jobEnv({}, { home }, { repo: 'o/linked' }).JOBQ_CACHE;
  const outside = path.join(home, 'outside');
  fs.mkdirSync(path.join(d, 'deps'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'big'), '12345678');
  fs.symlinkSync(outside, path.join(d, 'deps', 'shared'), 'junction');
  fs.writeFileSync(path.join(d, 'own'), '1234');
  const { tidyCaches } = await import('../cache.mjs');
  await tidyCaches({ home, cacheRepoBytes: 4, cacheBytes: 100 }, new Set());
  assert.deepEqual(fs.readdirSync(d).sort(), ['deps', 'own']); // its own 4 bytes: within the cap
  assert.equal(fs.readFileSync(path.join(outside, 'big'), 'utf8'), '12345678');
  fs.writeFileSync(path.join(d, 'deps', 'real'), '12'); // bytes of its own: the entry goes, link and all
  await tidyCaches({ home, cacheRepoBytes: 0, cacheBytes: 0 }, new Set());
  assert.deepEqual(fs.readdirSync(d), []);
  assert.equal(fs.readFileSync(path.join(outside, 'big'), 'utf8'), '12345678'); // the link went, not what it points to
});

// #151 (1): a job's start waits on the tidy through cacheAccess, so a tidy must not walk caches that
// cannot have changed. A cache is walked again only once a run has prepared it (or it was busy).
test('repo cache: a tidy walks only caches that may have changed, and evicts from what it knows (#151)', async (t) => {
  const home = tmp(t, 'cache');
  const [a, b] = ['o/a', 'o/b'].map((repo) => jobEnv({}, { home }, { repo }).JOBQ_CACHE);
  for (const d of [a, b]) (fs.mkdirSync(d, { recursive: true }), fs.writeFileSync(path.join(d, 'one'), '1234'));
  const { makeCaches } = await import('../cache.mjs');
  const caches = makeCaches();
  const cfg = { home, cacheRepoBytes: 100, cacheBytes: 100 };
  assert.deepEqual(await caches.tidy(cfg, new Set()), { removed: 0, walked: 2 });
  assert.deepEqual(await caches.tidy(cfg, new Set()), { removed: 0, walked: 0 }); // nothing used since: no walk
  await caches.prepare(a); // a run is about to use a
  fs.writeFileSync(path.join(a, 'two'), '5678');
  fs.utimesSync(path.join(a, 'one'), 1, 1);
  assert.deepEqual(await caches.tidy(cfg, new Set()), { removed: 0, walked: 1 });
  assert.deepEqual(await caches.tidy({ ...cfg, cacheRepoBytes: 4 }, new Set()), { removed: 1, walked: 0 }); // from what it knows
  assert.deepEqual(fs.readdirSync(a), ['two']);
  assert.deepEqual(await caches.tidy({ ...cfg, cacheRepoBytes: 4 }, new Set()), { removed: 0, walked: 0 }); // and it knows that too
  assert.deepEqual(await caches.tidy(cfg, new Set([b])), { removed: 0, walked: 0 }); // busy: not walked, and forgotten
  assert.deepEqual(await caches.tidy(cfg, new Set()), { removed: 0, walked: 1 });
});

// #167 review B1: a removal that fails (EBUSY, EPERM on a PC) forgets its cache, and a later removal in
// the same cache must not store nothing for it: every tidy after would throw, from a job's report.
// A folder made read-only is how a test makes a removal fail; Windows needs an admin's ACL for that.
const NO_RM_FAIL = (process.platform === 'win32' && 'Windows: no read-only folder stops a removal') || (process.getuid?.() === 0 && 'root removes anything');
test('repo cache: a failed removal, then one that works in the same cache: the next tidy walks it again, no throw (#151)', { skip: NO_RM_FAIL }, async (t) => {
  const home = tmp(t, 'cache');
  const d = jobEnv({}, { home }, { repo: 'o/stuck' }).JOBQ_CACHE;
  fs.mkdirSync(path.join(d, 'old'), { recursive: true });
  const put = (p, age) => (fs.writeFileSync(p, '1234'), fs.utimesSync(p, age, age));
  put(path.join(d, 'old', 'f'), 1);
  fs.utimesSync(path.join(d, 'old'), 1, 1); // the entry's newest time is its own too (#151): the oldest
  put(path.join(d, 'mid'), 2);
  put(path.join(d, 'new'), 3);
  const { makeCaches } = await import('../cache.mjs');
  const caches = makeCaches();
  const cfg = { home, cacheRepoBytes: 8, cacheBytes: 100 };
  assert.deepEqual(await caches.tidy({ ...cfg, cacheRepoBytes: 100 }, new Set()), { removed: 0, walked: 1 });
  fs.chmodSync(path.join(d, 'old'), 0o555); // its file cannot go
  const said = [];
  try {
    assert.deepEqual(await caches.tidy(cfg, new Set(), (m) => said.push(m)), { removed: 1, walked: 0 }); // old failed, mid went
  } finally {
    fs.chmodSync(path.join(d, 'old'), 0o755); // before the folder's own cleanup
  }
  assert.match(said.join('\n'), /cache: .*old/);
  assert.deepEqual(await caches.tidy(cfg, new Set()), { removed: 0, walked: 1 }); // walked again: old and new, 8 bytes
  assert.deepEqual(fs.readdirSync(d).sort(), ['new', 'old']);
});

// #167 review nit: a walk that could not read an entry is not remembered: the next tidy tries again.
test('repo cache: a cache whose walk hit an unreadable entry is walked again next time (#151)', { skip: NO_RM_FAIL }, async (t) => {
  const home = tmp(t, 'cache');
  const d = jobEnv({}, { home }, { repo: 'o/locked' }).JOBQ_CACHE;
  fs.mkdirSync(path.join(d, 'locked'), { recursive: true });
  fs.writeFileSync(path.join(d, 'locked', 'f'), '1234');
  const { makeCaches } = await import('../cache.mjs');
  const caches = makeCaches();
  const cfg = { home, cacheRepoBytes: 100, cacheBytes: 100 };
  fs.chmodSync(path.join(d, 'locked'), 0o000);
  try {
    assert.deepEqual(await caches.tidy(cfg, new Set()), { removed: 0, walked: 1 });
    assert.deepEqual(await caches.tidy(cfg, new Set()), { removed: 0, walked: 1 }); // not remembered
  } finally {
    fs.chmodSync(path.join(d, 'locked'), 0o755); // before the folder's own cleanup
  }
  assert.deepEqual(await caches.tidy(cfg, new Set()), { removed: 0, walked: 1 });
  assert.deepEqual(await caches.tidy(cfg, new Set()), { removed: 0, walked: 0 }); // read whole: remembered
});

// #151 (2): an entry is as old as the newest thing in it: a build folder written deep inside is in use.
test('repo cache: an entry written to deep inside is not evicted as old (#151)', async (t) => {
  const home = tmp(t, 'cache');
  const d = jobEnv({}, { home }, { repo: 'o/deep' }).JOBQ_CACHE;
  fs.mkdirSync(path.join(d, 'used', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(d, 'used', 'deep', 'f'), '1234');
  fs.utimesSync(path.join(d, 'used', 'deep', 'f'), 100, 100); // written last
  fs.utimesSync(path.join(d, 'used', 'deep'), 1, 1);
  fs.utimesSync(path.join(d, 'used'), 1, 1); // its folders' own times are the oldest
  fs.writeFileSync(path.join(d, 'stale'), '1234');
  fs.utimesSync(path.join(d, 'stale'), 50, 50);
  const { tidyCaches } = await import('../cache.mjs');
  await tidyCaches({ home, cacheRepoBytes: 4, cacheBytes: 100 }, new Set());
  assert.deepEqual(fs.readdirSync(d), ['used']);
});

// #151 (3): busy is matched by the cache's key, however its path is spelled.
test('repo cache: a busy cache is kept however its path is spelled (#151)', async (t) => {
  const home = tmp(t, 'cache');
  const d = jobEnv({}, { home }, { repo: 'o/busy' }).JOBQ_CACHE;
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'f'), '1234');
  const { tidyCaches } = await import('../cache.mjs');
  const spelled = path.dirname(d) + '\\' + path.basename(d).toUpperCase(); // a backslash, the key in capitals
  await tidyCaches({ home, cacheRepoBytes: 0, cacheBytes: 0 }, new Set([spelled]));
  assert.deepEqual(fs.readdirSync(d), ['f']);
});

// #87: a repo no config names runs; the worker's bare, slot and cache for it are made on first use.
test('any repo: a real worker runs a repo no config names, its bare and slot made on first use (#87)', { timeout: 120_000 }, async (t) => {
  const w = await world(t);
  w.addRepo('other/repo');
  await w.on('m1');
  const k = worker(t, w);
  const res = await w.submit({ repo: 'other/repo', cmd: 'git rev-parse HEAD; test -d "$JOBQ_CACHE" && echo cache' });
  assert.equal(res.status, 201, res.text);
  await settled(w, res.json.id);
  assert.equal((await w.job(res.json.id)).exit, 0, k.out() + await logOf(w, res.json.id));
  assert.equal(await logOf(w, res.json.id), `${w.sha}\ncache\n`);
  assert.equal(sh(w.dir, '--git-dir', path.join(k.home, 'repos', 'other', 'repo.git'), 'rev-parse', 'refs/slots/other/repo-s1'), w.sha);
});

// #147 review (B1): the start-up tidy walks every idle cache (a build cache can hold 100k files); the
// first beat must not wait for it: a re-attached run's beat is due within the server's lost window.
test('repo cache: a worker beats while its start-up tidy still runs (#98)', { timeout: 120_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  const big = path.join(jobEnv({}, { home }, { repo: 't/repo' }).JOBQ_CACHE, 'big');
  fs.mkdirSync(big, { recursive: true });
  for (let i = 0; i < 5000; i++) fs.writeFileSync(path.join(big, 'f' + i), 'x'); // one entry, slow to walk
  let first; // whether the cache was still there when the first beat came
  const url = await proxy(t, w, (req) => {
    if (req.url === '/api/beat' && first === undefined) first = fs.existsSync(big);
  });
  const k = worker(t, w, { home, url, extra: { cacheBytes: 0 } });
  await w.until(() => first !== undefined).catch((e) => assert.fail(`${e.message}\n${k.out()}`));
  assert.equal(first, true, 'the first beat waited for the tidy');
  await w.until(() => /cache tidy at start: 1 removed/.test(k.out())).catch((e) => assert.fail(`${e.message}\n${k.out()}`));
  assert.ok(!fs.existsSync(big));
});

// #246: the start-up tidy waits for the own-only walk, which goes over the cache too: beside it, its
// rmdir met the walk's icacls (EBUSY) and that start trimmed nothing.
test('Windows: the start-up cache tidy comes after the own-only walk, and trims (#246)', { timeout: 120_000, skip: process.platform !== 'win32' && 'the walk is Windows only' }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const home = path.join(w.dir, 'home-w1');
  const idle = path.join(jobEnv({}, { home }, { repo: 't/repo' }).JOBQ_CACHE, 'idle');
  fs.mkdirSync(idle, { recursive: true });
  fs.writeFileSync(path.join(idle, 'f'), 'x');
  const k = worker(t, w, { home, extra: { cacheBytes: 0 } });
  await w.until(() => /own-only: /.test(k.out()) && /cache tidy at start: /.test(k.out()), 60_000).catch((e) => assert.fail(`${e.message}\n${k.out()}`));
  const out = k.out();
  assert.ok(out.indexOf('own-only: ') < out.indexOf('cache tidy at start: '), `the tidy began before the walk ended:\n${out}`);
  assert.match(out, /cache tidy at start: 1 removed/);
});

test('repo cache: a worker trims idle caches when it starts, before any job (#98)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const home = path.join(w.dir, 'home-w1');
  const stale = path.join(jobEnv({}, { home }, { repo: 't/repo' }).JOBQ_CACHE, 'stale');
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, 'x');
  const k = worker(t, w, { home, extra: { cacheBytes: 0 } });
  await w.until(() => !fs.existsSync(stale)).catch((e) => assert.fail(`${e.message}\n${k.out()}`));
});

test('repo cache: cap settings are nonnegative safe byte counts (#98)', (t) => {
  const file = path.join(tmp(t, 'cache'), 'worker.json');
  for (const k of ['cacheRepoBytes', 'cacheBytes']) {
    for (const v of [-1, 1.5, '500', null]) {
      fs.writeFileSync(file, JSON.stringify({ machine: 'm', url: 'http://localhost', tokenFile: 't', home: 'h', [k]: v }));
      assert.throws(() => loadConfig(file), new RegExp(k));
    }
  }
});

// A live user of a cache: its job writes there, says ready, and runs on.
async function liveUser(t, w, extra) {
  const a = worker(t, w, { extra });
  // One core: it and another run must fit on any 2-CPU host (#268: no run shares a CPU).
  const id = (await w.submit({ cmd: 'test -d "$JOBQ_CACHE" || exit 41; echo live > "$JOBQ_CACHE/live"; echo ready; sleep 90', cores: 1 })).json.id;
  await w.until(async () => /ready/.test(await logOf(w, id)) || (await w.job(id)).state === 'failed');
  assert.equal((await w.job(id)).state, 'running', a.out());
  return { a, id, live: path.join(jobEnv({}, { home: a.home }, { repo: 't/repo' }).JOBQ_CACHE, 'live') };
}

test('repo cache: another job of the repo ending tidies around a live user, never its cache (#98)', { timeout: 120_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const { a, id, live } = await liveUser(t, w, { cacheBytes: 1 });
  const second = (await w.submit({ cmd: 'test -e "$JOBQ_CACHE/live"', cores: 1 })).json.id; // two runs must fit on any 2-CPU host
  await settled(w, second);
  assert.equal((await w.job(second)).exit, 0);
  await w.until(() => !fs.existsSync(path.join(a.home, 'runs', second + '-1'))); // its report done: the tidy after it too
  assert.ok(fs.existsSync(live), a.out());
  await w.api('POST', '/api/jobs/' + id + '/cancel', {}, 'agents');
  await settled(w, id);
  await w.until(() => !fs.existsSync(live));
});

test('repo cache: a worker restart protects a live user (#98)', { timeout: 120_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  const extra = { cacheBytes: 1 };
  const { a, id, live } = await liveUser(t, w, extra);
  await a.kill();
  const b = worker(t, w, { name: 'w2', home: a.home, extra });
  await w.until(() => /cache tidy at start/.test(b.out())); // its start-up tidy is done: the live cache was busy
  assert.ok(fs.existsSync(live), b.out());
  await w.api('POST', '/api/jobs/' + id + '/cancel', {}, 'agents');
  await settled(w, id);
  await w.until(() => !fs.existsSync(live));
});

// #69 step 4: a run's steps go from its own shell's trace, through the worker, to the server's rows.
test('a run reports its steps: the server keeps them with its history row (#69)', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.on('m1');
  worker(t, w);
  const id = (await w.submit({ cmd: 'node -e "process.exit(0)" && node -e "process.exit(1-1)"' })).json.id;
  await settled(w, id);
  assert.equal((await w.job(id)).state, 'done');
  const rows = w.q.db.prepare('SELECT key, exit, n FROM steps WHERE job = ? ORDER BY i').all(id).map((x) => ({ ...x }));
  assert.deepEqual(rows, [{ key: 'node -e process.exit(0)', exit: 0, n: 1 }, { key: 'node -e process.exit(1-1)', exit: 0, n: 1 }]);
  assert.equal(w.q.db.prepare('SELECT steps FROM history WHERE job = ?').get(id).steps, '2');
  // One that turns on its own trace keeps it in its log; it has no steps, and says why.
  const x = (await w.submit({ cmd: 'set -euxo pipefail; node -e "process.exit(0)"' })).json.id;
  await settled(w, x);
  assert.match(await logOf(w, x), /^\+ node -e 'process\.exit\(0\)'$/m);
  assert.equal(w.q.db.prepare('SELECT steps FROM history WHERE job = ?').get(x).steps, 'none (the command turns on its own trace (set -x))');
  // A secret the job loads itself is in no row the server keeps (#187).
  const s = (await w.submit({ cmd: 'KEY=$(node -e "console.log([\'ghp\', \'unlisted\' + \'Secret0123456789\'].join(\'_\'))")\nnode "$KEY" 2>/dev/null || true' })).json.id;
  await settled(w, s);
  assert.deepEqual(w.q.db.prepare('SELECT key FROM steps WHERE job = ?').all(s).map((x) => x.key), ['node']);
  for (const { name } of w.q.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all())
    assert.ok(!JSON.stringify(w.q.db.prepare(`SELECT * FROM "${name}"`).all()).includes('unlistedSecret'), name);
});
