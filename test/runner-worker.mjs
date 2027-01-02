// Stand-ins for an Actions runner's Runner.Worker (Linux: they are found in /proc), children of the
// test, so stopping one signals only the test's own process. Each is returned once /proc shows it as
// itself (until its exec, /proc shows its parent's argv[0] and executable); one that ends first
// fails its test at once.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

const READY_MS = 10_000; // an exec takes milliseconds: a longer wait only hides until's message
const argv0 = (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1').split('\0')[0]; } catch { return null; } };
const exeOf = (pid) => { try { return fs.readlinkSync(`/proc/${pid}/exe`); } catch { return null; } };
const started = (w, p, ready) => w.until(() => {
  assert.equal(p.exitCode ?? p.signalCode, null, 'the Runner.Worker stand-in ended at its start');
  return ready();
}, READY_MS);

// A sleep started as "<dir>/<bin>/Runner.Worker" (its argv[0]): found by name.
export async function fakeRunnerWorker(t, w, dir, bin = 'bin') {
  const name = path.join(dir, bin, 'Runner.Worker');
  const p = spawn('bash', ['-c', 'exec -a "$0" sleep 300', name], { stdio: 'ignore' });
  t.after(() => p.kill());
  await started(w, p, () => argv0(p.pid) === name);
  return p;
}

// A real executable, as the runner lays it out: bin a link to bin.<version>, started by a relative
// path from bin; found by the file it runs. A copy of bash, which runs under any name (a multi-call
// coreutils' sleep refuses to: Ubuntu 26.04), waiting on a pipe that never writes.
export async function realRunnerWorker(t, w, dir) {
  fs.mkdirSync(path.join(dir, 'bin.2.330.0'), { recursive: true });
  fs.copyFileSync(execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim(), path.join(dir, 'bin.2.330.0', 'Runner.Worker'));
  fs.chmodSync(path.join(dir, 'bin.2.330.0', 'Runner.Worker'), 0o755);
  fs.symlinkSync('bin.2.330.0', path.join(dir, 'bin'));
  const p = spawn('./Runner.Worker', ['-c', 'read -r -t 300'], { cwd: path.join(dir, 'bin'), stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => p.kill());
  const exe = fs.realpathSync(path.join(dir, 'bin.2.330.0', 'Runner.Worker'));
  await started(w, p, () => exeOf(p.pid) === exe);
  return p;
}
