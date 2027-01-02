import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './world.mjs';
import { steps } from '../install.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { jobEnv, dockerArgs, runScript, containerInstalls, writeGhConfig, ghConfigToken } from '../worker.mjs';
import { createServer } from '../server.mjs';
import { view } from '../page.mjs';

test('install provisions pinned gh on every host and Linux gh inside Docker (#70)', () => {
  for (const os of ['windows', 'linux', 'mac']) {
    const plan = steps('box', { os, worker: 'examples/worker-' + os + '.json' }, { root: '' });
    assert.ok(plan[0].sh.includes('install/gh.mjs'), os);
    assert.ok(plan[0].sh.includes('worker-' + os + '.json'));
  }
});

test('a broken login removes static gh-push and a working login adds it without workflow (#70)', async t => {
  const w = await world(t);
  await w.on('m1', 'm2');
  await w.beat('m1', [], { github: { state: 'login' } });
  await w.beat('m2', [], { github: { state: 'workflow' } });
  const id = (await w.submit({ needs: ['gh-push'], cores: 1 })).json.id;
  const s = (await w.api('GET', '/api/state')).json;
  assert.equal(s.queued.find(j => j.id === id).place.machine, 'm2');
  assert.deepEqual(s.machines.filter(m => m.needs.includes('gh-push')).map(m => m.name), ['m2']);
  assert.deepEqual(s.machines.map(m => m.github), [{ state: 'login', canPush: false }, { state: 'workflow', canPush: true }]);
  await w.beat('m2', [], { github: { state: 'pending' } });
  assert.equal((await w.api('GET', '/api/state')).json.queued[0].place.machine, 'm2');
  await w.beat('m2', [], { github: { state: 'repo' } });
  assert.equal((await w.api('GET', '/api/state')).json.queued[0].place.machine, undefined);
});

// #100 item 1: the server alone decides whether a login under way keeps gh-push: only a machine that
// could push just before it (a workflow login asking for more scope) keeps it, whatever the beat
// says. After a server restart, the push it last reported decides, until its first beat.
test('a login under way keeps gh-push only where the machine could push before it: the server decides, not the beat (#100)', async t => {
  const w = await world(t);
  await w.on('m1', 'm2');
  const push = async () => Object.fromEntries((await w.api('GET', '/api/state')).json.machines.map(m => [m.name, m.github.canPush]));
  await w.beat('m1', [], { github: { state: 'login' } });
  await w.beat('m2', [], { github: { state: 'workflow' } });
  await w.beat('m1', [], { github: { state: 'pending', keepPush: true } });
  await w.beat('m2', [], { github: { state: 'pending' } });
  assert.deepEqual(await push(), { m1: false, m2: true });
  await w.beat('m2', [], { github: { state: 'pending', code: 'ABCD-2345' } }); // still under way: kept
  assert.deepEqual(await push(), { m1: false, m2: true });
  await w.stop();
  await w.start();
  await w.beat('m1', [], { github: { state: 'pending', keepPush: true } });
  await w.beat('m2', [], { github: { state: 'pending' } });
  assert.deepEqual(await push(), { m1: false, m2: true });
  await w.beat('m2', [], { github: { state: 'repo' } });
  await w.beat('m2', [], { github: { state: 'pending' } });
  assert.deepEqual(await push(), { m1: false, m2: false });
});

// #100 item 4: a machine whose jobs' gh finds a GitHub login in the OS keyring: the server passes only
// a true keyring on, and the tile and the summary warn, with what to do.
test('a beat whose jobs\' gh finds a login in the OS keyring: kept only as true; the tile and the summary warn (#100)', async t => {
  const w = await world(t);
  await w.on('m1');
  const gh = async () => (await w.api('GET', '/api/state')).json.machines.find(m => m.name === 'm1').github;
  await w.beat('m1', [], { github: { state: 'ok', keyring: true } });
  assert.deepEqual(await gh(), { state: 'ok', canPush: true, keyring: true });
  const s = (await w.api('GET', '/api/state')).json;
  const tile = view(s).machines.find(m => m.name === 'm1');
  assert.match(tile.github.text, /a job's gh finds a GitHub login in the OS keyring/);
  assert.match(tile.github.text, /gh auth logout/);
  assert.ok(view(s).summary.some(x => /m1 .*GitHub login in the OS keyring/.test(x.text)), JSON.stringify(view(s).summary));
  for (const keyring of ['yes', 1, false, null]) {
    await w.beat('m1', [], { github: { state: 'ok', keyring } });
    assert.deepEqual(await gh(), { state: 'ok', canPush: true }, String(keyring));
  }
  assert.equal(view((await w.api('GET', '/api/state')).json).machines.find(m => m.name === 'm1').github, null);
});

test('the tile requests one login and shows only a validated device code (#70)', async t => {
  const w = await world(t);
  await w.on('m1');
  const post = () => w.api('POST', '/api/machines/m1/github', {});
  const beat = async github => (await w.beat('m1', [], { github })).json;
  await beat({ state: 'login' });
  assert.equal((await post()).status, 200);
  const requested = async () => (await w.api('GET', '/api/state')).json.machines.find(m => m.name === 'm1').github.requested;
  assert.equal(await requested(), true); // until the worker reports its login started
  assert.equal((await beat({ state: 'login' })).githubLogin, true);
  assert.equal(await requested(), true); // taken, its start not yet reported (#109)
  assert.equal((await beat({ state: 'pending', code: 'ABCD-2345' })).githubLogin, undefined);
  const reported = async () => (await w.api('GET', '/api/state')).json.machines.find(m => m.name === 'm1').github;
  assert.deepEqual(await reported(), { state: 'pending', code: 'ABCD-2345', canPush: false });
  await beat({ state: 'pending', code: '<script>' });
  assert.equal((await reported()).code, undefined);
  await beat({ state: 'ok' });
  assert.deepEqual(await reported(), { state: 'ok', canPush: true });
  assert.equal((await post()).status, 409);
});

test('a login request is sent once; one its worker did not start, or one older than the offline window, is dropped (#109)', async t => {
  const w = await world(t);
  await w.on('m1');
  const post = () => w.api('POST', '/api/machines/m1/github', {});
  const beat = async github => (await w.beat('m1', [], { github })).json;
  const requested = async () => (await w.api('GET', '/api/state')).json.machines.find(m => m.name === 'm1').github?.requested;
  await beat({ state: 'repo' });
  assert.equal((await post()).status, 200);
  assert.equal((await beat({ state: 'repo' })).githubLogin, true);
  assert.equal((await post()).status, 200); // a second click before its worker reports: the first stays, sent (#115)
  assert.equal((await beat({ state: 'repo' })).githubLogin, undefined); // sent once
  assert.equal(await requested(), undefined); // its login did not start: offered again
  assert.equal((await post()).status, 200);
  assert.equal((await beat({ state: 'ok' })).githubLogin, undefined); // logged in meanwhile: nothing to send
  assert.equal(await requested(), undefined);
  await beat({ state: 'repo' });
  assert.equal((await post()).status, 200);
  w.T += 30_000; // the machine silent for the offline window: the request was never seen
  assert.equal((await beat({ state: 'repo' })).githubLogin, undefined);
  assert.equal(await requested(), undefined);
});

test('ordinary jobs cannot inherit gh login variables (#70)', () => {
  const env = jobEnv({ GH_TOKEN: 'x', GITHUB_TOKEN: 'y', GH_CONFIG_DIR: '/owner' }, { home: '/box', env: {} }, { needs: [] });
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.notEqual(env.GH_CONFIG_DIR, '/owner');
});

test('Docker: no token in its env or args; a push job gets a read-only gh config of its run, any other none (#70 review)', () => {
  const push = dockerArgs({ env: {}, ioDir: 'io', github: { binary: '/tools/gh', configDir: '/run/sh/gh' } });
  assert.ok(!push.some(a => /GH_TOKEN|GITHUB_TOKEN/.test(String(a))), push.join(' '));
  assert.ok(push.includes('type=bind,src=/run/sh/gh,dst=/jobq-gh,readonly'));
  assert.ok(push.includes('GH_CONFIG_DIR=/jobq-gh'));
  assert.ok(push.some(a => String(a).includes('dst=/jobq-tools/gh,readonly')));
  const other = dockerArgs({ env: {}, ioDir: 'io', github: { binary: '/tools/gh', configDir: null } });
  assert.ok(!other.some(a => String(a).includes('/jobq-gh')), other.join(' '));
  assert.ok(other.includes('GH_CONFIG_DIR=/jobq/no-gh'));
});

test('a run\'s gh config: the token and login in hosts.yml, only its owner can read it, and gh needs no migration (#70 review)', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-ghcfg-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  writeGhConfig(path.join(d, 'gh'), { token: 'tok_0123456789', login: 'someone' });
  const hosts = fs.readFileSync(path.join(d, 'gh', 'hosts.yml'), 'utf8');
  assert.match(hosts, /^github\.com:\n    users:\n        someone:\n            oauth_token: tok_0123456789\n/);
  assert.match(hosts, /\n    oauth_token: tok_0123456789\n    user: someone\n/);
  assert.match(fs.readFileSync(path.join(d, 'gh', 'config.yml'), 'utf8'), /^version: "1"\n/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(d, 'gh', 'hosts.yml')).mode & 0o777, 0o600);
  assert.throws(() => writeGhConfig(path.join(d, 'x'), { token: 'a\nb: c', login: 'someone' }), /token/);
  // A restarted worker (#91) hides the token a run was given, read back from that run's config.
  assert.equal(ghConfigToken(path.join(d, 'gh')), 'tok_0123456789');
  assert.equal(ghConfigToken(path.join(d, 'none')), null);
});

test('scope parsing reads gh\'s JSON: only no login or a rejected token is "login"; a blip keeps the last state (#70 review)', async () => {
  const { authState, loginArgs, deviceCode } = await import('../github.mjs');
  const host = (e) => JSON.stringify({ hosts: { 'github.com': [{ active: true, host: 'github.com', login: 'someone', ...e }] } });
  assert.deepEqual(authState(0, host({ state: 'success', scopes: 'gist, read:org, repo, workflow' })), { state: 'ok', login: 'someone' });
  assert.deepEqual(authState(0, host({ state: 'success', scopes: 'repo, read:org' })), { state: 'workflow', login: 'someone' });
  assert.equal(authState(0, host({ state: 'success', scopes: 'public_repo, workflow' })).state, 'repo');
  assert.equal(authState(0, host({ state: 'success' })).state, 'repo');
  assert.equal(authState(0, '{"hosts":{}}').state, 'login'); // not logged in
  assert.equal(authState(0, host({ state: 'error', login: '', error: 'non-200 OK status code: 401 Unauthorized body: "Bad credentials"' })).state, 'login');
  // A blip, gh failing or timing out, or output it cannot read: unknown, so the last state stays.
  assert.equal(authState(0, host({ state: 'error', error: 'Get "https://api.github.com/": dial tcp: connection refused' })), null);
  assert.equal(authState(0, host({ state: 'timeout' })), null);
  assert.equal(authState(1, host({ state: 'success', scopes: 'repo, workflow' })), null);
  assert.equal(authState(0, 'You are not logged in'), null);
  // Every OS keeps the worker's login in its own gh config, never the OS keyring a job's gh could find (#100 item 4).
  for (const p of ['darwin', 'linux', 'win32']) assert.ok(loginArgs(p).includes('--insecure-storage'), p);
  assert.ok(loginArgs('linux').includes('workflow,read:org'));
  assert.equal(deviceCode('! First copy your one-time code: ABCD-2345\n'), 'ABCD-2345');
  assert.equal(deviceCode('other ABCD-2345'), undefined);
});

test('the pinned release rejects tampering before extraction on each platform (#70)', async () => {
  const { install } = await import('../install/gh.mjs');
  for (const [target, file] of [['win32-x64', 'windows_amd64.zip'], ['linux-x64', 'linux_amd64.tar.gz'], ['darwin-arm64', 'macOS_arm64.zip']]) {
    await assert.rejects(install('unused', target, async url => {
      assert.equal(url, 'https://github.com/cli/cli/releases/download/v2.107.0/gh_2.107.0_' + file);
      return new Response('tampered');
    }), /checksum mismatch/);
  }
});

// #100 item 3: the pinned gh in place (its version beside it) is kept, with no download; one that is
// not, or another version, is fetched. On Windows a running gh.exe cannot be replaced: it says so.
test('an install with the pinned gh already in place downloads nothing; another version or none is fetched (#100)', async (t) => {
  const { install } = await import('../install/gh.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-gh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [target, binary] of [['win32-x64', 'gh.exe'], ['linux-x64', 'gh'], ['darwin-arm64', 'gh']]) {
    const d = path.join(dir, target);
    fs.mkdirSync(d);
    const asked = [];
    const get = async (url) => (asked.push(url), new Response('no', { status: 599 }));
    fs.writeFileSync(path.join(d, binary), 'the old gh');
    fs.writeFileSync(path.join(d, binary + '.version'), '2.107.0\n');
    await install(d, target, get);
    assert.deepEqual(asked, [], target);
    assert.equal(fs.readFileSync(path.join(d, binary), 'utf8'), 'the old gh');
    fs.writeFileSync(path.join(d, binary + '.version'), '2.106.0\n');
    await assert.rejects(install(d, target, get), /HTTP 599/);
    fs.rmSync(path.join(d, binary + '.version')); // one installed before #100
    await assert.rejects(install(d, target, get), /HTTP 599/);
    fs.writeFileSync(path.join(d, binary + '.version'), '2.107.0\n');
    fs.rmSync(path.join(d, binary));
    await assert.rejects(install(d, target, get), /HTTP 599/);
    assert.equal(asked.length, 3, target);
  }
});

// 30 December: a Mac's home moved without its tools, and its tile said gh missing for 13 hours.
test('a worker whose home has no gh installs it and then has its login; one that cannot says missing, once, and goes on', async (t) => {
  const { github } = await import('../github.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-gh-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const said = [];
  const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(f(), said.join('\n')); };
  const none = github({ home, runner: 'plain' }, { install: async () => { throw new Error('no network'); }, say: (s) => said.push(s) });
  await until(() => none.status().state === 'missing');
  assert.equal(said.length, 1);
  assert.match(said[0], /gh is not in .*, and could not be installed: no network$/);
  // Where the worker looks is where it is put. Node stands in for gh, and answers as one with a login.
  const put = [];
  const asGh = path.join(home, 'as-gh.cjs');
  fs.writeFileSync(asGh, `console.log(JSON.stringify({ hosts: { 'github.com': [{ state: 'success', active: true, login: 'tester', scopes: 'repo, workflow' }] } })); process.exit(0);`);
  const before = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require "${asGh.replace(/\\/g, '/')}"`; // github() takes its env when it is made
  const got = github({ home, runner: 'plain' }, { say: (s) => said.push(s), install: async (cfg) => {
    put.push(cfg.home);
    fs.mkdirSync(path.join(cfg.home, 'tools/bin'), { recursive: true });
    fs.copyFileSync(process.execPath, path.join(cfg.home, 'tools/bin', process.platform === 'win32' ? 'gh.exe' : 'gh'));
  } });
  if (before === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = before;
  await until(() => got.status().state === 'ok');
  assert.equal(said.length, 2);
  assert.match(said[1], /gh was not in .*: installed$/);
  assert.deepEqual(put, [home]);
  // The installer puts them there too.
  const { installFor } = await import('../install/gh.mjs');
  const bare = path.join(home, 'moved');
  const asked = [];
  await assert.rejects(installFor({ home: bare }, async (url) => (asked.push(url), new Response('no', { status: 599 }))), /HTTP 599/);
  fs.mkdirSync(path.join(bare, 'tools/bin'), { recursive: true });
  for (const [f, s] of [['', 'x'], ['.version', '2.107.0\n']]) fs.writeFileSync(path.join(bare, 'tools/bin', (process.platform === 'win32' ? 'gh.exe' : 'gh') + f), s);
  await installFor({ home: bare }, async (url) => asked.push(url)); // there already
  assert.equal(asked.length, 1);
});

test('the new gh replaces the old, with its version beside it; a running gh.exe is in use, said so (#100)', async (t) => {
  const { place } = await import('../install/gh.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-gh-'));
  const stops = []; // one hook, added first: what runs is stopped before its folder goes
  t.after(async () => {
    for (const stop of stops) await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const dest = path.join(dir, process.platform === 'win32' ? 'gh.exe' : 'gh');
  fs.writeFileSync(path.join(dir, 'new'), 'the new gh');
  place(path.join(dir, 'new'), dest);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'the new gh');
  assert.equal(fs.readFileSync(dest + '.version', 'utf8'), '2.107.0\n');
  if (process.platform !== 'win32') return;
  // A real running exe (Windows' ping, copied in as gh.exe) holds its file as a worker's gh does.
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'PING.EXE'), dest);
  const { spawn } = await import('node:child_process');
  const running = spawn(dest, ['-n', '60', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
  const gone = new Promise((resolve) => running.on('exit', resolve));
  stops.push(async () => (running.kill(), await gone));
  await new Promise((resolve, reject) => (running.on('spawn', resolve), running.on('error', reject)));
  fs.writeFileSync(path.join(dir, 'new'), 'the new gh');
  assert.throws(() => place(path.join(dir, 'new'), dest), (e) => e.message === `${dest} is in use (a worker runs it): stop the worker and install again` || assert.fail(e.message));
});

test('Docker gets the private checkout and mirror objects read-only, with its own writable work area at a jobq path no image uses (#70 review)', () => {
  const args = dockerArgs({ name: 'box', ioDir: 'io', slot: '/slot', objects: '/mirror/objects', env: {}, image: 'tools:abc' });
  assert.ok(args.includes('type=bind,src=/mirror/objects,dst=/jobq-objects,readonly'));
  assert.ok(args.includes('type=bind,src=/slot,dst=/src,readonly'));
  assert.ok(args.includes('type=volume,dst=/jobq-work/node_modules'), args.join(' '));
  assert.ok(!args.some(a => /dst=\/work\b/.test(String(a))));
});

test('the container\'s script: its own copy at /jobq-work, the seed from the image\'s folder by name, never $PWD; a reset credential helper always, gh\'s only for a push (#70 review)', () => {
  const installs = [{ dir: '/jobq-work', tool: 'npm', seed: '/opt/app' }, { dir: '/jobq-work/web', tool: 'pnpm', seed: null }];
  const base = { container: true, tools: '/jobq-tools', installs, cmdFile: '/jobq/cmd.sh', keepFile: '/jobq/keep.txt', keepDir: '/out' };
  const s = runScript({ ...base, push: false });
  for (const l of ["cp -a '/src'/. '/jobq-work'/ && jobq_alt || exit 1", `jobq_alt() { printf "%s\\n" '/jobq-objects' > '/jobq-work/.git/objects/info/alternates'; }`, "cd '/jobq-work' || exit 1"])
    assert.ok(s.includes(l), l);
  assert.doesNotMatch(s, /\$PWD|[^-]\/work\b/);
  // The image's packages when its lockfile is the job's, else the job's own install; pnpm too, and one folder down.
  assert.match(s, /cmp -s package-lock\.json '\/opt\/app\/package-lock\.json'/);
  assert.match(s, /cp -a '\/opt\/app\/node_modules\/\.' node_modules\//);
  assert.match(s, /cd '\/jobq-work\/web'[\s\S]*pnpm install --frozen-lockfile/);
  assert.match(s, /credential\.https:\/\/github\.com\.helper/);
  assert.doesNotMatch(s, /gh auth git-credential/);
  assert.match(runScript({ ...base, push: true }), /gh auth git-credential/);
  // No tools folder (a machine with no gh): the inherited helpers are reset all the same.
  assert.match(runScript({ cmdFile: 'c', keepFile: 'k', keepDir: 'o' }), /credential\.https:\/\/github\.com\.helper/);
});

test('containerInstalls: every lockfile folder (top and one down), npm and pnpm, mapped to /jobq-work; the top one may take the image\'s packages (#70 review)', (t) => {
  const slot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-slot-'));
  t.after(() => fs.rmSync(slot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(slot, 'package-lock.json'), '{}');
  fs.mkdirSync(path.join(slot, 'web'));
  fs.writeFileSync(path.join(slot, 'web', 'pnpm-lock.yaml'), '');
  fs.mkdirSync(path.join(slot, 'docs'));
  assert.deepEqual(containerInstalls(slot, '/opt/app'), [{ dir: '/jobq-work', tool: 'npm', seed: '/opt/app' }, { dir: '/jobq-work/web', tool: 'pnpm', seed: null }]);
  assert.deepEqual(containerInstalls(slot, null)[0], { dir: '/jobq-work', tool: 'npm', seed: null });
});

const BASH = process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/bash.exe' : 'bash';
test('the credential reset adds to what the prelude or the machine set (GIT_CONFIG_COUNT), never overwrites it (#70 review)', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-gitcfg-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const p = (f) => path.join(d, f).replace(/\\/g, '/');
  fs.mkdirSync(path.join(d, 'keep'));
  fs.writeFileSync(path.join(d, 'cmd.sh'), 'git config --get user.kept; git config --get-all credential.https://github.com.helper | wc -l\n');
  fs.writeFileSync(path.join(d, 'keep.txt'), '');
  fs.writeFileSync(path.join(d, 'run.sh'), runScript({ push: true, cmdFile: p('cmd.sh'), keepFile: p('keep.txt'), keepDir: p('keep') }));
  const env = { PATH: process.env.PATH, Path: process.env.Path, SystemRoot: process.env.SystemRoot, HOME: d, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.kept', GIT_CONFIG_VALUE_0: 'still-here' };
  const r = spawnSync(BASH, [p('run.sh')], { cwd: d, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split(/\s+/), ['still-here', '2']); // the reset, then gh's
});

// #101: every worker runs #97 or later, so a beat with no GitHub state is no special case: like any it
// cannot read, its state is "missing" (shown on the page) and it offers no gh-push.
test('a beat with no GitHub state reads as missing, like any unreadable one: no gh-push, the page says so (#101)', async (t) => {
  const said = [];
  const w = await world(t, { log: (m) => said.push(m) });
  await w.on('m1');
  await w.beat('m1', [], { github: undefined });
  const id = (await w.submit({ needs: ['gh-push'], cores: 1 })).json.id;
  const s = (await w.api('GET', '/api/state')).json;
  assert.equal(s.queued.find(j => j.id === id).place.machine, undefined);
  assert.deepEqual(s.machines.find(m => m.name === 'm1').github, { state: 'missing', canPush: false });
  assert.equal(s.machines.find(m => m.name === 'm1').caps.find(c => c.name === 'gh-push').why, 'gh missing or broken'); // the tile's reason, from the same state
  const tile = (await (await fetch(w.base + '/api/view')).json()).machines.find(m => m.name === 'm1');
  assert.equal(tile.github.text, 'gh missing or broken: run the jobq install on it'); // what the page shows
  await w.beat('m1', [], { github: { state: 'bogus' } });
  assert.deepEqual((await w.api('GET', '/api/state')).json.machines.find(m => m.name === 'm1').github, { state: 'missing', canPush: false }); // the same as an unreadable one
  assert.deepEqual(said.filter(m => /older than #70/.test(m)), []);
  await w.beat('m1', [], { github: { state: 'ok' } });
  assert.equal((await w.api('GET', '/api/state')).json.queued[0].place.machine, 'm1');
});
