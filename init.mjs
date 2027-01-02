// jobq init <machine> [--listen host:port] [--budget N] [--dry-run] (#321): one Mac as its own
// server and worker, the agents' jobq on it too (a work laptop, say). It writes only that
// machine's own files, never over one that is there:
//   - its entry in the local config (JOBQ_LOCAL, else jobq.local.json beside this file), and beside
//     that file local/config.json (the server's: this one machine, its tokens' names) and
//     local/workers/<machine>.json (the worker's);
//   - in its home, .jobq/: the server's data folder (0700) with tokens.json, and the worker's and the
//     agents' token files, new random values, each 0600. A token is never printed.
// Then `jobq install <machine>` starts the server and the worker and puts the agents' jobq on PATH.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MACHINE_NAME, MACHINE_NAME_TEXT } from './machinename.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fwd = (p) => p.replace(/\\/g, '/');
const LISTEN = /^[\w.-]+:\d{1,5}$/;

// Cores for jobs: its performance cores (the efficiency ones keep a Mac usable), one left for
// the person using it.
function defaultBudget() {
  const sysctl = (k) => Number(spawnSync('sysctl', ['-n', k], { encoding: 'utf8' }).stdout?.trim());
  const cores = sysctl('hw.perflevel0.physicalcpu') || sysctl('hw.physicalcpu');
  return Math.max(1, (cores || 2) - 1);
}

export function main(args) {
  const say = (m) => (process.stderr.write(`jobq init: ${m}\n`), 2);
  const opt = (k) => { const i = args.indexOf(k); return i === -1 ? undefined : args[i + 1]; };
  const dry = args.includes('--dry-run');
  const rest = args.filter((a, i) => a !== '--dry-run' && !['--listen', '--budget'].includes(a) && !['--listen', '--budget'].includes(args[i - 1]));
  if (rest.length !== 1 || rest[0].startsWith('-')) return process.stderr.write('usage: jobq init <machine> [--listen host:port] [--budget N] [--dry-run]\n'), 2;
  const name = rest[0];
  if (!MACHINE_NAME.test(name)) return say(`${name}: a machine name: ${MACHINE_NAME_TEXT}`);
  const listen = opt('--listen') ?? '127.0.0.1:8800';
  if (!LISTEN.test(listen)) return say(`--listen: host:port, as 127.0.0.1:8800`);
  const budget = opt('--budget') === undefined ? defaultBudget() : Number(opt('--budget'));
  if (!Number.isInteger(budget) || budget < 1) return say(`--budget: a whole number of cores, 1 or more`);
  // install starts a server on a Mac or Windows only (Linux has no server unit), and Windows has its own.
  if (process.platform !== 'darwin') return say('a Mac only: jobq install starts no server elsewhere');

  const localFile = fwd(path.resolve(process.env.JOBQ_LOCAL ?? path.join(HERE, 'jobq.local.json')));
  const cfgDir = `${path.posix.dirname(localFile)}/local`;
  const home = fwd(os.homedir());
  const jq = `${home}/.jobq`;
  const url = `http://${listen}`;
  const files = {
    config: `${cfgDir}/config.json`,
    worker: `${cfgDir}/workers/${name}.json`,
    tokens: `${jq}/data/tokens.json`,
    workerToken: `${jq}/worker-token`,
    agentsToken: `${jq}/agents-token`,
  };
  let local = {};
  if (fs.existsSync(localFile)) {
    try { local = JSON.parse(fs.readFileSync(localFile, 'utf8')); } catch (e) { return say(`${localFile}: ${e.message}`); }
    if (local[name]) return say(`${name} is in ${localFile} already`);
  }
  for (const f of Object.values(files)) if (fs.existsSync(f)) return say(`${f} is there already: init sets up one machine from nothing`);

  const bash = ['/opt/homebrew/bin/bash', '/usr/local/bin/bash'].find((b) => fs.existsSync(b));
  const entry = { os: 'mac', server: { data: `${jq}/data`, config: files.config, listen }, worker: files.worker, service: true, cli: { url, tokenFile: files.agentsToken } };
  const config = { tokens: [{ name: 'agents', role: 'submit' }, { name, role: 'worker', machine: name }], machines: [{ name, os: 'mac', budget, browserMax: 1 }] };
  const worker = { machine: name, url, tokenFile: files.workerToken, home: `${jq}/worker`, runner: 'plain', ...(bash && { bash }), tmp: `${jq}/tmp`, vitals: 'mac', yieldToUser: true };
  const plan = [
    [`${localFile}: ${name}'s entry (server on ${listen}, worker, the agents' jobq)`],
    [`${files.config}: the server's config, ${name} alone (${budget} cores)`],
    [`${files.worker}: the worker's config`],
    [`${files.tokens}, ${files.workerToken}, ${files.agentsToken}: new tokens, each 0600`],
  ];
  for (const [i, [s]] of plan.entries()) console.log(`${i + 1}. ${s}`);
  if (dry) return console.log('(dry run: nothing done)'), 0;

  const json = (f, v, mode = 0o644) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`, { mode, flag: 'wx' }); };
  const secret = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f, v, { mode: 0o600, flag: 'wx' }); fs.chmodSync(f, 0o600); };
  const tokens = { agents: crypto.randomBytes(32).toString('hex'), [name]: crypto.randomBytes(32).toString('hex') };
  fs.mkdirSync(`${jq}/data`, { recursive: true, mode: 0o700 });
  fs.chmodSync(`${jq}/data`, 0o700);
  secret(files.tokens, JSON.stringify(tokens));
  secret(files.workerToken, tokens[name]);
  secret(files.agentsToken, tokens.agents);
  json(files.config, config);
  json(files.worker, worker);
  const tmp = `${localFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ...local, [name]: entry }, null, 2)}\n`);
  fs.renameSync(tmp, localFile);
  console.log(`${name}: set up; then: jobq install ${name}`);
  return 0;
}
