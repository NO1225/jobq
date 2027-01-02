// #87: jobq runs any repo, with no per-project setup: no config names a repo; a repo's mirror and a
// machine's bare are made on first use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { world, sh } from './world.mjs';
import { loadConfig } from '../server.mjs';
import { loadConfig as loadWorkerConfig } from '../worker.mjs';

const posix = (p) => p.replace(/\\/g, '/');

test('any repo: a submit for a repo no config names is placed, and its push makes the machine\'s bare on first use (#87)', async (t) => {
  const w = await world(t);
  w.addRepo('other/repo');
  await w.on('m1');
  const r = await w.submit({ repo: 'other/repo' });
  assert.equal(r.status, 201, r.text);
  const repos = posix(path.join(w.dir, 'fresh-home', 'repos'));
  await w.until(async () => (await w.job(r.json.id)).fetching == null);
  const c = await w.api('POST', '/api/claim', { machine: 'm1', request: 'req-any-repo-01', repos }, 'm1');
  assert.equal(c.status, 200, c.text);
  assert.equal(c.json.repo, 'other/repo');
  assert.equal(sh(w.dir, '--git-dir', path.join(repos, 'other', 'repo.git'), 'rev-parse', c.json.ref), w.sha);
});

test('any repo: a pushed machine\'s claim must say where its repos are, as an absolute path (#87)', async (t) => {
  const w = await world(t);
  await w.on('m1');
  assert.equal((await w.submit()).status, 201);
  for (const repos of [undefined, 'home/repos', '/x/../y', "/x/it's", '/x y']) {
    const c = await w.api('POST', '/api/claim', { machine: 'm1', request: 'req-bad-repos-1', repos }, 'm1');
    assert.equal(c.status, 400, `${repos}: ${c.text}`);
    assert.match(c.json.error, /^repos: where this machine keeps its repos \(<home>\/repos\), an absolute path of letters, digits and _ \. \/ - with no \.\. \(#87\)$/);
  }
});

test('any repo: owners refuses another owner\'s repo, with the rule; a bad name is refused (#87)', async (t) => {
  const w = await world(t);
  await w.stop();
  w.config.owners = ['t'];
  await w.start();
  const r = await w.submit({ repo: 'x/y' });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /^repo: x is not one of this queue's owners \(t\)$/);
  for (const repo of ['../x', 'x/..', './x', 'x/.', 'x', 'x/y/z', '.x/y', '-x/y']) {
    const b = await w.submit({ repo });
    assert.equal(b.status, 400, repo);
    assert.match(b.json.error, /^repo: owner\/name, of letters, digits and _ \. -; the owner starts with a letter, digit or _, and the name is not \. or \.\.$/, repo);
  }
  // A name may start with . (an owner's .github repo): it passes the rule (and then origin has none).
  assert.doesNotMatch((await w.submit({ repo: 't/.github' })).json?.error ?? '', /^repo: owner\/name/);
});

test('any repo: a config that still lists repos is refused at the start (#87)', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-repos-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const write = (o) => {
    const f = path.join(d, `c${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(f, JSON.stringify(o));
    return f;
  };
  const machine = { name: 'a', os: 'linux', budget: 4 };
  assert.throws(() => loadConfig(write({ repos: { 'o/r': {} }, machines: [machine] })), /^Error: repos: jobq runs any repo \(#87\): no config lists them; remove it$/);
  assert.throws(() => loadConfig(write({ machines: [{ ...machine, repos: { 'o/r': null } }] })), /^Error: machine a: repos: jobq runs any repo \(#87\): give the machine push: "ssh:\/\/<host>" if its commits are pushed to it, else nothing$/);
  assert.equal(loadConfig(write({ machines: [machine] })).origin, 'https://github.com/');
  const worker = { machine: 'a', url: 'http://x', tokenFile: 't', home: 'h' };
  assert.throws(() => loadWorkerConfig(write({ ...worker, repos: { 'o/r': '~/r.git' } })), /repos: jobq runs any repo \(#87\): a repo's bare is <home>\/repos\/<owner>\/<name>\.git, made on first use; remove it$/);
});
