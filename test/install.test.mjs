// jobq install|uninstall <machine> (#32 PR 5): the steps from the local config, printed and run;
// under JOBQ_ROOT every system path is under that folder and nothing is started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const LINUX = process.platform === 'linux';
const fwd = (p) => p.replace(/\\/g, '/');

function world(t, local) {
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-install-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = `${dir}/root`;
  fs.mkdirSync(root);
  const file = `${dir}/jobq.local.json`;
  fs.writeFileSync(file, JSON.stringify(typeof local === 'function' ? local(dir) : local));
  const jobq = (...args) => {
    const r = spawnSync(process.execPath, [path.join(REPO, 'jobq.mjs'), ...args], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME ?? os.homedir(), JOBQ_LOCAL: file, JOBQ_ROOT: root, SYSTEMROOT: process.env.SYSTEMROOT ?? '' },
      encoding: 'utf8',
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const files = () => fs.readdirSync(root, { recursive: true }).map(fwd).sort();
  return { dir, root, jobq, files };
}
const box = (dir) => ({
  box: {
    os: 'linux', worker: 'examples/worker-linux.json', service: true, ci: true, slice: { cpuQuota: '1400%' },
    env: { JOBQ_URL: 'http://queue-host:8800', JOBQ_CI_RUNNER_DIR: '/home/ci/actions-runner' },
  },
});
const home = fwd(os.homedir()).replace(/^([A-Za-z]):/, '$1').replace(/^\//, '');

test('install --dry-run prints each step and does nothing', async (t) => {
  const w = world(t, box);
  const r = w.jobq('install', 'box', '--dry-run');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^1\. .*\/etc\/jobq\/env: the settings the CI hooks read$/m);
  // No lane step (#87: lane is gone); the paths it prints are the world's and the home's, whatever they hold (#329).
  assert.doesNotMatch(r.out.replaceAll(fwd(w.root), '<root>').replaceAll(fwd(os.homedir()), '<home>'), /lane/);
  assert.match(r.out, /jobq-worker\.service$/m);
  assert.match(r.out, /\(dry run: nothing done\)\n$/);
  assert.deepEqual(w.files(), []);
});

test('the example local config: each machine in it installs (dry run), as the error for a missing one says to copy it', async (t) => {
  const file = path.join(REPO, 'examples', 'jobq.local.json');
  const local = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(local).map((n) => local[n].os).sort(), ['linux', 'mac', 'windows']);
  const w = world(t, local);
  for (const name of Object.keys(local)) {
    const r = w.jobq('install', name, '--dry-run');
    assert.equal(r.code, 0, `${name}: ${r.err}`);
  }
});

test('install refuses a config it cannot write safely, before any step (exit 2)', async (t) => {
  for (const [why, change, msg] of [
    ['no such machine', (c) => ({ other: c.box }), /no machine "box" in the local config/],
    ['not a JOBQ_ name', (c) => ((c.box.env.PATH = '/x'), c), /env PATH: only JOBQ_\* names/],
    ['a quote in a value', (c) => ((c.box.env.JOBQ_URL = "http://x'; rm -rf ~; '"), c), /env JOBQ_URL: a plain value/],
    ['a $ in a value', (c) => ((c.box.env.JOBQ_URL = 'http://$(id)'), c), /env JOBQ_URL: a plain value/],
    // #87 PR C: lane's own keys say to remove them.
    ['lane', (c) => ((c.box.lane = true), c), /^jobq install: box: lane: lane is gone \(#87\): remove it$/m],
    ['lane\'s keys', (c) => Object.assign(c, { box: { ...c.box, lane: true, holdTokenFrom: '/x/hold-token', state: '/var/lib/jobq', groupUsers: ['ci'] } }), /^jobq install: box: lane, holdTokenFrom, state, groupUsers: lane is gone \(#87\): remove them$/m],
    ['ci with no runner folder', (c) => (delete c.box.env.JOBQ_CI_RUNNER_DIR, c), /ci needs env\.JOBQ_CI_RUNNER_DIR/],
    ['no worker config', (c) => ((c.box.worker = 'examples/nope.json'), c), /no worker config .*nope\.json/],
    ['an unknown os', (c) => ((c.box.os = 'bsd'), c), /os must be linux, mac or windows/],
    ['a memory cap systemd cannot read', (c) => ((c.box.slice.memoryMax = '10 GB\nCPUQuota=infinity'), c), /slice\.memoryMax: a size systemd reads, as 10G/],
  ]) {
    const w = world(t, (dir) => change(box(dir)));
    const r = w.jobq('install', 'box');
    assert.equal(r.code, 2, `${why}: ${r.out}${r.err}`);
    assert.match(r.err, msg, why);
    assert.equal(r.out, '', why);
    assert.deepEqual(w.files(), [], why);
  }
  const w = world(t, box);
  fs.rmSync(`${w.dir}/jobq.local.json`);
  const r = w.jobq('install', 'box');
  assert.equal(r.code, 2);
  assert.match(r.err, /jobq\.local\.json: not found \(copy examples\/jobq\.local\.json there/);
  assert.equal(w.jobq('install').code, 2);
  assert.equal(w.jobq('install', '--now', 'box').code, 2);
});

test('linux: install puts each piece in place, again is the same, and uninstall takes away only those', { skip: !LINUX && 'Linux: the steps run in bash with coreutils' }, async (t) => {
  const w = world(t, box);
  fs.mkdirSync(`${w.root}/etc/jobq`, { recursive: true });
  fs.writeFileSync(`${w.root}/etc/jobq/job-env.sh`, '# ours, not install\'s\n');
  for (const round of [1, 2]) {
    const r = w.jobq('install', 'box');
    assert.equal(r.code, 0, `round ${round}: ${r.out}${r.err}`);
    assert.match(r.out, /box: installed\n$/);
  }
  // The CI hooks' settings (#87 PR C: nothing of lane's is left in them).
  const env = spawnSync('bash', ['-c', `. ${w.root}/etc/jobq/env && echo "$JOBQ_URL|$JOBQ_CI_RUNNER_DIR|${'$'}{JOBQ_STATE-none}|${'$'}{JOBQ_GROUP-none}"`], { encoding: 'utf8' }).stdout;
  assert.equal(env, 'http://queue-host:8800|/home/ci/actions-runner|none|none\n');
  const mode = (p) => (fs.statSync(`${w.root}/${p}`).mode & 0o7777).toString(8);
  assert.equal(mode('etc/jobq/env'), '644');
  assert.deepEqual(fs.readdirSync(`${w.root}/usr/local/libexec/jobq`).sort(), ['jobq-ci-done.sh', 'jobq-ci-hold.sh', 'jobq-ci-start.sh']);
  assert.equal(fs.existsSync(`${w.root}/var`), false);
  for (const h of ['jobq-ci-start.sh', 'jobq-ci-done.sh', 'jobq-ci-hold.sh']) {
    assert.equal(mode(`usr/local/libexec/jobq/${h}`), '755', h);
    assert.equal(fs.readFileSync(`${w.root}/usr/local/libexec/jobq/${h}`, 'utf8'), fs.readFileSync(path.join(REPO, 'ci', h), 'utf8'), h);
  }
  const unit = fs.readFileSync(`${w.root}/${home}/.config/systemd/user/jobq-worker.service`, 'utf8');
  assert.match(unit, new RegExp(`^ExecStart=${process.execPath} --no-warnings ${REPO.replace(/\/$/, '')}/worker\\.mjs ${REPO.replace(/\/$/, '')}/examples/worker-linux\\.json$`, 'm'));
  assert.match(unit, /^Description=jobq worker \(box\)/m);
  assert.doesNotMatch(unit, /@\w+@/);
  assert.match(fs.readFileSync(`${w.root}/${home}/.config/systemd/user/jobq.slice`, 'utf8'), /^CPUQuota=1400%$/m);
  assert.doesNotMatch(fs.readFileSync(`${w.root}/${home}/.config/systemd/user/jobq.slice`, 'utf8'), /^Memory/m); // no memoryMax: no memory cap

  const u = w.jobq('uninstall', 'box');
  assert.equal(u.code, 0, u.out + u.err);
  // Ours (job-env.sh) stays, with the folders that hold it; nothing else.
  assert.deepEqual(w.files(), ['etc', 'etc/jobq', 'etc/jobq/job-env.sh', home.split('/')[0], ...ancestors(home).slice(1), `${home}/.config`, `${home}/.config/systemd`, `${home}/.config/systemd/user`, 'usr', 'usr/local', 'usr/local/libexec'].sort());
  assert.equal(w.jobq('uninstall', 'box').code, 0); // again: nothing left to take, no failure
});
const ancestors = (p) => p.split('/').map((_, i, a) => a.slice(0, i + 1).join('/'));

// #99: a machine someone also uses (a PC) caps all of jobq's runs together, CPU and memory, in the
// slice every run's scope is in: MemoryMax with no swap, so a run never gets more than that at all.
test('linux: a slice with memoryMax caps the runs\' memory too, with no swap (#99)', { skip: !LINUX && 'Linux' }, async (t) => {
  const w = world(t, (dir) => ({ pc: { ...box(dir).box, slice: { cpuQuota: '400%', memoryMax: '10G' } } }));
  const r = w.jobq('install', 'pc');
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /jobq\.slice: the scopes' budget \(CPUQuota 400%, MemoryMax 10G, no swap\)$/m);
  const unit = fs.readFileSync(`${w.root}/${home}/.config/systemd/user/jobq.slice`, 'utf8');
  assert.deepEqual(unit.split('\n').filter((l) => /^(CPU|Memory)/.test(l)), ['CPUQuota=400%', 'MemoryMax=10G', 'MemorySwapMax=0']);
});

test('linux: a machine with no service or ci gets only its worker unit and the env file', { skip: !LINUX && 'Linux' }, async (t) => {
  const w = world(t, { pad: { os: 'linux', worker: 'examples/worker-linux.json', env: { JOBQ_URL: 'http://q:8800' } } });
  const r = w.jobq('install', 'pad');
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(w.files().filter((f) => fs.statSync(`${w.root}/${f}`).isFile()), [`${home}/.config/systemd/user/jobq-worker.service`, 'etc/jobq/env'].sort());
});

test('mac: install writes the LaunchAgent, uninstall takes it away', { skip: process.platform === 'win32' && 'bash paths' }, async (t) => {
  const w = world(t, { mini: { os: 'mac', worker: 'examples/worker-mac.json', service: true } });
  assert.equal(w.jobq('install', 'mini').code, 0);
  const plist = fs.readFileSync(`${w.root}/${home}/Library/LaunchAgents/com.jobq.worker.plist`, 'utf8');
  assert.match(plist, new RegExp(`<string>${REPO.replace(/\/$/, '')}/examples/worker-mac\\.json</string>`));
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  // #91: stopping the worker signals the worker only; its jobs (sessions of their own) go on.
  assert.match(plist, /<key>AbandonProcessGroup<\/key><true\/>/);
  // #169: launchd's default (Standard) lets macOS coalesce a job's timers: a 5 ms sleep took ~44 ms. Interactive = an app's limits, none.
  assert.match(plist, /<key>ProcessType<\/key><string>Interactive<\/string>/);
  // launchd starts it with a bare PATH: node's own folder first, so the worker and its jobs find node.
  assert.match(plist, new RegExp(`<key>PATH</key><string>${path.dirname(process.execPath).replace(/\\/g, '/')}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>`));
  assert.doesNotMatch(plist, /@\w+@/);
  assert.equal(w.jobq('uninstall', 'mini').code, 0);
  assert.equal(fs.existsSync(`${w.root}/${home}/Library/LaunchAgents/com.jobq.worker.plist`), false);
});

test('mac: a PATH in the local config is the worker\'s, XML-escaped', { skip: process.platform === 'win32' && 'bash paths' }, async (t) => {
  const w = world(t, { mini: { os: 'mac', worker: 'examples/worker-mac.json', path: '/opt/a&b/bin:/usr/bin' } });
  assert.equal(w.jobq('install', 'mini').code, 0);
  assert.match(fs.readFileSync(`${w.root}/${home}/Library/LaunchAgents/com.jobq.worker.plist`, 'utf8'), /<key>PATH<\/key><string>\/opt\/a&amp;b\/bin:\/usr\/bin<\/string>/);
});

// #321: one Mac as server and worker: the server a LaunchAgent of its own beside the worker's, with
// its settings, started first (the worker's first beat finds it), and taken away by uninstall.
test('mac: a server entry gets its own LaunchAgent with its settings, started before the worker; uninstall takes both away (#321)', { skip: process.platform === 'win32' && 'bash paths' }, async (t) => {
  const w = world(t, { mbp: { os: 'mac', server: { data: '/Users/me/.jobq/data', config: 'local/config.json', listen: '127.0.0.1:8800' }, worker: 'examples/worker-mac.json', service: true } });
  const dry = w.jobq('install', 'mbp', '--dry-run');
  assert.equal(dry.code, 0, dry.err);
  const at = (re) => dry.out.split('\n').findIndex((l) => re.test(l));
  assert.ok(at(/com\.jobq\.server\.plist$/) >= 0 && at(/com\.jobq\.server\.plist$/) < at(/com\.jobq\.worker\.plist$/), dry.out);
  assert.equal(w.jobq('install', 'mbp').code, 0);
  const plist = fs.readFileSync(`${w.root}/${home}/Library/LaunchAgents/com.jobq.server.plist`, 'utf8');
  assert.match(plist, /<key>Label<\/key><string>com\.jobq\.server<\/string>/);
  assert.match(plist, new RegExp(`<string>${REPO.replace(/\/$/, '')}/server\\.mjs</string>`));
  assert.match(plist, /<string>--no-warnings=ExperimentalWarning<\/string>/);
  assert.match(plist, /<key>JOBQ_DATA<\/key><string>\/Users\/me\/\.jobq\/data<\/string>/);
  assert.match(plist, new RegExp(`<key>JOBQ_CONFIG</key><string>${REPO.replace(/\/$/, '')}/local/config\\.json</string>`));
  assert.match(plist, /<key>JOBQ_LISTEN<\/key><string>127\.0\.0\.1:8800<\/string>/);
  assert.match(plist, /<key>StandardOutPath<\/key><string>\/Users\/me\/\.jobq\/data\/server\.log<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.doesNotMatch(plist, /@\w+@/);
  assert.ok(fs.existsSync(`${w.root}/${home}/Library/LaunchAgents/com.jobq.worker.plist`));
  assert.equal(w.jobq('uninstall', 'mbp').code, 0);
  assert.equal(fs.existsSync(`${w.root}/${home}/Library/LaunchAgents/com.jobq.server.plist`), false);
  // A server alone (no worker) is a machine too; a server with a setting missing is refused.
  assert.equal(world(t, { s: { os: 'mac', server: { data: '/d', config: 'local/config.json', listen: '127.0.0.1:8800' } } }).jobq('install', 's').code, 0);
  const bad = world(t, { s: { os: 'mac', server: { data: '/d', config: 'local/config.json' } } }).jobq('install', 's');
  assert.equal(bad.code, 2);
  assert.match(bad.err, /s: server: JOBQ_LISTEN must be set/);
  // Neither is no machine.
  const none = world(t, { e: { os: 'mac', service: true } }).jobq('install', 'e');
  assert.equal(none.code, 2);
  assert.match(none.err, /e: a mac machine needs server or worker/);
});

test('windows: the server\'s and the worker\'s cmd loops, CRLF, with the server\'s settings', { skip: process.platform === 'win32' && 'bash paths' }, async (t) => {
  const w = world(t, { win: { os: 'windows', dir: 'C:/jobq', server: { data: 'C:/jobq/data', config: 'local/config.json', listen: '127.0.0.1:8800' }, worker: 'examples/worker-windows.json' } });
  const r = w.jobq('install', 'win');
  assert.equal(r.code, 0, r.out + r.err);
  const server = fs.readFileSync(`${w.root}/C/jobq/jobq-server.cmd`, 'utf8');
  assert.match(server, /\r\nset "JOBQ_DATA=C:\/jobq\/data"\r\nset "JOBQ_CONFIG=.*local[\\/]config\.json"\r\nset "JOBQ_LISTEN=127\.0\.0\.1:8800"\r\n:loop\r\n/);
  assert.match(server, /--no-warnings=ExperimentalWarning server\.mjs >> "C:\\jobq\\data\\server\.log" 2>&1\r\n/);
  assert.doesNotMatch(server.replace(/\r\n/g, ''), /\n/);
  assert.match(fs.readFileSync(`${w.root}/C/jobq/jobq-worker.cmd`, 'utf8'), /worker\.mjs ".*examples[\\/]worker-windows\.json" >> /);
  assert.equal(w.jobq('uninstall', 'win').code, 0);
  assert.deepEqual(w.files(), ['C']);
  const bad = world(t, { win: { os: 'windows', server: { data: 'C:/%TEMP%', config: 'local/config.json', listen: '127.0.0.1:8800' } } });
  assert.equal(bad.jobq('install', 'win').code, 2);
});

// #87: the agents' own `jobq`, from any folder, with the machine's server and token, never the caller's.
// A stand-in server records what the command sent: its path and the token header.
async function recorder(t) {
  const http = await import('node:http');
  const seen = [];
  const s = http.createServer((req, res) => { seen.push(`${req.method} ${req.url} ${req.headers['x-jobq-token'] ?? '-'}`); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => s.close());
  return { url: `http://127.0.0.1:${s.address().port}`, seen };
}
const cliBox = (url, dir, cli = {}) => ({ box: { ...box(dir).box, cli: { url, tokenFile: `${dir}/agents-token`, ...cli } } });

test('install --cli puts only the agents\' jobq on their PATH: from any folder it talks to the machine\'s server with the machine\'s token, whatever the caller sets (#87)', { skip: process.platform === 'win32' && 'bash paths' }, async (t) => {
  const q = await recorder(t);
  const w = world(t, (dir) => cliBox(q.url, dir));
  fs.writeFileSync(`${w.dir}/agents-token`, 'the-agents-token-0123\n');
  const r = w.jobq('install', 'box', '--cli');
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /box: installed\n$/);
  const bin = `${w.root}/${home}/.local/bin`;
  assert.deepEqual(w.files().filter((f) => fs.statSync(`${w.root}/${f}`).isFile()), [`${home}/.local/bin/jobq`], 'the command only: no unit, env file or hooks');
  assert.equal((fs.statSync(`${bin}/jobq`).mode & 0o777).toString(8), '755');
  const away = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-away-'));
  t.after(() => fs.rmSync(away, { recursive: true, force: true }));
  fs.writeFileSync(`${away}/wrong-token`, 'not-this-one-0000000\n');
  // Not spawnSync: the stand-in server answers in this process.
  const { execFile } = await import('node:child_process');
  const run = await new Promise((res) => execFile(`${bin}/jobq`, ['cancel', '7'], { cwd: away, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: away, JOBQ_URL: 'http://127.0.0.1:9', JOBQ_TOKEN_FILE: `${away}/wrong-token` } }, (e, stdout, stderr) => res({ status: e ? e.code : 0, stdout, stderr })));
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(q.seen, ['POST /api/jobs/7/cancel the-agents-token-0123']);
  const help = spawnSync(`${bin}/jobq`, ['help'], { cwd: away, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: away } });
  assert.match(help.stdout, /^jobq: one job queue for every machine\./);
  const u = w.jobq('uninstall', 'box', '--cli');
  assert.equal(u.code, 0, u.out + u.err);
  assert.equal(fs.existsSync(`${bin}/jobq`), false);
});

test('install --cli: the server falls back to env.JOBQ_URL, the folder and token file to the config\'s; a full install writes the command too (#87)', { skip: process.platform === 'win32' && 'bash paths' }, async (t) => {
  const w = world(t, (dir) => {
    const c = cliBox(undefined, dir, { bin: `${dir}/agent-bin` });
    delete c.box.cli.url;
    return c;
  });
  fs.writeFileSync(`${w.dir}/agents-token`, 'x\n');
  const dry = w.jobq('install', 'box', '--dry-run');
  assert.match(dry.out, /: the agents' jobq \(server http:\/\/queue-host:8800, token .*agents-token\)$/m);
  assert.equal(w.jobq('install', 'box', '--cli').code, 0);
  const sh = fs.readFileSync(`${w.root}/${w.dir.replace(/^\//, '')}/agent-bin/jobq`, 'utf8');
  assert.match(sh, /^JOBQ_URL='http:\/\/queue-host:8800' JOBQ_TOKEN_FILE='.*\/agents-token' exec '.*' --no-warnings '.*\/jobq\.mjs' "\$@"$/m);
});

test('install --cli refuses a server or token file it cannot write safely, and stops before writing when the token file is not there (#87)', { skip: process.platform === 'win32' && 'bash paths' }, async (t) => {
  for (const [why, cli, msg] of [
    ['a quote in the server', { url: "http://x'; id; '" }, /cli\.url: an http\(s\) address/],
    ['not an address', { url: 'ftp://x' }, /cli\.url: an http\(s\) address/],
    ['a % in the token file', { tokenFile: 'C:/%TEMP%/t' }, /cli\.tokenFile: a plain path/],
    ['a $ in the folder', { bin: '/home/$(id)/bin' }, /cli\.bin: a plain path/],
  ]) {
    const w = world(t, (dir) => cliBox('http://q:8800', dir, cli));
    const r = w.jobq('install', 'box', '--cli');
    assert.equal(r.code, 2, `${why}: ${r.out}${r.err}`);
    assert.match(r.err, msg, why);
    assert.deepEqual(w.files(), [], why);
  }
  const w = world(t, (dir) => cliBox('http://q:8800', dir));
  const r = w.jobq('install', 'box', '--cli');
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out + r.err, /no submit token in .*agents-token: put this machine's there first \(mode 600\); install never writes a token/);
  assert.deepEqual(w.files(), []);
  const none = world(t, box);
  assert.match(none.jobq('install', 'box', '--cli').err, /box: no cli in the local config/);
});

test('windows: install --cli writes jobq (Git Bash) and jobq.cmd (PowerShell, cmd), CRLF, with the server and token file set (#87)', { skip: process.platform === 'win32' && 'bash paths' }, async (t) => {
  const w = world(t, (dir) => ({ win: { os: 'windows', server: { data: 'C:/jobq/data', config: 'local/config.json', listen: '127.0.0.1:8800' }, cli: { tokenFile: `${dir}/agents-token` } } }));
  fs.writeFileSync(`${w.dir}/agents-token`, 'x\n');
  const r = w.jobq('install', 'win', '--cli');
  assert.equal(r.code, 0, r.out + r.err);
  const bin = `${w.root}/${home}/.local/bin`;
  assert.deepEqual(w.files().filter((f) => fs.statSync(`${w.root}/${f}`).isFile()), [`${home}/.local/bin/jobq`, `${home}/.local/bin/jobq.cmd`], 'no server or worker task');
  const cmd = fs.readFileSync(`${bin}/jobq.cmd`, 'utf8');
  assert.doesNotMatch(cmd.replace(/\r\n/g, ''), /\n/);
  assert.match(cmd, /^@echo off\r\n[\s\S]*setlocal\r\nset "JOBQ_URL=http:\/\/127\.0\.0\.1:8800"\r\nset "JOBQ_TOKEN_FILE=[^"]*agents-token"\r\n"[^"]+" --no-warnings "[^"]+jobq\.mjs" %\*\r\nexit \/b %ERRORLEVEL%\r\n$/);
  assert.equal(w.jobq('uninstall', 'win', '--cli').code, 0);
  assert.deepEqual(w.files().filter((f) => fs.statSync(`${w.root}/${f}`).isFile()), []);
});
