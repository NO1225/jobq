// ownonly.mjs: the one helper that makes the worker's home and token, and the server's data, this
// user's alone (#119, #130, #141).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ownOnly, ownOnlyRefusal } from '../ownonly.mjs';
import { childEnv } from './profile.mjs';
import { ME, aclSids, aclRules } from './acl.mjs';

const WIN = process.platform === 'win32';
const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-own-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return d;
};

// The refusal is one line with the tool's answer whole, however the tool broke its lines (icacls
// put a line break before "Access is denied" on one run).
// On Linux and macOS there is no SYSTEM to name.
test('ownOnlyRefusal: one line, the tool\'s answer joined', () => {
  const said = ownOnlyRefusal('E:/w/home/runs', 'powershell', 5, 'E:/w/home/runs: Access\r\nis denied.\r\nSuccessfully processed 0 files; Failed processing 1 files\r\n', true);
  assert.equal(said, "E:/w/home/runs: cannot make it this user's and SYSTEM's alone (powershell 5: E:/w/home/runs: Access is denied. Successfully processed 0 files; Failed processing 1 files)");
  assert.equal(ownOnlyRefusal(['/d', '/d/f'], 'chmod', 'EPERM', "EPERM: operation not permitted, chmod '/d'", false), "/d, /d/f: cannot make them this user's alone (chmod EPERM: EPERM: operation not permitted, chmod '/d')");
});

// A path it cannot make its own (here: one that is not there) is refused with that line, on every OS.
test('ownOnly refuses a path it cannot make this user\'s alone, in one line with the tool\'s answer', { timeout: 60_000 }, async (t) => {
  const dir = tmp(t);
  const there = path.join(dir, 'there');
  fs.mkdirSync(there);
  const gone = path.join(dir, 'gone');
  await assert.rejects(ownOnly(there, gone), (e) => {
    const said = e.message;
    assert.ok(said.startsWith(`${there}, ${gone}: cannot make them this user's ${WIN ? "and SYSTEM's " : ''}alone (${WIN ? 'powershell 1' : 'chmod ENOENT'}: `), said);
    assert.doesNotMatch(said, /\n/);
    return true;
  });
});
// Windows: what ownOnly leaves is exactly two rules, this user's and SYSTEM's: full control, passed to
// everything under a folder as it is (no NoPropagateInherit, no InheritOnly), not inherited, protected.
const exactlyTwo = (p) => {
  const a = aclRules(p);
  assert.equal(a.protected, true, p);
  assert.deepEqual(a.rules.map((r) => r.sid).sort(), [ME, 'S-1-5-18'].sort(), p);
  for (const r of a.rules) assert.deepEqual([r.rights, r.inherit, r.propagate, r.inherited], ['FullControl', 'ContainerInherit, ObjectInherit', 'None', false], `${p}: ${JSON.stringify(r)}`);
};
const grant = (p, ...rules) => execFileSync('icacls', [p, '/inheritance:r', '/grant:r', ...rules]);

// #140 item 4: a folder already protected, with the two rules and one more, is not "kept".
test('Windows: ownOnly takes an extra grant off a folder that is protected already (#140)', { timeout: 60_000, skip: !WIN && 'POSIX modes' }, async (t) => {
  const d = path.join(tmp(t), "it's here"); // a quote in the name: the read-back takes any path
  fs.mkdirSync(d);
  grant(d, `*${ME}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)RX');
  assert.ok(aclSids(d).includes('S-1-5-32-545'));
  await ownOnly(d);
  exactlyTwo(d);
});

// #140 item 3: the two rules, but not passed down to everything under it: not "kept" either.
test('Windows: ownOnly resets a folder whose two rules stop at its children (#140)', { timeout: 60_000, skip: !WIN && 'POSIX modes' }, async (t) => {
  const d = path.join(tmp(t), 'np');
  fs.mkdirSync(d);
  grant(d, `*${ME}:(OI)(CI)(NP)F`, '*S-1-5-18:(OI)(CI)(NP)F');
  assert.ok(aclRules(d).rules.every((r) => r.propagate === 'NoPropagateInherit'));
  await ownOnly(d);
  exactlyTwo(d);
});

// #153 item 2: a walk cut short (the 300-s limit, a crash) left the folder's own ACL right and some of
// what is under it as it was. A later start read the folder alone and said "kept". The cut walk is
// made by hand: the folder's ACL written alone (SetFileSecurity passes nothing down).
const topOnly = (p) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `
$t = Add-Type -PassThru -Name W -Namespace JobqTest -MemberDefinition '[DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool SetFileSecurity(string f, int info, byte[] sd);'
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
foreach ($s in @([Security.Principal.WindowsIdentity]::GetCurrent().User, (New-Object Security.Principal.SecurityIdentifier('S-1-5-18')))) { $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($s, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))) }
if (-not $t::SetFileSecurity($env:JOBQ_ACL_PATH, 0x80000004, $acl.GetSecurityDescriptorBinaryForm())) { throw "SetFileSecurity: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
`], { encoding: 'utf8', env: { ...process.env, JOBQ_ACL_PATH: p } });
test('Windows: a folder whose walk was cut short is walked again: what is under it ends this user\'s and SYSTEM\'s alone (#153)', { timeout: 60_000, skip: !WIN && 'POSIX modes' }, async (t) => {
  const d = path.join(tmp(t), 'data');
  const head = path.join(d, 'mirrors', 'x.git', 'HEAD');
  fs.mkdirSync(path.dirname(head), { recursive: true });
  fs.writeFileSync(head, 'ref: refs/heads/main\n');
  execFileSync('icacls', [d, '/grant', '*S-1-5-32-545:(OI)(CI)RX']);
  topOnly(d);
  exactlyTwo(d); // the folder itself is right
  assert.ok(aclSids(head).includes('S-1-5-32-545'), 'what is under it is not');
  assert.deepEqual(await ownOnly(d), ['set']);
  assert.deepEqual([...new Set(aclSids(head))].sort(), [ME, 'S-1-5-18'].sort(), head);
  assert.deepEqual(await ownOnly(d), ['kept']); // finished now: the next start leaves it
});

// #153 item 5: macOS extended ACLs grant on their own, and chmod's mode does not take them off.
const aclLines = (p) => execFileSync('/bin/ls', ['-lde', p], { encoding: 'utf8' }).split('\n').filter((l) => /^\s*\d+: /.test(l));
test('macOS: a path with an ACL entry for others loses it (#153)', { timeout: 60_000, skip: process.platform !== 'darwin' && 'macOS extended ACLs' }, async (t) => {
  const d = path.join(tmp(t), 'data');
  fs.mkdirSync(d);
  const f = path.join(d, 'tokens.json');
  fs.writeFileSync(f, '{}');
  fs.chmodSync(d, 0o700); // its mode right already: only its ACL lets others in
  for (const x of [d, f]) execFileSync('/bin/chmod', ['+a', 'everyone allow read', x]);
  assert.equal(aclLines(d).length, 1, 'the entry is there');
  assert.deepEqual(await ownOnly(d, f), ['set', 'set']);
  for (const x of [d, f]) assert.deepEqual(aclLines(x), [], x);
  assert.deepEqual(await ownOnly(d, f), ['kept', 'kept']);
});

// A data folder as a PC's second drive left it (#141): Users may read it and Authenticated Users change
// it, and its token values and database say so on their own too. On Linux and macOS: 0755 and 0644.
function exposedData(dir) {
  const data = path.join(dir, 'data');
  fs.mkdirSync(data);
  // The WAL and its index too, as a server stopped hard leaves them (#153): the WAL holds the newest pages.
  const files = ['tokens.json', 'jobq.db', 'jobq.db-wal', 'jobq.db-shm'].map((f) => path.join(data, f));
  fs.writeFileSync(files[0], JSON.stringify({ agents: 'agents-token-0123456789' }));
  for (const f of files.slice(1)) fs.writeFileSync(f, ''); // an empty database, an empty WAL, an index made anew
  // And what was there already, never named: a mirror's file takes the folder's grants (#153).
  const head = path.join(data, 'mirrors', 'x.git', 'HEAD');
  fs.mkdirSync(path.dirname(head), { recursive: true });
  fs.writeFileSync(head, 'ref: refs/heads/main\n');
  if (WIN) {
    execFileSync('icacls', [data, '/grant', '*S-1-5-32-545:(OI)(CI)RX', '*S-1-5-11:(OI)(CI)M']);
    for (const f of files) execFileSync('icacls', [f, '/grant', '*S-1-5-32-545:R']);
    for (const f of [data, ...files, head]) assert.ok(aclSids(f).includes('S-1-5-32-545'), f);
  } else {
    fs.chmodSync(data, 0o755);
    for (const f of files) fs.chmodSync(f, 0o644);
  }
  return { data, files, head };
}

// The server as it is run (node server.mjs, JOBQ_DATA, JOBQ_CONFIG, JOBQ_LISTEN), until it listens or
// ends; one that listens is stopped. What it printed, and whether it listened (or printed `sign`).
async function startServer(t, dir, data, listen = '127.0.0.1:0', sign = /jobq listening on/) {
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ machines: [{ name: 'm1', os: 'linux', budget: 8 }], tokens: [{ name: 'agents', role: 'submit' }] }));
  const p = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', SERVER], { env: { ...childEnv(dir), JOBQ_DATA: data, JOBQ_CONFIG: config, JOBQ_LISTEN: listen }, stdio: ['ignore', 'pipe', 'pipe'] });
  const ended = new Promise((r) => p.on('exit', (code) => r(code)));
  t.after(() => (p.exitCode === null && p.signalCode === null && p.kill(), ended));
  let out = '';
  const listening = await new Promise((resolve) => {
    p.stdout.on('data', (d) => ((out += d), sign.test(out) && resolve(true)));
    p.stderr.on('data', (d) => (out += d));
    ended.then(() => resolve(false));
  });
  if (listening) p.kill();
  return { listening, code: await ended, out };
}

// #141: the server's data holds every token's value (tokens.json) and every job (jobq.db). At start
// the server makes the folder and both files its user's alone: on Windows exactly its user and SYSTEM,
// nothing inherited, nobody else; on Linux and macOS 0700 and 0600. What it makes after (logs/) is
// so by the folder.
test('the server makes its data folder, tokens.json, jobq.db and its WAL files its user\'s alone at start, even where others could open them (#141, #153)', { timeout: 60_000 }, async (t) => {
  const dir = tmp(t);
  const { data, files, head } = exposedData(dir);
  const s = await startServer(t, dir, data);
  assert.ok(s.listening, s.out);
  if (WIN) {
    for (const f of [data, ...files, head, path.join(data, 'logs')]) assert.deepEqual([...new Set(aclSids(f))].sort(), [ME, 'S-1-5-18'].sort(), `${f}\n${s.out}`);
  } else {
    assert.equal(fs.statSync(data).mode & 0o777, 0o700);
    for (const f of files) assert.equal(fs.statSync(f).mode & 0o777, 0o600, f);
  }
  // It says so once, in its log (#153): how many paths it changed; on the next start, none.
  assert.match(s.out, /^\S+ data access: set \(5\)$/m, s.out);
  // Every line has its time first (#231).
  for (const l of s.out.trim().split(/\r?\n/)) assert.match(l, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /, s.out);
  const again = await startServer(t, dir, data);
  assert.ok(again.listening, again.out);
  assert.match(again.out, /^\S+ data access: kept$/m, again.out);
});

// #153 item 5: on every OS, a data folder that is not there is refused so: one line, and it never
// listens. (Windows also refuses one whose ACL it may not change, below.)
test('a server whose data folder is not there does not start, and says why in one line (#141, #153)', { timeout: 60_000 }, async (t) => {
  const dir = tmp(t);
  const s = await startServer(t, dir, path.join(dir, 'nowhere'));
  assert.equal(s.listening, false, s.out);
  assert.notEqual(s.code, 0, s.out);
  assert.match(s.out.trim(), new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\S+Z \\S*nowhere: cannot make it this user's ${WIN ? "and SYSTEM's " : ''}alone \\((powershell 1|chmod ENOENT): [^\\n]+\\)$`), s.out);
});

// One it cannot make so, it does not start on: one line says which and why, and it never listens.
test('Windows: a server that cannot make its data folder its own does not start, and says why in one line (#141)', { timeout: 60_000, skip: !WIN && 'POSIX: chmod of a folder of ones own does not fail without root' }, async (t) => {
  const dir = tmp(t);
  const { data } = exposedData(dir);
  execFileSync('icacls', [data, '/deny', '*S-1-3-4:(WDAC)']); // not even its owner may change its ACL
  const s = await startServer(t, dir, data);
  assert.equal(s.listening, false, s.out);
  assert.notEqual(s.code, 0, s.out);
  assert.match(s.out.trim(), /^\d{4}-\d\d-\d\dT\S+Z \S*data, \S*tokens\.json, \S*jobq\.db, \S*jobq\.db-wal, \S*jobq\.db-shm: cannot make them this user's and SYSTEM's alone \(powershell 1: [^\n]+\)$/, s.out);
});

// #418: after a restart of its PC, Tailscale's address came four minutes after the logon; each start of
// the server ended on it, so nobody was served on the address that was there. 192.0.2.1 is no machine's.
test('the server serves on the address that is there, and says once which one is not (#418)', { timeout: 60_000 }, async (t) => {
  const dir = tmp(t);
  const { data } = exposedData(dir);
  const s = await startServer(t, dir, data, '127.0.0.1:0,192.0.2.1:8800', /192\.0\.2\.1:8800 is not there yet/);
  assert.ok(s.listening, s.out);
  assert.match(s.out, /jobq listening on 127\.0\.0\.1:0/, s.out);
});
