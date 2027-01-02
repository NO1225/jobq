// #257: the mirror's git asks only gh's credential helper for origin, never another (Git Credential
// Manager took 6.8 s of a 14.2 s fetch), and with no gh login it fails at once, saying so.
// The server runs in a child with a profile of its own, no system git config and a stand-in gh, so no
// real gh, credential helper or keyring is reached. The origin is served over HTTP by git http-backend,
// behind Basic auth that takes only the stand-in's value; a decoy helper in the child's own git config
// stands for the machine's (GCM) and writes down that it was asked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { world, sh } from './world.mjs';
import { childEnv } from './profile.mjs';

const posix = (p) => p.replace(/\\/g, '/');
const VALUE = 'stand-in-credential-0123456789'; // never a real one
const GOOD = 'Basic ' + Buffer.from(`x-access-token:${VALUE}`).toString('base64');

// git http-backend as CGI behind Basic auth, over the world's origin.
async function httpOrigin(t, w, env) {
  const srv = http.createServer((req, res) => {
    if (req.headers.authorization !== GOOD) return res.writeHead(401, { 'www-authenticate': 'Basic realm="t"' }).end();
    const u = new URL(req.url, 'http://x');
    const cgi = spawn('git', ['http-backend'], { env: { ...env, GIT_PROJECT_ROOT: posix(path.join(w.dir, 'origins')), GIT_HTTP_EXPORT_ALL: '1', REQUEST_METHOD: req.method, PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1), CONTENT_TYPE: req.headers['content-type'] ?? '', HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '', HTTP_GIT_PROTOCOL: req.headers['git-protocol'] ?? '', REMOTE_USER: 'x-access-token', REMOTE_ADDR: '127.0.0.1' }, stdio: ['pipe', 'pipe', 'ignore'] });
    req.pipe(cgi.stdin);
    let head = Buffer.alloc(0);
    let body = false;
    cgi.stdout.on('data', (d) => {
      if (body) return res.write(d);
      head = Buffer.concat([head, d]);
      const at = head.indexOf('\r\n\r\n');
      if (at < 0) return;
      const headers = Object.fromEntries(head.subarray(0, at).toString().split('\r\n').map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
      const status = Number((headers.status ?? '200').split(' ')[0]);
      delete headers.status;
      res.writeHead(status, headers);
      body = true;
      res.write(head.subarray(at + 4));
    });
    cgi.stdout.on('end', () => res.end());
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  w.ends.push(() => new Promise((r) => (srv.close(r), srv.closeAllConnections())));
  return `http://127.0.0.1:${srv.address().port}/`;
}

// The world's data and config, served by a server in an isolated child; w.api then talks to it.
async function childServer(t, w, { loggedIn = true } = {}) {
  await w.stop();
  w.stop = async () => {}; // the world's own server is closed; the child's goes with the world's ends
  const dir = path.join(w.dir, 'child');
  const env = childEnv(dir);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(env.HOME, { recursive: true });
  const calls = path.join(dir, 'calls');
  const login = path.join(dir, 'logged-in');
  if (loggedIn) fs.writeFileSync(login, '');
  // The stand-in gh: `gh auth git-credential get` answers only while it is logged in; nothing else.
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    `echo "gh $*" >> '${posix(calls)}'`,
    'cat > /dev/null',
    `[ "$1 $2 $3" = "auth git-credential get" ] && [ -e '${posix(login)}' ] || exit 1`,
    `printf 'username=x-access-token\\npassword=${VALUE}\\n'`,
    '',
  ].join('\n'), { mode: 0o755 });
  // The decoy: the machine's own helper, which must not be asked; it answers a wrong login.
  const decoy = path.join(bin, 'decoy-helper');
  fs.writeFileSync(decoy, `#!/bin/sh\necho "decoy $*" >> '${posix(calls)}'\ncat > /dev/null\nprintf 'username=decoy\\npassword=wrong\\n'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(env.HOME, '.gitconfig'), `[credential]\n\thelper = !'${posix(decoy)}'\n`);
  const penv = { ...env, PATH: `${bin}${path.delimiter}${env.PATH}`, GIT_CONFIG_NOSYSTEM: '1' };
  w.config.origin = await httpOrigin(t, w, penv);
  const code = `import(${JSON.stringify(new URL('../server.mjs', import.meta.url).href)}).then(({ createServer }) => {
    const q = createServer({ data: ${JSON.stringify(w.data)}, config: ${JSON.stringify(w.config)}, log: (l) => console.log(l) });
    q.server.listen(0, '127.0.0.1', () => console.log('port ' + q.server.address().port));
  })`;
  const p = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { env: penv, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  const exited = new Promise((r) => p.on('close', r));
  w.ends.push(() => (p.kill(), exited));
  await w.until(() => /^port \d+$/m.test(out), 30_000).catch((e) => assert.fail(`${e.message}\n${out}`));
  w.base = `http://127.0.0.1:${/^port (\d+)$/m.exec(out)[1]}`;
  return { out: () => out, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : ''), login: (on) => (on ? fs.writeFileSync(login, '') : fs.rmSync(login, { force: true })) };
}

// A new commit on origin, as a lane's push makes one.
const pushed = (w, name) => {
  fs.writeFileSync(path.join(w.work, `${name}.txt`), name);
  sh(w.work, 'add', '.');
  sh(w.work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', name);
  sh(w.work, 'push', '-q', w.origin, 'HEAD:refs/heads/main');
  return sh(w.work, 'rev-parse', 'HEAD');
};

test('the mirror clones and fetches from origin with gh\'s login alone, never another helper, and says each trip\'s time (#257)', { timeout: 120_000 }, async (t) => {
  const w = await world(t);
  const c = await childServer(t, w);
  const first = await w.submit();
  assert.equal(first.status, 201, `${first.text}\n${c.calls()}\n${c.out()}`);
  const sha = pushed(w, 'two');
  const r = await w.submit({ sha, key: 'two' });
  assert.deepEqual([r.status, r.json.fetching], [201, true], r.text);
  await w.until(async () => (await w.job(r.json.id)).fetching == null, 60_000).catch((e) => assert.fail(`${e.message}\n${c.calls()}\n${c.out()}`));
  const j = await w.job(r.json.id);
  assert.equal(j.state, 'queued', `${j.state}: ${j.reason}\n${c.calls()}`);
  assert.doesNotMatch(c.calls(), /decoy/, 'the machine\'s own helper was asked');
  assert.ok(c.calls().split('\n').filter((l) => l === 'gh auth git-credential get').length >= 2, `gh's helper for the clone and the fetch:\n${c.calls()}`);
  // Each trip to origin is said with its time, fast or not: the before/after of #257 is read from these.
  assert.match(c.out(), /mirror t\/repo: clone took \d+\.\d s \(exit 0\)/);
  assert.match(c.out(), new RegExp(`mirror t/repo: fetch of ${sha.slice(0, 9)} took \\d+\\.\\d s \\(exit 0\\)`));
  // The stand-in's value is nowhere the server writes.
  const state = (await w.api('GET', '/api/state')).text;
  for (const [what, text] of [['its log', c.out()], ['/api/state', state], ['the job', JSON.stringify(j)]]) assert.ok(!text.includes(VALUE), `the credential in ${what}`);
});

test('with no gh login a clone is refused and a fetch ends no-commit at once, saying gh is not logged in (#257)', { timeout: 120_000 }, async (t) => {
  const w = await world(t);
  const c = await childServer(t, w, { loggedIn: false });
  const NOT_IN = /^could not clone t\/repo: gh is not logged in on .+ \(or is not installed\): gh auth login$/;
  const refused = await w.submit();
  assert.equal(refused.status, 502, refused.text);
  assert.match(refused.json.error, NOT_IN);
  c.login(true);
  assert.equal((await w.submit()).status, 201);
  c.login(false);
  const sha = pushed(w, 'two');
  const t0 = Date.now();
  const id = (await w.submit({ sha, key: 'two' })).json.id;
  await w.until(async () => (await w.job(id)).state === 'no-commit', 30_000).catch((e) => assert.fail(`${e.message}\n${c.calls()}\n${c.out()}`));
  assert.ok(Date.now() - t0 < 30_000);
  const j = await w.job(id);
  assert.equal(j.exit, 75);
  assert.match(j.reason, /^gh is not logged in on .+ \(or is not installed\): gh auth login$/);
  assert.doesNotMatch(c.calls(), /decoy/);
});
