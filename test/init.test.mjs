// jobq init <name> (#321): one machine as its own server and worker (a work laptop, say). It
// writes the machine's local files only (the git-ignored local folder beside the local config, and
// its home's .jobq), never anything naming the machine in the repo, and never over a file that is there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { childEnv } from './profile.mjs';
import { loadConfig } from '../server.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const fwd = (p) => p.replace(/\\/g, '/');

function world(t) {
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-init-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = childEnv(dir);
  const home = fwd(env.HOME);
  const local = `${dir}/cfg/jobq.local.json`;
  fs.mkdirSync(path.dirname(local));
  const jobq = (...args) => {
    const r = spawnSync(process.execPath, [path.join(REPO, 'jobq.mjs'), ...args], { env: { ...env, JOBQ_LOCAL: local }, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  return { dir, home, local, jobq, json };
}

test('jobq init: one machine\'s server, worker and agents\' jobq, its tokens 0600 and never in the repo (#321)', { skip: process.platform !== 'darwin' && 'a Mac: install starts a server on a Mac (or Windows) only' }, async (t) => {
  const w = world(t);
  const dry = w.jobq('init', 'mbp', '--budget', '7', '--dry-run');
  assert.equal(dry.code, 0, dry.err);
  assert.equal(fs.existsSync(w.local), false, 'a dry run writes nothing');
  const r = w.jobq('init', 'mbp', '--budget', '7');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /then: jobq install mbp/);
  const cfgDir = `${w.dir}/cfg/local`;
  // The machine's entry: server (data in its home, local only), worker, service, the agents' jobq.
  const entry = w.json(w.local).mbp;
  const osName = 'mac';
  assert.deepEqual(entry, {
    os: osName,
    server: { data: `${w.home}/.jobq/data`, config: `${cfgDir}/config.json`, listen: '127.0.0.1:8800' },
    worker: `${cfgDir}/workers/mbp.json`,
    service: true,
    cli: { url: 'http://127.0.0.1:8800', tokenFile: `${w.home}/.jobq/agents-token` },
  });
  // The server's config: this one machine, its budget, and a token name for it and the agents.
  const cfg = w.json(`${cfgDir}/config.json`);
  assert.deepEqual(cfg.machines, [{ name: 'mbp', os: osName, budget: 7, browserMax: 1 }]);
  assert.deepEqual(cfg.tokens, [{ name: 'agents', role: 'submit' }, { name: 'mbp', role: 'worker', machine: 'mbp' }]);
  // The server takes it as it is, and install takes the entry (the server's LaunchAgent first).
  assert.doesNotThrow(() => loadConfig(`${cfgDir}/config.json`));
  const inst = w.jobq('install', 'mbp', '--dry-run');
  assert.equal(inst.code, 0, inst.err);
  assert.match(inst.out, /com\.jobq\.server\.plist[\s\S]*com\.jobq\.worker\.plist/);
  // The worker's: the local server, its token file, its folders in the home.
  const wk = w.json(`${cfgDir}/workers/mbp.json`);
  assert.deepEqual([wk.machine, wk.url, wk.tokenFile, wk.home, wk.tmp, wk.runner], ['mbp', 'http://127.0.0.1:8800', `${w.home}/.jobq/worker-token`, `${w.home}/.jobq/worker`, `${w.home}/.jobq/tmp`, 'plain']);
  // Its user comes first: runs at background QoS and nice 10 (off on a machine that only runs jobs).
  assert.equal(wk.yieldToUser, true);
  // Tokens: new values, the server's file and each user's own, all 0600; the data folder 0700.
  const tokens = w.json(`${w.home}/.jobq/data/tokens.json`);
  assert.deepEqual(Object.keys(tokens).sort(), ['agents', 'mbp']);
  assert.notEqual(tokens.agents, tokens.mbp);
  for (const v of Object.values(tokens)) assert.match(v, /^[0-9a-f]{64}$/);
  assert.equal(fs.readFileSync(`${w.home}/.jobq/worker-token`, 'utf8'), tokens.mbp);
  assert.equal(fs.readFileSync(`${w.home}/.jobq/agents-token`, 'utf8'), tokens.agents);
  for (const f of ['data/tokens.json', 'worker-token', 'agents-token']) assert.equal(fs.statSync(`${w.home}/.jobq/${f}`).mode & 0o777, 0o600, f);
  assert.equal(fs.statSync(`${w.home}/.jobq/data`).mode & 0o777, 0o700);
  // Never a token in what it printed; never over what is there.
  for (const v of Object.values(tokens)) assert.ok(!r.out.includes(v) && !r.err.includes(v), 'a token printed');
  const again = w.jobq('init', 'mbp', '--budget', '7');
  assert.equal(again.code, 2);
  assert.match(again.err, /mbp is in .*jobq\.local\.json already/);
  const other = w.jobq('init', 'mini', '--budget', '7');
  assert.equal(other.code, 2);
  assert.match(other.err, /config\.json is there already: init sets up one machine from nothing/);
  assert.equal(w.json(`${w.home}/.jobq/data/tokens.json`).mbp, tokens.mbp, 'tokens untouched');
});

test('jobq init: its budget is the machine\'s, a name and a listen address are checked (#321)', { skip: process.platform !== 'darwin' && 'a Mac: install starts a server on a Mac (or Windows) only' }, async (t) => {
  const w = world(t);
  assert.equal(w.jobq('init', 'mbp', '--listen', '127.0.0.1:8900', '--dry-run').code, 0);
  const r = w.jobq('init', 'mbp', '--listen', '127.0.0.1:8900');
  assert.equal(r.code, 0, r.err);
  const budget = w.json(`${w.dir}/cfg/local/config.json`).machines[0].budget;
  assert.ok(Number.isInteger(budget) && budget >= 1 && budget < os.availableParallelism() + 1, String(budget));
  assert.deepEqual(w.json(w.local).mbp.server.listen, '127.0.0.1:8900');
  assert.equal(w.json(`${w.dir}/cfg/local/workers/mbp.json`).url, 'http://127.0.0.1:8900');
  for (const [args, re] of [[['init', 'my mac'], /a machine name: lowercase letters, digits and -, at most 30/], [['init', 'MBP'], /a machine name: lowercase/], [['init', 'x', '--listen', 'nowhere'], /--listen: host:port/], [['init', 'x', '--budget', '0'], /--budget: a whole number of cores, 1 or more/], [['init'], /usage: jobq init <machine>/]]) {
    const b = world(t).jobq(...args);
    assert.equal(b.code, 2, args.join(' '));
    assert.match(b.err, re);
  }
});

test('jobq init: a Mac only, as install starts no server on Linux (#321)', { skip: ['darwin', 'win32'].includes(process.platform) && 'a machine whose install starts no server' }, async (t) => {
  const w = world(t);
  const r = w.jobq('init', 'mbp', '--budget', '7');
  assert.equal(r.code, 2);
  assert.match(r.err, /a Mac only: jobq install starts no server elsewhere/);
  assert.equal(fs.existsSync(w.local), false);
  assert.equal(fs.existsSync(`${w.home}/.jobq`), false);
});
