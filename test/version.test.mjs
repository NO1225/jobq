// #297: the commit a jobq process runs, read once at its start: a git archive's version.txt (written
// by export-subst), else its checkout's HEAD, else unknown. Each case is a fresh node process on a copy
// of version.mjs and the repo's .gitattributes, with a profile of its own (childEnv).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { childEnv } from './profile.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('a process says the jobq commit it runs: an archive by its version.txt, a checkout by git, anything else unknown (#297)', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-version-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  // No repo above tmp is ever found: the machine's own folders are not the test's.
  const env = { ...childEnv(tmp), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: tmp };
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' }).trim();
  const jobq = (dir) => execFileSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(path.join(dir, 'version.mjs')).href)}); console.log(m.JOBQ)`], { env, cwd: tmp, encoding: 'utf8' }).trim();
  const lay = (dir) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ['version.mjs', '.gitattributes']) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
    fs.writeFileSync(path.join(dir, 'version.txt'), '$Format:%H$\n');
  };

  const repo = path.join(tmp, 'repo');
  lay(repo);
  git(tmp, 'init', '-q', repo);
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one');
  const head = git(repo, 'rev-parse', 'HEAD');
  assert.equal(jobq(repo), head, 'a checkout: its HEAD');

  const arch = path.join(tmp, 'arch');
  fs.mkdirSync(arch);
  git(repo, 'archive', '-o', path.join(tmp, 'a.tar'), 'HEAD');
  execFileSync('tar', ['-xf', '../a.tar'], { env, cwd: arch }); // relative: a Windows path's colon is a remote host to GNU tar
  assert.equal(fs.readFileSync(path.join(arch, 'version.txt'), 'utf8').trim(), head, 'git archive writes the commit into version.txt');
  assert.equal(jobq(arch), head, 'an archive: its version.txt');

  const plain = path.join(tmp, 'plain');
  lay(plain);
  assert.equal(jobq(plain), 'unknown', 'a copy with no commit anywhere');
});
