// Only a small state and (during device login) its public challenge cross the heartbeat.
import path from 'node:path';
import fs from 'node:fs';
import { execFile, spawn } from 'node:child_process';

// gh auth status --json hosts (it exits 0 whatever the state). Only no login or a token GitHub
// rejected (401) is "login"; anything else not read as a success (a network blip, a timeout, gh
// failing, output it cannot read) is unknown: null, and the caller keeps its last state.
export function authState(exit, output) {
  if (exit !== 0) return null;
  let hosts;
  try {
    hosts = JSON.parse(output).hosts;
  } catch {
    return null;
  }
  if (!hosts || typeof hosts !== 'object') return null;
  const h = (hosts['github.com'] ?? []).find(x => x?.active);
  if (!h) return { state: 'login' };
  if (h.state === 'error' && /\b401\b/.test(h.error ?? '')) return { state: 'login' };
  if (h.state !== 'success') return null;
  const scopes = typeof h.scopes === 'string' ? h.scopes.split(/,\s*/) : [];
  const login = typeof h.login === 'string' && h.login ? h.login : undefined;
  return { state: !scopes.includes('repo') ? 'repo' : scopes.includes('workflow') ? 'ok' : 'workflow', login };
}
// Every state a worker reports; anything else reads as missing (server.mjs githubOf).
export const GITHUB_STATES = ['ok', 'workflow', 'missing', 'repo', 'pending', 'checking', 'login'];
// The reported states a device login can fix: the page offers it, the server accepts and sends it.
export const LOGIN_STATES = ['login', 'repo', 'workflow'];
// The worker's login stays in its own gh config on every OS, never the OS keyring (Credential Manager,
// Keychain, a secret service), which a plain job's gh finds even with an empty config of its own (#100).
export const loginArgs = () => ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web',
  '--scopes', 'workflow,read:org', '--insecure-storage'];
export const deviceCode = text => text.match(/one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})\b/i)?.[1].toUpperCase();

const fetched = async (cfg) => (await import('./install/gh.mjs')).installFor(cfg);

export function github(cfg, { install = fetched, say = console.log } = {}) {
  const dir = path.join(cfg.home, 'tools/bin');
  const binary = path.join(dir, process.platform === 'win32' ? 'gh.exe' : 'gh');
  const linux = path.join(cfg.home, 'tools/linux/gh');
  const env = { ...process.env, GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', PATH: dir + path.delimiter + process.env.PATH };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  const invoke = (args, onCode) => new Promise(resolve => {
    const p = execFile(binary, args, { env, windowsHide: true, timeout: onCode ? 900_000 : 20_000 }, (err, out, stderr) =>
      resolve({ code: err?.code ?? (err ? 1 : 0), out, stderr }));
    p.stdin.on('error', () => {});
    p.stdin.end();
    if (onCode) {
      let tail = '';
      const scan = chunk => {
        tail = (tail + chunk).slice(-1024);
        const code = deviceCode(tail);
        if (code) onCode(code);
      };
      p.stdout.on('data', scan);
      p.stderr.on('data', scan);
    }
  });
  // What a plain job's gh finds with an empty config of its own (#100 item 4): a login there can only
  // be the OS keyring's. Its exit code only; what gh prints (a token) is never read. A docker job's gh
  // cannot reach the keyring, so a docker machine never asks.
  const empty = path.join(cfg.home, 'tools', 'no-gh');
  const keyring = () => new Promise(resolve => {
    fs.mkdirSync(empty, { recursive: true });
    const p = spawn(binary, ['auth', 'token', '--hostname', 'github.com'], { env: { ...env, GH_CONFIG_DIR: empty }, stdio: 'ignore', windowsHide: true, timeout: 20_000 });
    p.on('error', () => resolve(false));
    p.on('close', code => resolve(code === 0));
  });
  let state = { state: 'checking' }, user, checking = false, login = false; // user: the login name, for a run's gh config
  async function check() {
    if (checking || login) return;
    checking = true;
    try {
      // A home that changed has none of its tools, and without gh no push job comes here (30 December:
      // a Mac's data moved, its gh did not, and its tile was red for 13 hours).
      if (!fs.existsSync(binary) || (cfg.runner === 'docker' && !fs.existsSync(linux))) {
        try {
          await install(cfg);
          say(`${new Date().toISOString()} gh was not in ${dir}: installed`);
        } catch (e) {
          if (state.state !== 'missing') say(`${new Date().toISOString()} gh is not in ${dir}, and could not be installed: ${e.message}`);
        }
      }
      const r = await invoke(['auth', 'status', '--active', '--hostname', 'github.com', '--json', 'hosts']);
      if (login) return;
      if (typeof r.code === 'string' || (cfg.runner === 'docker' && !fs.existsSync(linux))) state = { state: 'missing' };
      else {
        const s = authState(r.code, r.out);
        const k = s && cfg.runner !== 'docker' && (await keyring());
        if (s && !login) [state, user] = [{ state: s.state, ...(k ? { keyring: true } : {}) }, s.login]; // null (unknown): the last state stays
      }
    } finally { checking = false; }
  }
  void check();
  setInterval(check, 180_000).unref();
  return {
    dir, linux, status: () => state,
    async login() {
      if (login || state.state === 'ok') return;
      login = true;
      state = { state: 'pending' };
      try {
        const r = await invoke(loginArgs(), code => { state = { state: 'pending', code }; });
        if (r.code === 0) await invoke(['auth', 'setup-git', '--hostname', 'github.com']);
      } finally {
        login = false;
        await check();
      }
    },
    // The token and its login name, for a push job's own gh config.
    async credential() {
      const r = await invoke(['auth', 'token', '--hostname', 'github.com']);
      if (r.code !== 0 || !r.out.trim() || !user) throw new Error('GitHub login unavailable');
      return { token: r.out.trim(), login: user };
    },
  };
}
