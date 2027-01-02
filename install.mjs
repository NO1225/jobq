// jobq install|uninstall <machine> [--dry-run]: one machine's own jobq pieces, from its entry in
// the local config (jobq.local.json beside this file, or JOBQ_LOCAL; git-ignored; see
// examples/jobq.local.json). Each step is printed, then run; --dry-run only prints them.
// Uninstall takes away only what install puts there: the files by name, the folders only if empty.
// Tokens are never written here.
//
// Set JOBQ_ROOT to install under another root (a package build, a test): every system path gets
// it in front, and nothing is started (no systemctl, launchctl or task).
import fs from 'node:fs';
import { sourceWarning } from './vitals.mjs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`; // a bash word
const fill = (file, vars) => fs.readFileSync(path.join(HERE, 'install', file), 'utf8').replace(/@(\w+)@/g, (_, k) => {
  if (!(k in vars)) throw new Error(`${file}: no value for @${k}@`);
  return vars[k];
});

export function loadLocal(file) {
  let all;
  try {
    all = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file}: ${e.code === 'ENOENT' ? 'not found (copy examples/jobq.local.json there and fill it in)' : e.message}`);
  }
  return all;
}

const ENV_NAME = /^JOBQ_[A-Z0-9_]+$/;
const ENV_VALUE = /^[^\n\r'"$`\\]*$/; // a plain value: the file is sourced by bash

// The steps for one machine: [{ say, sh }] (sh: a bash command line; files are written by the
// step itself, from content rendered here).
export function steps(name, m, { uninstall = false, cliOnly = false, root = process.env.JOBQ_ROOT ?? '', home = os.homedir(), node = process.execPath, uid = process.getuid?.() ?? 0 } = {}) {
  if (!m) throw new Error(`no machine "${name}" in the local config`);
  const os_ = m.os;
  if (!['linux', 'mac', 'windows'].includes(os_)) throw new Error(`${name}: os must be linux, mac or windows`);
  const live = !root; // under JOBQ_ROOT nothing is started
  const r = (p) => (root ? path.posix.join(root, p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1')) : p);
  const sudo = uid === 0 || root ? '' : 'sudo ';
  const out = [];
  const step = (say, sh) => out.push({ say, sh });
  const write = (say, dest, content, mode, as = '') => {
    const b64 = Buffer.from(content).toString('base64');
    step(say, `${as}mkdir -p ${q(path.posix.dirname(dest))} && printf %s ${q(b64)} | base64 -d | ${as}tee ${q(dest)} >/dev/null && ${as}chmod ${mode} ${q(dest)}`);
  };
  const rm = (say, files, as = '') => step(say, `${as}rm -f ${files.map(q).join(' ')}`);
  const cli = () => cliSteps(name, m, { home, node, r, uninstall, step, write, rm });
  if (cliOnly) {
    if (!m.cli) throw new Error(`${name}: no cli in the local config`);
    cli();
    return out;
  }
  const worker = m.worker && path.resolve(HERE, m.worker);
  if (worker && !fs.existsSync(worker)) throw new Error(`${name}: no worker config ${worker}`);
  const rmdirs = (dirs, as = '') => step(`remove ${dirs.join(', ')} if empty`, dirs.map((d) => `{ ${as}rmdir ${q(d)} 2>/dev/null || true; }`).join('; '));

  const cfg = worker && !uninstall ? loadLocal(worker) : {};
  if (worker && live && !uninstall) step('install pinned GitHub CLI (SHA-256 verified)',
    `${q(node)} ${q(path.join(HERE, 'install/gh.mjs').replace(/\\/g, '/'))} ${q(worker)}`);
  const warning = sourceWarning(cfg ?? {});
  if (warning && cfg.vitals !== 'mac') throw new Error(name + ': CPU temperature: ' + warning);
  if (os_ === 'linux') {
    const libexec = r('/usr/local/libexec/jobq');
    const user = m.user ?? os.userInfo().username;
    const unitDir = r(path.posix.join(home, '.config/systemd/user'));
    const hooks = m.ci ? ['jobq-ci-start.sh', 'jobq-ci-done.sh', 'jobq-ci-hold.sh'] : [];
    // #87 PR C: lane is gone, and with it its state, hold token and group.
    const retired = ['lane', 'holdTokenFrom', 'state', 'groupUsers'].filter((k) => m[k] !== undefined);
    if (retired.length) throw new Error(`${name}: ${retired.join(', ')}: lane is gone (#87): remove ${retired.length > 1 ? 'them' : 'it'}`);
    const env = { ...m.env };
    for (const [k, v] of Object.entries(env)) {
      if (!ENV_NAME.test(k)) throw new Error(`${name}: env ${k}: only JOBQ_* names`);
      if (!ENV_VALUE.test(String(v))) throw new Error(`${name}: env ${k}: a plain value (no quotes, $, \` or line breaks)`);
    }
    if (m.ci && !env.JOBQ_CI_RUNNER_DIR) throw new Error(`${name}: ci needs env.JOBQ_CI_RUNNER_DIR`);
    if (m.slice?.memoryMax !== undefined && !/^\d+[KMGT]?$/.test(String(m.slice.memoryMax))) throw new Error(`${name}: slice.memoryMax: a size systemd reads, as 10G`);
    if (!uninstall) {
      write(`${r('/etc/jobq/env')}: the settings the CI hooks read`, r('/etc/jobq/env'),
        `# jobq's settings on ${name}, written by jobq install (the CI hooks source it).\n${Object.entries(env).map(([k, v]) => `${k}=${q(v)}`).join('\n')}\n`, 644, sudo);
      if (hooks.length) step(`${libexec}: the CI hooks (${hooks.join(', ')})`, `${sudo}install -d ${q(libexec)} && ${sudo}install -m 755 ${hooks.map((h) => q(path.join(HERE, 'ci', h))).join(' ')} ${q(libexec)}`);
      // #99: memoryMax caps all runs together, with no swap, on a machine someone also uses.
      const mem = m.slice?.memoryMax;
      if (m.slice) write(`${unitDir}/jobq.slice: the scopes' budget (CPUQuota ${m.slice.cpuQuota}${mem ? `, MemoryMax ${mem}, no swap` : ''})`, `${unitDir}/jobq.slice`, fill('systemd/jobq.slice', { CPU_QUOTA: m.slice.cpuQuota, MEMORY: mem ? `MemoryMax=${mem}\nMemorySwapMax=0` : '' }), 644);
      if (worker) {
        write(`${unitDir}/jobq-worker.service`, `${unitDir}/jobq-worker.service`, fill('systemd/jobq-worker.service', { MACHINE: name, NODE: node, JOBQ_DIR: HERE, WORKER_CONFIG: worker }), 644);
        if (live) step('systemd: read the units again', 'systemctl --user daemon-reload');
        if (live && m.service && m.linger) step(`linger for ${user}: the user's units run from boot, with no login`, `${sudo}loginctl enable-linger ${q(user)}`);
        if (live && m.service) step('start the worker, and at every boot', 'systemctl --user enable --now jobq-worker.service');
        else if (live) step(`no service (opt-in: "service": true): start the worker by hand: ${node} ${HERE}/worker.mjs ${worker}`, 'true');
      }
    } else {
      if (worker && live) step('stop the worker, and not at boot', 'systemctl --user disable --now jobq-worker.service 2>/dev/null || true');
      rm(`${unitDir}: jobq's units`, [`${unitDir}/jobq-worker.service`, `${unitDir}/jobq.slice`]);
      if (worker && live) step('systemd: read the units again', 'systemctl --user daemon-reload');
      rm(`${libexec}: the CI hooks`, ['jobq-ci-start.sh', 'jobq-ci-done.sh', 'jobq-ci-hold.sh'].map((h) => `${libexec}/${h}`), sudo);
      rm(r('/etc/jobq/env'), [r('/etc/jobq/env')], sudo);
      rmdirs([libexec, r('/etc/jobq')], sudo);
      if (m.linger) step(`${user}'s linger stays (loginctl disable-linger once nothing needs it)`, 'true');
    }
  } else if (os_ === 'mac') {
    if (!worker && !m.server) throw new Error(`${name}: a mac machine needs server or worker`);
    const plist = r(path.posix.join(home, 'Library/LaunchAgents/com.jobq.worker.plist'));
    const log = m.log ?? path.posix.join(home, 'Library/Logs/jobq-worker.log');
    const label = 'gui/$(id -u)/com.jobq.worker';
    // launchd gives a bare PATH: node's folder first (the worker and its jobs need node), or the config's.
    const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const PATH = xml(m.path ?? `${path.posix.dirname(node.replace(/\\/g, '/'))}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`);
    // launchctl: bootout returns before the old one is gone; a bootstrap then fails (5: Input/output error).
    const restart = (l, file) => `launchctl bootout ${l} 2>/dev/null; for i in $(seq 1 40); do launchctl print ${l} >/dev/null 2>&1 || break; sleep 0.5; done; launchctl bootstrap gui/$(id -u) ${q(file)}`;
    // #321: one Mac as server and worker: the server's own LaunchAgent, started before the worker
    // (its first beat finds it) and stopped after it.
    const server = () => {
      const splist = r(path.posix.join(home, 'Library/LaunchAgents/com.jobq.server.plist'));
      const slabel = 'gui/$(id -u)/com.jobq.server';
      if (!uninstall) {
        const env = { JOBQ_DATA: m.server.data, JOBQ_CONFIG: m.server.config && path.resolve(HERE, m.server.config).replace(/\\/g, '/'), JOBQ_LISTEN: m.server.listen };
        for (const [k, v] of Object.entries(env)) if (!v) throw new Error(`${name}: server: ${k} must be set`);
        write(splist, splist, fill('launchd/com.jobq.server.plist', { NODE: node, JOBQ_DIR: HERE, PATH, LOG: xml(path.posix.join(env.JOBQ_DATA, 'server.log')), ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, xml(v)])) }), 644);
        if (live && m.service) step('start the server, and at every login', restart(slabel, splist));
        else if (live) step(`no service (opt-in: "service": true): launchctl bootstrap gui/$(id -u) ${splist}`, 'true');
      } else {
        if (live) step('stop the server', `launchctl bootout ${slabel} 2>/dev/null || true`);
        rm(splist, [splist]);
      }
    };
    if (m.server && !uninstall) server();
    if (worker && !uninstall) {
      if (live && cfg.vitals === 'mac') {
        const revision = '34a3381687c0d0b7767c53ce1bd23e78f689026e';
        step('build smctemp for CPU temperature and configure the worker',
          `bash ${q(path.join(HERE, 'install/smctemp.sh'))} ${revision} ${q(node)} ${q(worker)}`);
      }
      write(plist, plist, fill('launchd/com.jobq.worker.plist', { NODE: node, JOBQ_DIR: HERE, WORKER_CONFIG: worker, LOG: log, PATH }), 644);
      if (live && m.service) step('start the worker, and at every login', restart(label, plist));
      else if (live) step(`no service (opt-in: "service": true): launchctl bootstrap gui/$(id -u) ${plist}`, 'true');
    } else if (worker) {
      if (live) step('stop the worker', `launchctl bootout ${label} 2>/dev/null || true`);
      rm(plist, [plist]);
    }
    if (m.server && uninstall) server();
  } else {
    // Windows: logon tasks that start a hidden cmd loop (jobq.vbs → jobq-<what>.cmd), as Git Bash runs them.
    const dir = m.dir ?? path.join(home, 'jobq');
    const tasks = [];
    if (m.server) tasks.push({ what: 'server', task: 'jobq server', script: 'server.mjs', log: path.join(m.server.data, 'server.log'),
      env: { JOBQ_DATA: m.server.data, JOBQ_CONFIG: path.resolve(HERE, m.server.config), JOBQ_LISTEN: m.server.listen } });
    if (worker) tasks.push({ what: 'worker', task: 'jobq worker', script: `worker.mjs "${worker}"`, log: path.join(dir, 'worker.log'), env: {} });
    if (!tasks.length && !m.cli) throw new Error(`${name}: a windows machine needs server, worker or cli`);
    const win = (p) => p.replace(/\//g, '\\');
    if (live && worker && uninstall) {
      step('remove the temperature task', `powershell -NoProfile -Command ${q("Unregister-ScheduledTask -TaskName 'jobq temperature' -Confirm:$false -ErrorAction SilentlyContinue")}`);
    } else if (live && cfg?.vitals === 'windows') {
      step('the "jobq temperature" task (requires Core Temp)',
        `powershell -NoProfile -ExecutionPolicy Bypass -File ${q(win(path.join(HERE, 'install/windows/task.ps1')))} -Name 'jobq temperature' -Cmd ${q(win(path.join(HERE, 'install/windows/temps.ps1')))} -Temps ${q(win(cfg.temps))}${m.service ? ' -Start' : ''}`);
    }
    for (const t of tasks) {
      const cmd = r(path.posix.join(dir.replace(/\\/g, '/'), `jobq-${t.what}.cmd`));
      if (!uninstall) {
        for (const [k, v] of Object.entries(t.env)) if (!v || /["%\r\n]/.test(v)) throw new Error(`${name}: server: ${k} must be set, with no " or %`);
        write(cmd, cmd, fill('windows/jobq.cmd', { WHAT: t.what, JOBQ_DIR: win(HERE), NODE: win(node), SCRIPT: t.script, LOG: win(t.log),
          ENV: Object.entries(t.env).map(([k, v]) => `set "${k}=${v}"\r\n`).join('') }).replace(/\r?\n/g, '\r\n'), 644);
        if (live) step(`the "${t.task}" task (at logon, hidden)`, `powershell -NoProfile -ExecutionPolicy Bypass -File ${q(win(path.join(HERE, 'install/windows/task.ps1')))} -Name ${q(t.task)} -Vbs ${q(win(path.join(HERE, 'install/windows/jobq.vbs')))} -Cmd ${q(win(cmd))}${m.service ? ' -Start' : ''}`);
      } else {
        if (live) step(`remove the "${t.task}" task`, `powershell -NoProfile -Command ${q(`Unregister-ScheduledTask -TaskName '${t.task}' -Confirm:$false -ErrorAction SilentlyContinue`)}`);
        rm(cmd, [cmd]);
      }
    }
    if (uninstall) rmdirs([r(dir)]);
  }
  if (m.cli) cli();
  return out;
}

const fwd = (p) => p.replace(/\\/g, '/');
const PLAIN_PATH = /^[^\n\r'"$`\\%]*$/; // a value in the launcher: bash's single quotes, cmd's set "…"
const ADDRESS = /^https?:\/\/[\w.:[\]-]+\/?$/;

// #87: the agents' own jobq on this machine, from any folder: a launcher in cli.bin (default
// ~/.local/bin, a folder on their PATH) that runs this jobq.mjs with the machine's server (cli.url,
// else env.JOBQ_URL, else the local one) and submit token file (cli.tokenFile, default ~/.jobq-token),
// never the caller's. Install never writes the token: the file must be there first. On Windows a
// jobq.cmd beside it, for PowerShell and cmd (Git Bash takes the other).
function cliSteps(name, m, { home, node, r, uninstall, step, write, rm }) {
  const tilde = (p) => String(p).replace(/^~(?=\/|$)/, fwd(home));
  const c = { url: m.cli.url ?? m.env?.JOBQ_URL ?? 'http://127.0.0.1:8800', tokenFile: tilde(m.cli.tokenFile ?? '~/.jobq-token'), bin: tilde(m.cli.bin ?? '~/.local/bin') };
  if (!ADDRESS.test(c.url)) throw new Error(`${name}: cli.url: an http(s) address, as http://queue-host:8800`);
  for (const k of ['tokenFile', 'bin']) if (!PLAIN_PATH.test(c[k])) throw new Error(`${name}: cli.${k}: a plain path (no quotes, $, %, \` or \\)`);
  const files = [`${c.bin}/jobq`, ...(m.os === 'windows' ? [`${c.bin}/jobq.cmd`] : [])].map(r);
  if (uninstall) return rm(`${files.join(', ')}: the agents' jobq`, files);
  step(`the submit token in ${c.tokenFile} (the machine's: install never writes one)`,
    `[ -s ${q(c.tokenFile)} ] || { echo ${q(`no submit token in ${c.tokenFile}: put this machine's there first (mode 600); install never writes a token`)} >&2; exit 1; }`);
  const mjs = fwd(path.join(HERE, 'jobq.mjs'));
  write(`${files[0]}: the agents' jobq (server ${c.url}, token ${c.tokenFile})`, files[0],
    `#!/bin/sh\n# jobq for this machine's agents (${name}), written by jobq install: the server and the token file\n# are the machine's (its jobq.local.json), never the caller's.\nJOBQ_URL=${q(c.url)} JOBQ_TOKEN_FILE=${q(c.tokenFile)} exec ${q(node)} --no-warnings ${q(mjs)} "$@"\n`, 755);
  const win = (p) => p.replace(/\//g, '\\');
  if (files[1]) write(`${files[1]}: the same for PowerShell and cmd`, files[1], ['@echo off',
    `rem jobq for this machine's agents (${name}), written by jobq install: the server and the token file are the machine's, never the caller's.`,
    'setlocal', `set "JOBQ_URL=${c.url}"`, `set "JOBQ_TOKEN_FILE=${c.tokenFile}"`, `"${win(node)}" --no-warnings "${win(mjs)}" %*`, 'exit /b %ERRORLEVEL%', ''].join('\r\n'), 644);
}

export function main(verb, args) {
  const dry = args.includes('--dry-run');
  const cliOnly = args.includes('--cli');
  const rest = args.filter((a) => a !== '--dry-run' && a !== '--cli');
  if (rest.length !== 1 || rest[0].startsWith('-')) {
    process.stderr.write(`usage: jobq ${verb} <machine> [--cli] [--dry-run]\n`);
    return 2;
  }
  const file = process.env.JOBQ_LOCAL ?? path.join(HERE, 'jobq.local.json');
  let list;
  try {
    list = steps(rest[0], loadLocal(file)[rest[0]], { uninstall: verb === 'uninstall', cliOnly });
  } catch (e) {
    process.stderr.write(`jobq ${verb}: ${e.message}\n`);
    return 2;
  }
  const bash = process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/bash.exe' : 'bash';
  for (const [i, s] of list.entries()) {
    console.log(`${i + 1}. ${s.say}`);
    if (dry) continue;
    const r = spawnSync(bash, ['-c', s.sh], { stdio: 'inherit' });
    if (r.status !== 0) {
      process.stderr.write(`jobq ${verb}: step ${i + 1} failed (exit ${r.status ?? r.error?.code}); the steps after it did not run\n`);
      return 1;
    }
  }
  console.log(dry ? `(dry run: nothing done)` : `${rest[0]}: ${verb === 'install' ? 'installed' : 'uninstalled'}`);
  return 0;
}
