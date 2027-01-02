// #114: a machine offers what its worker finds. caps.sh against fake folders and stand-in tools (never
// what the test machine really has), the beat's parse, and the server's rules: config only takes away.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { world } from './world.mjs';
import { assertNoRealProfile, assertIsolatedEnv, fixtureProfile } from './profile.mjs';
import { CAPS_SH, CHECKS, parseCaps, secretCaps, knownNeed, dockerProbeArgs, dockerProbe, hostProbe, capsWatcher, dockerCaps } from '../caps.mjs';
import { dockerArgs } from '../worker.mjs';
import { loadConfig } from '../server.mjs';

const BASH = process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/bash.exe' : 'bash';
const p = (f) => f.replace(/\\/g, '/');
const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-caps-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
// The tools caps.sh's checks ask: the box never finds the machine's own (#176).
const CHECKED_TOOLS = ['dotnet', 'nvidia-smi', 'java', 'xcodebuild', 'xcode-select', 'system_profiler', 'unshare', 'adb'];
const SHELL_TOOLS = ['bash', 'sh', 'env', 'uname', 'cut', 'find', 'grep', 'head', 'id', 'ls', 'readlink', 'rm', 'sed', 'sleep', 'stat', 'tail', 'tr']; // what caps.sh calls
// A box: a home, a folder of stand-in tools as the only PATH besides the shell's own, and env.
function box(t) {
  const d = tmp(t);
  const bin = path.join(d, 'bin');
  fs.mkdirSync(bin);
  // Its own profile (home, LOCALAPPDATA, ...): caps.sh's default paths are the box's, never the machine's.
  const profile = Object.fromEntries(Object.entries(fixtureProfile(d)).map(([k, v]) => [k, p(v)]));
  // Its own system root (#176): a fixed system path caps.sh looks in (WSL's nvidia-smi) is the box's.
  const sysroot = p(path.join(d, 'sysroot'));
  // The shell's own tools caps.sh uses, linked one by one on Linux and macOS, where the system's folder
  // also holds the tools it checks (unshare, nvidia-smi, dotnet). Git for Windows' folder holds none.
  // Where the machine's shell finds each one, in one spawn ("" for one it has not).
  const found = spawnSync(BASH, ['-c', 'for n; do command -v "$n" || echo; done', '_', ...SHELL_TOOLS], { encoding: 'utf8' }).stdout.split('\n');
  const which = new Map(SHELL_TOOLS.map((n, i) => [n, found[i].trim()]));
  let sys = p(path.dirname(which.get('uname')));
  if (process.platform !== 'win32') {
    sys = p(path.join(d, 'sys'));
    fs.mkdirSync(sys);
    for (const [n, at] of which) if (at) fs.symlinkSync(at, path.join(sys, n));
  }
  return {
    d, home: p(path.join(d, 'home')), sysroot,
    tool: (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }),
    // Only the shell's own tools (uname, ls, sed...) and the stand-ins: no real dotnet, java or nvidia-smi.
    run: (checks, env = {}) => {
      const cenv = { PATH: `${p(bin)}:${sys}`, JOBQ_CAPS_SYSROOT: sysroot, ...profile, SystemRoot: process.env.SystemRoot, ...env };
      assertIsolatedEnv(cenv, 'caps.sh');
      const own = CHECKED_TOOLS.filter((n) => !fs.existsSync(path.join(bin, n)));
      const leaks = spawnSync(BASH, ['-c', 'for n; do command -v "$n"; done; exit 0', '_', ...own], { encoding: 'utf8', env: cenv }).stdout;
      assert.equal(leaks, '', `the box finds the machine's own tools`);
      const out = spawnSync(BASH, [CAPS_SH, ...checks], { encoding: 'utf8', env: cenv }).stdout;
      assertNoRealProfile(out, 'caps.sh');
      return parseCaps(out);
    },
  };
}
// Where a reason looked is cut from its start past 60 characters, the same rule for every check and
// every place, so the why keeps what failed (#186: a Mac's temp folder is long, and the reason was the
// part cut; #203: every check, not only the browser's).
const where = (d) => (d.length > 60 ? '…' + d.slice(-59) : d);
// adb: a stand-in that answers `adb version` as the real one does (true), or this file's body.
const sdk = (root, { platform = true, tools = true, adb = true } = {}) => {
  fs.mkdirSync(path.join(root, 'platform-tools'), { recursive: true });
  if (adb !== false) fs.writeFileSync(path.join(root, 'platform-tools', 'adb'), adb === true ? '#!/bin/sh\necho "Android Debug Bridge version 1.0.41"\n' : adb, { mode: 0o755 });
  if (platform) fs.mkdirSync(path.join(root, 'platforms', 'android-35'), { recursive: true });
  if (tools) fs.mkdirSync(path.join(root, 'build-tools', '35.0.0'), { recursive: true });
};

test('android-sdk: ANDROID_HOME with adb, a platform, build-tools and a JDK; each missing piece is named', (t) => {
  const b = box(t);
  const root = path.join(b.d, 'sdk');
  sdk(root);
  b.tool('java', 'exit 0');
  let r = b.run(['android-sdk'], { ANDROID_HOME: p(root) });
  assert.deepEqual(r.caps['android-sdk'], { ok: true, why: `${where(p(root))}: android-35, build-tools 35.0.0` });
  assert.deepEqual(r.env, {}, 'its env named it already');
  fs.rmSync(path.join(root, 'platforms', 'android-35'), { recursive: true });
  assert.deepEqual(b.run(['android-sdk'], { ANDROID_HOME: p(root) }).caps['android-sdk'], { ok: false, why: `no platform in ${where(`${p(root)}/platforms`)}` });
  sdk(root);
  fs.rmSync(path.join(root, 'build-tools'), { recursive: true });
  assert.equal(b.run(['android-sdk'], { ANDROID_HOME: p(root) }).caps['android-sdk'].why, `no build-tools in ${where(`${p(root)}/build-tools`)}`);
  sdk(root);
  fs.rmSync(path.join(root, 'platform-tools', 'adb'));
  assert.equal(b.run(['android-sdk'], { ANDROID_HOME: p(root) }).caps['android-sdk'].why, `no platform-tools/adb in ${where(p(root))}`);
  // adb that is there but does not run (an empty file, a broken download): no SDK a job could use.
  sdk(root, { adb: '' });
  assert.deepEqual(b.run(['android-sdk'], { ANDROID_HOME: p(root) }).caps['android-sdk'], { ok: false, why: `${where(`${p(root)}/platform-tools/adb`)} version does not say Android Debug Bridge` });
  sdk(root, { adb: '#!/bin/sh\necho "adb: error while loading shared libraries: libc++.so: cannot open shared object file" >&2; exit 127\n' });
  assert.deepEqual(b.run(['android-sdk'], { ANDROID_HOME: p(root) }).caps['android-sdk'], { ok: false, why: `${where(`${p(root)}/platform-tools/adb`)} version fails: adb: error while loading shared libraries: libc++.so: cannot open shared object file` });
  sdk(root);
  b.tool('java', 'echo "Unable to locate a Java Runtime" >&2; exit 1'); // a Mac's stub
  r = b.run(['android-sdk'], { ANDROID_HOME: p(root) });
  assert.deepEqual(r.caps['android-sdk'], { ok: false, why: 'no JDK (java -version fails)' });
  // JAVA_HOME's JDK first.
  const jdk = path.join(b.d, 'jdk');
  fs.mkdirSync(path.join(jdk, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(jdk, 'bin', 'java'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.equal(b.run(['android-sdk'], { ANDROID_HOME: p(root), JAVA_HOME: p(jdk) }).caps['android-sdk'].ok, true);
});

test('android-sdk: on its default path (no ANDROID_HOME) it is found, and the job gets ANDROID_HOME; none there says where it looked', { skip: process.platform === 'win32' && 'the default is under LOCALAPPDATA' }, (t) => {
  const b = box(t);
  b.tool('java', 'exit 0');
  const sub = process.platform === 'darwin' ? 'Library/Android/sdk' : 'Android/Sdk';
  assert.deepEqual(b.run(['android-sdk']).caps['android-sdk'], { ok: false, why: `no SDK at ${where(`${b.home}/${sub}`)} (ANDROID_HOME unset)` });
  sdk(path.join(b.home, sub));
  const r = b.run(['android-sdk']);
  assert.equal(r.caps['android-sdk'].ok, true);
  assert.deepEqual(r.env, { ANDROID_HOME: `${b.home}/${sub}` });
  // The machine user's home, not a job's HOME set apart (a Mac's worker sets HOME for its jobs).
  assert.equal(b.run(['android-sdk'], { HOME: p(path.join(b.d, 'elsewhere')), JOBQ_CAPS_HOME: b.home }).caps['android-sdk'].ok, true);
});

// #203: a long ANDROID_HOME is cut in every reason by the one rule, so what failed, which follows the
// place in some reasons, is never past the server's 200 characters.
test('android-sdk: a long ANDROID_HOME is cut in its reasons as every place is, so what failed is kept (#203)', (t) => {
  const b = box(t);
  const root = path.join(b.d, 'x'.repeat(150), 'sdk');
  sdk(root, { adb: '#!/bin/sh\necho "adb: error while loading shared libraries: libc++.so: cannot open shared object file" >&2; exit 127\n' });
  b.tool('java', 'exit 0');
  const why = b.run(['android-sdk'], { ANDROID_HOME: p(root) }).caps['android-sdk'].why;
  assert.equal(why, `${where(`${p(root)}/platform-tools/adb`)} version fails: adb: error while loading shared libraries: libc++.so: cannot open shared object file`);
  sdk(root);
  assert.deepEqual(b.run(['android-sdk'], { ANDROID_HOME: p(root) }).caps['android-sdk'], { ok: true, why: `${where(p(root))}: android-35, build-tools 35.0.0` });
});

// A browser counts once its binary runs (--version loads its shared libraries: a Linux machine without
// Playwright's install-deps has the files but no browser). INSTALLATION_COMPLETE alone is not enough.
test('browser: a Playwright chromium whose binary runs; a marker with no binary, or one that does not run, is not', (t) => {
  const b = box(t);
  const dir = path.join(b.d, 'pw');
  const bin = (d, name, body) => {
    fs.mkdirSync(path.join(dir, d, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(dir, d, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  fs.mkdirSync(path.join(dir, 'chromium-1200'), { recursive: true });
  assert.deepEqual(b.run(['browser'], { PLAYWRIGHT_BROWSERS_PATH: p(dir) }).caps.browser, { ok: false, why: `no Playwright chromium in ${where(p(dir))}` });
  fs.writeFileSync(path.join(dir, 'chromium-1200', 'INSTALLATION_COMPLETE'), '');
  assert.deepEqual(b.run(['browser'], { PLAYWRIGHT_BROWSERS_PATH: p(dir) }).caps.browser, { ok: false, why: `no working Playwright chromium in ${where(p(dir))} (chromium-1200: no browser binary)` });
  bin('chromium-1200', 'chrome-linux64/chrome', ''); // runs and says nothing (as an empty file does, run by a shell)
  assert.deepEqual(b.run(['browser'], { PLAYWRIGHT_BROWSERS_PATH: p(dir) }).caps.browser, { ok: false, why: `no working Playwright chromium in ${where(p(dir))} (chromium-1200: --version printed no version)` });
  bin('chromium-1200', 'chrome-linux64/chrome', 'echo "chrome: error while loading shared libraries: libnss3.so: cannot open shared object file" >&2; exit 127');
  assert.deepEqual(b.run(['browser'], { PLAYWRIGHT_BROWSERS_PATH: p(dir) }).caps.browser, { ok: false, why: `no working Playwright chromium in ${where(p(dir))} (chromium-1200: chrome: error while loading shared libraries: libnss3.so: cannot open shared object file)` });
  const long = path.join(b.d, 'x'.repeat(70), 'pw');
  fs.mkdirSync(path.join(long, 'chromium-1200', 'chrome-linux64'), { recursive: true });
  fs.writeFileSync(path.join(long, 'chromium-1200', 'INSTALLATION_COMPLETE'), '');
  fs.copyFileSync(path.join(dir, 'chromium-1200', 'chrome-linux64', 'chrome'), path.join(long, 'chromium-1200', 'chrome-linux64', 'chrome'));
  assert.deepEqual(b.run(['browser'], { PLAYWRIGHT_BROWSERS_PATH: p(long) }).caps.browser, { ok: false, why: `no working Playwright chromium in …${p(long).slice(-59)} (chromium-1200: chrome: error while loading shared libraries: libnss3.so: cannot open shared object file)` });
  bin('chromium-1200', 'chrome-linux64/chrome', 'echo "Google Chrome for Testing 151.0.7922.34"');
  fs.mkdirSync(path.join(dir, 'chromium_headless_shell-1200'));
  fs.writeFileSync(path.join(dir, 'chromium_headless_shell-1200', 'INSTALLATION_COMPLETE'), '');
  bin('chromium_headless_shell-1200', 'chrome-headless-shell-mac-arm64/chrome-headless-shell', 'echo "Google Chrome for Testing 151.0.7922.34"');
  // A Mac's: an app bundle, its binary five folders down.
  fs.mkdirSync(path.join(dir, 'chromium-1300'));
  fs.writeFileSync(path.join(dir, 'chromium-1300', 'INSTALLATION_COMPLETE'), '');
  bin('chromium-1300', 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'echo "Google Chrome for Testing 156.0.8078.4"');
  assert.deepEqual(b.run(['browser'], { PLAYWRIGHT_BROWSERS_PATH: p(dir) }).caps.browser, { ok: true, why: `3 working in ${where(p(dir))}: chromium-1200 chromium-1300 chromium_headless_shell-1200` });
});

// Its files alone prove nothing (#412): on a PC they were there, its libraries were not, and tests that
// skip without WebKit looked green. A stand-in reads the first message on pipe 3 and answers on pipe 4.
test('webkit: one that starts and answers is; one that cannot start, says nothing or is not there is not', (t) => {
  const b = box(t);
  const dir = path.join(b.d, 'pw');
  const see = () => b.run(['webkit'], { PLAYWRIGHT_BROWSERS_PATH: p(dir) }).caps.webkit;
  const at = p(dir).length > 60 ? `…${p(dir).slice(-59)}` : p(dir);
  assert.deepEqual(see(), { ok: false, why: `no Playwright WebKit in ${at}` });
  const pw = (rev, body, whole = true) => {
    fs.mkdirSync(path.join(dir, rev), { recursive: true });
    if (whole) fs.writeFileSync(path.join(dir, rev, 'INSTALLATION_COMPLETE'), '');
    fs.writeFileSync(path.join(dir, rev, 'pw_run.sh'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  const answers = `case "$(head -c 37 <&3)" in *Playwright.getInfo*) printf '{"result":{"os":"x"},"id":1}\\0' >&4 ;; esac`;
  pw('webkit-1', answers, false); // a download that stopped half way
  assert.deepEqual(see(), { ok: false, why: `no Playwright WebKit in ${at}` });
  pw('webkit-2', 'echo "MiniBrowser: error while loading shared libraries: libwoff2dec.so.1.0.2" >&2; exit 127');
  assert.deepEqual(see(), { ok: false, why: `no Playwright WebKit starts in ${at} (webkit-2: MiniBrowser: error while loading shared libraries: libwoff2dec.so.1.0.2)` });
  pw('webkit-2', 'exit 0');
  assert.deepEqual(see(), { ok: false, why: `no Playwright WebKit starts in ${at} (webkit-2: it gave no answer)` });
  // Linux's WebKit told to close loses the answer it had not written out yet (a laptop, 25 Dec): it is
  // told nothing more until it answered.
  if (process.platform !== 'win32') {
    const loses = `const fs = require("fs"); const b = Buffer.alloc(4096); const said = b.toString("utf8", 0, fs.readSync(3, b)); if (!said.includes("Playwright.close")) fs.writeSync(4, JSON.stringify({ result: { os: "x" }, id: 1 }) + "\\0");`;
    pw('webkit-2', `exec '${process.execPath}' -e '${loses}'`);
    assert.deepEqual(see(), { ok: true, why: `1 started in ${at}: webkit-2` });
    pw('webkit-2', 'exit 0');
  }
  pw('webkit-3', answers);
  assert.deepEqual(see(), { ok: true, why: `1 started in ${at}: webkit-3` });
});

test('browser on the chip the config names: ok only when a page is seen to draw on it, else what it drew on (#401)', { skip: process.platform === 'win32' && 'a Windows headless shell is an .exe' }, (t) => {
  const b = box(t);
  const dir = path.join(b.d, 'pw', 'chromium_headless_shell-1200');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'INSTALLATION_COMPLETE'), '');
  const draws = (page) => fs.writeFileSync(path.join(dir, 'chrome-headless-shell'), `#!/bin/sh\ncase "$*" in *--version*) echo "HeadlessChrome 151.0.7922.34" ;; *) echo '<html><head></head><body>${page}</body></html>' ;; esac\n`, { mode: 0o755 });
  const see = (chip) => b.run(['browser'], { PLAYWRIGHT_BROWSERS_PATH: p(path.dirname(dir)), ...(chip && { JOBQ_CAPS_DRAWS: chip }) }).caps.browser;
  draws("renderer=ANGLE (Microsoft, D3D12 ('\"$MESA_D3D12_DEFAULT_ADAPTER_NAME\"' Radeon 780M), GL ES)");
  assert.deepEqual(see('AMD'), { ok: true, why: `1 working in ${where(p(path.dirname(dir)))}: chromium_headless_shell-1200; draws on ANGLE (Microsoft, D3D12 (AMD Radeon 780M), GL ES)`.slice(0, 200) });
  draws('renderer=ANGLE (Google, Vulkan (SwiftShader))');
  assert.deepEqual(see('AMD'), { ok: false, why: 'asked to draw on AMD, a browser draws on ANGLE (Google, Vulkan (SwiftShader))' });
  draws('renderer=');
  assert.deepEqual(see('AMD'), { ok: false, why: 'asked to draw on AMD, a browser draws on no chip' });
  assert.equal(see(null).ok, true); // no chip named: not looked at
});

test('browser: on its default path (no PLAYWRIGHT_BROWSERS_PATH) the job gets it named, as the machine user\'s home has it', { skip: process.platform === 'win32' && 'the default is under LOCALAPPDATA' }, (t) => {
  const b = box(t);
  const where = process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright';
  const d = path.join(b.home, where, 'chromium-1200');
  fs.mkdirSync(path.join(d, 'chrome-linux64'), { recursive: true });
  fs.writeFileSync(path.join(d, 'INSTALLATION_COMPLETE'), '');
  fs.writeFileSync(path.join(d, 'chrome-linux64', 'chrome'), '#!/bin/sh\necho "Google Chrome for Testing 151.0.7922.34"\n', { mode: 0o755 });
  // A job's HOME set apart (a Mac's): the machine user's cache, named in the job's env.
  const r = b.run(['browser'], { HOME: p(path.join(b.d, 'elsewhere')), JOBQ_CAPS_HOME: b.home });
  assert.equal(r.caps.browser.ok, true, r.caps.browser.why);
  assert.deepEqual(r.env, { PLAYWRIGHT_BROWSERS_PATH: `${b.home}/${where}` });
  assert.deepEqual(b.run(['browser'], { PLAYWRIGHT_BROWSERS_PATH: `${b.home}/${where}` }).env, {}, 'its env named it already');
});

// Windows' chrome.exe has no --version: it opens a browser (or hands the call to one running). It is
// never run there, and never counts: only a headless shell that prints its version proves a browser.
test('browser on Windows: chrome.exe is never run and never counts; a headless shell has to print its version', { skip: process.platform !== 'win32' && 'Windows only' }, (t) => {
  const b = box(t);
  const dir = path.join(b.d, 'pw');
  const ran = p(path.join(b.d, 'ran'));
  fs.mkdirSync(path.join(dir, 'chromium-1200', 'chrome-win64'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'chromium-1200', 'INSTALLATION_COMPLETE'), '');
  fs.writeFileSync(path.join(dir, 'chromium-1200', 'chrome-win64', 'chrome.exe'), `#!/bin/sh\necho "$*" >> '${ran}'\necho "Opening in existing browser session."\n`, { mode: 0o755 });
  assert.deepEqual(b.run(['browser'], { PLAYWRIGHT_BROWSERS_PATH: p(dir) }).caps.browser, { ok: false, why: `no working Playwright chromium in ${where(p(dir))} (chromium-1200: not run: Windows chrome.exe opens a browser; a headless shell proves one)` });
  const shell = path.join(dir, 'chromium_headless_shell-1200', 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
  fs.mkdirSync(path.dirname(shell), { recursive: true });
  fs.writeFileSync(path.join(dir, 'chromium_headless_shell-1200', 'INSTALLATION_COMPLETE'), '');
  fs.writeFileSync(shell, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal(b.run(['browser'], { PLAYWRIGHT_BROWSERS_PATH: p(dir) }).caps.browser.ok, false, 'a headless shell that fails proves nothing');
  fs.writeFileSync(shell, '#!/bin/sh\necho "Google Chrome for Testing 151.0.7922.34"\n', { mode: 0o755 });
  assert.deepEqual(b.run(['browser'], { PLAYWRIGHT_BROWSERS_PATH: p(dir) }).caps.browser, { ok: true, why: `1 working in ${where(p(dir))}: chromium_headless_shell-1200` });
  assert.equal(fs.existsSync(path.join(b.d, 'ran')), false, 'chrome.exe was run');
});

test('dotnet, gpu, xcode: by their tools\' own answers', (t) => {
  const b = box(t);
  let r = b.run(['dotnet', 'gpu', 'xcode']);
  assert.deepEqual(r.caps.dotnet, { ok: false, why: 'dotnet not found' });
  if (process.platform !== 'darwin') assert.deepEqual(r.caps.gpu, { ok: false, why: 'no render node in /dev/dri and no nvidia-smi' });
  if (process.platform !== 'darwin') assert.deepEqual(r.caps.xcode, { ok: false, why: 'not a Mac' });
  b.tool('dotnet', 'exit 0');
  assert.deepEqual(b.run(['dotnet']).caps.dotnet, { ok: false, why: 'no SDK (dotnet --list-sdks lists none)' });
  b.tool('dotnet', 'echo "8.0.100 [/usr/share/dotnet/sdk]"; echo "10.0.401 [/usr/share/dotnet/sdk]"');
  assert.deepEqual(b.run(['dotnet']).caps.dotnet, { ok: true, why: 'SDK 10.0.401' });
  if (process.platform === 'darwin') return;
  b.tool('nvidia-smi', 'echo "GPU 0: NVIDIA GeForce RTX 4060 (UUID: GPU-x)"');
  assert.deepEqual(b.run(['gpu']).caps.gpu, { ok: true, why: 'NVIDIA GeForce RTX 4060' });
  b.tool('nvidia-smi', 'echo "NVIDIA-SMI has failed because it could not communicate with the driver"; exit 9');
  assert.deepEqual(b.run(['gpu']).caps.gpu, { ok: false, why: 'nvidia-smi -L: NVIDIA-SMI has failed because it could not communicate with the driver' });
});

// #176: WSL's nvidia-smi is off PATH, at a fixed system path: the box's own (JOBQ_CAPS_SYSROOT), so the
// machine's GPU is never found, and one planted there is.
// #186: on a Mac with no java on PATH, caps.sh asks java_home, a fixed system path: the box's, under its
// system root, never the machine's (a Mac with a JDK made "no JDK" red). Its uname says Darwin.
test('android-sdk on a Mac: java_home under the system root, never the machine\'s own (#186)', (t) => {
  const b = box(t);
  const root = path.join(b.d, 'sdk');
  sdk(root);
  b.tool('uname', 'echo Darwin');
  b.tool('java', 'echo "Unable to locate a Java Runtime" >&2; exit 1'); // a Mac's stub
  assert.deepEqual(b.run(['android-sdk'], { ANDROID_HOME: p(root) }).caps['android-sdk'], { ok: false, why: 'no JDK (java -version fails)' });
  const jdk = path.join(b.d, 'jdk');
  fs.mkdirSync(path.join(jdk, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(jdk, 'bin', 'java'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.mkdirSync(path.join(b.sysroot, 'usr', 'libexec'), { recursive: true });
  fs.writeFileSync(path.join(b.sysroot, 'usr', 'libexec', 'java_home'), `#!/bin/sh\necho "${p(jdk)}"\n`, { mode: 0o755 });
  const r = b.run(['android-sdk'], { ANDROID_HOME: p(root) });
  assert.deepEqual([r.caps['android-sdk'], r.env], [{ ok: true, why: `${where(p(root))}: android-35, build-tools 35.0.0` }, { JAVA_HOME: p(jdk) }]);
});

test('gpu: WSL\'s nvidia-smi at its fixed path, under the system root', { skip: (process.platform === 'darwin' || process.platform === 'win32') && 'Linux only' }, (t) => {
  const b = box(t);
  assert.deepEqual(b.run(['gpu']).caps.gpu, { ok: false, why: 'no render node in /dev/dri and no nvidia-smi' });
  const lib = path.join(b.sysroot, 'usr/lib/wsl/lib');
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, 'nvidia-smi'), '#!/bin/sh\necho "GPU 0: NVIDIA GeForce RTX 4060 Laptop GPU (UUID: GPU-x)"\n', { mode: 0o755 });
  assert.deepEqual(b.run(['gpu']).caps.gpu, { ok: true, why: 'NVIDIA GeForce RTX 4060 Laptop GPU' });
});

// #326: gpu is a hardware GPU a browser can draw on, not only NVIDIA's: on Linux a render node the
// worker can open, its kernel driver a hardware one with its Mesa driver installed (never llvmpipe or
// another software one); on WSL /dev/dxg with Mesa's d3d12 and WSL's libd3d12. NVIDIA's nvidia-smi
// still names an NVIDIA GPU first. The box's own /dev, /sys and /usr, under its system root.
const LINUX_ONLY = (process.platform === 'darwin' || process.platform === 'win32') && 'Linux only';
const node = (b, n, driver) => {
  const dev = path.join(b.sysroot, 'dev', 'dri', `renderD${n}`);
  fs.mkdirSync(path.dirname(dev), { recursive: true });
  fs.writeFileSync(dev, '', { mode: 0o660 });
  const dir = path.join(b.sysroot, 'sys', 'class', 'drm', `renderD${n}`, 'device');
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(`../../../../bus/pci/drivers/${driver}`, path.join(dir, 'driver')); // as sysfs has it: the target is not in the box
  return dev;
};
const mesa = (b, ...names) => {
  const dri = path.join(b.sysroot, 'usr', 'lib', 'x86_64-linux-gnu', 'dri');
  fs.mkdirSync(dri, { recursive: true });
  for (const n of names) fs.writeFileSync(path.join(dri, `${n}_dri.so`), '');
};
test('gpu on Linux: a render node the worker can open, with a hardware Mesa driver for its kernel driver (#326)', { skip: LINUX_ONLY }, (t) => {
  const b = box(t);
  const gpu = () => b.run(['gpu']).caps.gpu;
  const dev = node(b, 128, 'i915');
  assert.deepEqual(gpu(), { ok: false, why: 'renderD128 (i915): no Mesa driver for it (iris, crocus or i965) in /usr/lib/*/dri' });
  mesa(b, 'kms_swrast', 'swrast', 'llvmpipe', 'radeonsi');
  assert.deepEqual(gpu(), { ok: false, why: 'renderD128 (i915): no Mesa driver for it (iris, crocus or i965) in /usr/lib/*/dri' }, 'software drivers, or another GPU\'s, are none');
  mesa(b, 'iris');
  assert.deepEqual(gpu(), { ok: true, why: 'renderD128: i915, Mesa iris' });
  if (process.getuid() !== 0) {
    fs.chmodSync(dev, 0o000);
    assert.match(gpu().why, /^renderD128 \(i915\) is not open to this user \(its group: \S+\)$/);
    assert.equal(gpu().ok, false);
    fs.chmodSync(dev, 0o660);
  }
  // A software kernel driver (vgem) is no GPU; the next node's hardware one is.
  const c = box(t);
  node(c, 128, 'vgem');
  mesa(c, 'nouveau');
  assert.deepEqual(c.run(['gpu']).caps.gpu, { ok: false, why: 'renderD128 (vgem): not a hardware GPU driver' });
  node(c, 129, 'nouveau');
  assert.deepEqual(c.run(['gpu']).caps.gpu, { ok: true, why: 'renderD129: nouveau, Mesa nouveau' });
  // None usable: the first node's reason.
  const d = box(t);
  node(d, 128, 'i915');
  node(d, 129, 'vgem');
  assert.deepEqual(d.run(['gpu']).caps.gpu, { ok: false, why: 'renderD128 (i915): no Mesa driver for it (iris, crocus or i965) in /usr/lib/*/dri' });
  // NVIDIA's own driver: nvidia-smi names the GPU, as before; its failure is said with the node's.
  const n = box(t);
  node(n, 128, 'nvidia');
  assert.deepEqual(n.run(['gpu']).caps.gpu, { ok: false, why: 'renderD128 (nvidia): NVIDIA\'s driver, and no nvidia-smi' });
  n.tool('nvidia-smi', 'echo "NVIDIA-SMI has failed because it could not communicate with the driver"; exit 9');
  assert.deepEqual(n.run(['gpu']).caps.gpu, { ok: false, why: 'renderD128 (nvidia): NVIDIA\'s driver; nvidia-smi -L: NVIDIA-SMI has failed because it could not communicate with the driver' });
  n.tool('nvidia-smi', 'echo "GPU 0: NVIDIA GeForce RTX 4060 (UUID: GPU-x)"');
  assert.deepEqual(n.run(['gpu']).caps.gpu, { ok: true, why: 'NVIDIA GeForce RTX 4060' });
});

test('gpu on WSL: /dev/dxg the worker can open, Mesa\'s d3d12 and WSL\'s libd3d12; nvidia-smi still names an NVIDIA GPU (#326)', { skip: LINUX_ONLY }, (t) => {
  const b = box(t);
  const gpu = () => b.run(['gpu']).caps.gpu;
  const dxg = path.join(b.sysroot, 'dev', 'dxg');
  fs.mkdirSync(path.dirname(dxg), { recursive: true });
  fs.writeFileSync(dxg, '', { mode: 0o666 });
  assert.deepEqual(gpu(), { ok: false, why: 'WSL /dev/dxg: no Mesa d3d12 driver (d3d12_dri.so) in /usr/lib/*/dri' });
  mesa(b, 'd3d12');
  assert.deepEqual(gpu(), { ok: false, why: 'WSL /dev/dxg: no libd3d12.so in /usr/lib/wsl/lib' });
  const lib = path.join(b.sysroot, 'usr/lib/wsl/lib');
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, 'libd3d12.so'), '');
  assert.deepEqual(gpu(), { ok: true, why: 'WSL /dev/dxg, Mesa d3d12' });
  if (process.getuid() !== 0) {
    fs.chmodSync(dxg, 0o000);
    assert.match(gpu().why, /^WSL \/dev\/dxg is not open to this user \(its group: \S+\)$/);
    fs.chmodSync(dxg, 0o666);
  }
  fs.writeFileSync(path.join(lib, 'nvidia-smi'), '#!/bin/sh\necho "GPU 0: NVIDIA GeForce RTX 4060 Laptop GPU (UUID: GPU-x)"\n', { mode: 0o755 });
  assert.deepEqual(gpu(), { ok: true, why: 'NVIDIA GeForce RTX 4060 Laptop GPU' }, 'an NVIDIA GPU is named as before');
});

test('pid-namespaces: both unshare forms (-rpf, and --map-user/--map-group -pf) work, or what the first that failed said', (t) => {
  const b = box(t);
  b.tool('unshare', 'echo "$*" >> "$HOME/../asked"; exit 0');
  assert.deepEqual(b.run(['pid-namespaces']).caps['pid-namespaces'], { ok: true, why: 'unshare -rpf and --map-user/--map-group -pf, with --mount-proc, work' });
  const asked = fs.readFileSync(path.join(b.d, 'asked'), 'utf8').trim().split('\n');
  assert.equal(asked[0], '-rpf --mount-proc true');
  assert.match(asked[1], /^--map-user=\d+ --map-group=\d+ -pf --mount-proc true$/);
  b.tool('unshare', 'case "$*" in --map-user*) echo "unshare: unrecognized option \'--map-user=1000\'" >&2; exit 1;; esac; exit 0'); // util-linux before 2.38
  assert.deepEqual(b.run(['pid-namespaces']).caps['pid-namespaces'], { ok: false, why: "unshare --map-user --map-group -pf --mount-proc (util-linux 2.38+): unshare: unrecognized option '--map-user=1000'" });
  b.tool('unshare', 'echo "unshare: write failed /proc/self/uid_map: Operation not permitted" >&2; exit 1');
  assert.deepEqual(b.run(['pid-namespaces']).caps['pid-namespaces'], { ok: false, why: 'unshare -rpf --mount-proc: unshare: write failed /proc/self/uid_map: Operation not permitted' });
});

test('parseCaps: a check that says nothing is missing; env lines; unknown names dropped. secretCaps: a folder with a file', (t) => {
  const r = parseCaps('dotnet ok SDK 9\r\nenv ANDROID_HOME=/a b\nbogus ok x\nnoise\n');
  assert.deepEqual(r.caps.dotnet, { ok: true, why: 'SDK 9' });
  assert.deepEqual(r.caps.xcode, { ok: false, why: 'its check said nothing' });
  assert.deepEqual(Object.keys(r.caps).sort(), [...CHECKS].sort());
  assert.deepEqual(r.env, { ANDROID_HOME: '/a b' });
  const d = tmp(t);
  fs.mkdirSync(path.join(d, 's'));
  fs.writeFileSync(path.join(d, 's', 'README.md'), 'notes');
  fs.mkdirSync(path.join(d, 'empty'));
  assert.deepEqual(secretCaps({ s: path.join(d, 's'), gone: path.join(d, 'gone'), empty: path.join(d, 'empty') }), {
    'secrets:s': { ok: false, why: `${path.join(d, 's')}: no secret file (README.md skipped)` }, // #144 N12: said, not silent
    'secrets:gone': { ok: false, why: `${path.join(d, 'gone')}: missing` },
    'secrets:empty': { ok: false, why: `${path.join(d, 'empty')}: no secret file` },
  });
  fs.writeFileSync(path.join(d, 's', 'key'), 'x');
  assert.equal(secretCaps({ s: path.join(d, 's') })['secrets:s'].ok, true);
  assert.deepEqual(['browser', 'gh-push', 'secrets:site', 'app-fonts', 'secrets:'].map(knownNeed), [true, true, true, false, false]);
});

// #144 N10: the check names live in CHECKS; caps.sh dispatches them and its usage line lists them.
test('caps.sh knows exactly the checks CHECKS names: its case and its usage line (#144)', () => {
  const sh = fs.readFileSync(CAPS_SH, 'utf8').replace(/\r/g, '');
  const usage = sh.match(/^# Usage: caps\.sh <check>\.\.\.\s+\(([^)]*)\)/m);
  assert.ok(usage, 'caps.sh has a usage line');
  assert.deepEqual(usage[1].split(' '), CHECKS);
  const loop = sh.slice(sh.indexOf('for c in "$@"; do'));
  const labels = [...loop.matchAll(/(?:^|;;)\s*([a-z][a-z-]*)\)/gm)].map((m) => m[1]);
  assert.deepEqual(labels, CHECKS);
});

test('a docker worker checks inside its image: caps.sh and the prelude mounted read-only, no network, the image\'s env and the config\'s', () => {
  const a = dockerProbeArgs({ tag: 'img:1', prelude: '/w/prelude.sh', docker: { env: { CI: '' } } });
  assert.deepEqual(a.slice(0, 8), ['run', '--rm', '--pull', 'never', '--network', 'none', '--memory', '1g']);
  assert.ok(!a.includes('--entrypoint'), 'the image\'s own entrypoint runs, as a job\'s (#144 N3)');
  assert.ok(a.includes(`type=bind,src=${CAPS_SH},dst=/jobq-caps.sh,readonly`) && a.includes('type=bind,src=/w/prelude.sh,dst=/jobq-caps-prelude.sh,readonly') && a.includes('CI='));
  assert.deepEqual(a.slice(a.indexOf('img:1')), ['img:1', 'bash', '-c', a[a.indexOf('-c')+1], 'caps', ...CHECKS]);
});

// #144 N3: the check's container and a job's share one helper, so they cannot drift: the same
// hostname, volumes and entry (a job of kind other's) for the same config.
test('a docker check and a job\'s container share hostname, volumes and entry (#144 N3)', () => {
  const docker = { hostname: 'runner', volumes: ['app-nuget:/root/.nuget/packages', '/sdk:/opt/sdk'], entry: { spec: ['run-job', 'specs'], other: ['run-job', 'other'] }, env: {} };
  const probe = dockerProbeArgs({ tag: 'img:1', docker });
  const job = dockerArgs({ name: 'n', machine: 'm', run: '1-1', image: 'img:1', cpus: 2, slot: 's', shDir: 'h', ioDir: 'io', keepDir: 'k', env: {}, kind: 'unit', docker });
  for (const a of [probe, job]) {
    assert.deepEqual(a.slice(a.indexOf('--hostname'), a.indexOf('--hostname') + 2), ['--hostname', 'runner']);
    assert.deepEqual(a.filter((x, i) => a[i - 1] === '-v'), ['app-nuget:/root/.nuget/packages', '/sdk:/opt/sdk']);
    assert.deepEqual(a.slice(a.indexOf('img:1') + 1, a.indexOf('img:1') + 4), ['run-job', 'other', 'bash']);
  }
});

// #144 N3: the check runs as a job's container does: the image's own entrypoint (with the config's
// entry for kind other), and the config's docker.volumes. A stand-in docker (a bash script, as in #91's
// test) models just those: an image is a folder whose `entrypoint` runs unless --entrypoint replaces
// it; a bind mount or -v maps its dst to its src in the env, the base PATH and the command.
const STAND_IN = `#!/usr/bin/env bash
set -u
shift # run
maps=(); envs=(); over=
while [ $# -gt 0 ]; do
  case "$1" in
    --rm|--init|-d) shift ;;
    --pull|--network|--memory|--name|--hostname|--label) shift 2 ;;
    --entrypoint) over=$2; shift 2 ;;
    --mount) IFS=, read -ra kv <<<"$2"; s=; t=; for x in "\${kv[@]}"; do case "$x" in src=*) s=\${x#src=} ;; dst=*) t=\${x#dst=} ;; esac; done; maps+=("$t=$s"); shift 2 ;;
    -v) maps+=("\${2#*:}=\${2%%:*}"); shift 2 ;;
    -e) envs+=("$2"); shift 2 ;;
    -*) echo "stand-in docker: unknown $1" >&2; exit 2 ;;
    *) break ;;
  esac
done
image=$1; shift
[ -d "$IMAGES/$image" ] || { echo "docker: Error response from daemon: No such image: $image." >&2; echo "See 'docker run --help'." >&2; exit 125; }
map() { local v=$1 m; for m in "\${maps[@]}"; do v=\${v//\${m%%=*}/\${m#*=}}; done; printf '%s' "$v"; }
args=(); for a in "$@"; do args+=("$(map "$a")"); done
e=(PATH="$(map /opt/jobq-test-sdk/bin:/usr/bin:/bin)" HOME="$IMAGES/home"); for x in "\${envs[@]}"; do e+=("$(map "$x")"); done
if [ -n "$over" ]; then exec env -i "\${e[@]}" "$over" "\${args[@]}"; fi
if [ -x "$IMAGES/$image/entrypoint" ]; then exec env -i "\${e[@]}" "$IMAGES/$image/entrypoint" "\${args[@]}"; fi
exec env -i "\${e[@]}" "\${args[@]}"
`;
const FAKE_DOTNET = '#!/bin/sh\n[ "$1" = --list-sdks ] && echo "8.0.100 [/sdk]"\n';
function standIn(t) {
  const d = tmp(t);
  const images = path.join(d, 'images');
  fs.mkdirSync(path.join(images, 'home'), { recursive: true });
  const docker = path.join(d, 'docker');
  fs.writeFileSync(docker, STAND_IN, { mode: 0o755 });
  const sdk = (dir) => (fs.mkdirSync(dir, { recursive: true }), fs.writeFileSync(path.join(dir, 'dotnet'), FAKE_DOTNET, { mode: 0o755 }), dir);
  const image = (tag, entrypoint) => {
    fs.mkdirSync(path.join(images, tag), { recursive: true });
    if (entrypoint) fs.writeFileSync(path.join(images, tag, 'entrypoint'), entrypoint, { mode: 0o755 });
  };
  const exec = (cmd, args) => new Promise((resolve) => {
    const p = spawnSync(docker, args, { env: { ...process.env, IMAGES: images }, encoding: 'utf8' });
    resolve(p.status === null ? null : { code: p.status, out: p.stdout });
  });
  return { d, images, sdk, image, exec };
}
const STAND_IN_SKIP = process.platform === 'win32' && 'a stand-in docker is a bash script';

test('a docker check runs the image\'s entrypoint as a job does: a dotnet it puts on PATH is found (#144 N3)', { skip: STAND_IN_SKIP }, async (t) => {
  const s = standIn(t);
  const bin = s.sdk(path.join(s.d, 'entry-sdk'));
  s.image('img:1', `#!/bin/sh\nPATH="${bin}:$PATH"; export PATH\nexec "$@"\n`); // the image's ENTRYPOINT
  const r = await dockerProbe({ tag: 'img:1', machine: 'm1', docker: { entry: { other: [] } } }, s.exec);
  assert.deepEqual(r?.caps.dotnet, { ok: true, why: 'SDK 8.0.100 (in img:1)' }); // the image it checked, named
});

test('a docker check sees the config\'s docker.volumes as a job does: a dotnet only in a volume is found (#144 N3)', { skip: STAND_IN_SKIP }, async (t) => {
  const s = standIn(t);
  const vol = s.sdk(path.join(s.d, 'volume-sdk'));
  s.image('img:1');
  const r = await dockerProbe({ tag: 'img:1', machine: 'm1', docker: { volumes: [`${vol}:/opt/jobq-test-sdk/bin`] } }, s.exec);
  assert.equal(r?.caps.dotnet.ok, true, JSON.stringify(r?.caps.dotnet));
});

// #176: a container that ends before any check said anything (an entrypoint that fails without the
// network a job has) says so, with its exit, not "its check said nothing".
test('a docker check whose container exits before any check says so, with its exit', { skip: STAND_IN_SKIP }, async (t) => {
  const s = standIn(t);
  s.image('img:1', '#!/bin/sh\necho "installing tools: no network" >&2\nexit 3\n');
  const r = await dockerProbe({ tag: 'img:1', machine: 'm1' }, s.exec);
  for (const n of CHECKS) assert.deepEqual(r?.caps[n], { ok: false, why: 'the container exited 3 before any check (its entrypoint?) (in img:1)' }, n);
  // Through its own runner too, the stand-in first on PATH: the exit reaches the why.
  const was = { PATH: process.env.PATH, IMAGES: process.env.IMAGES };
  t.after(() => Object.entries(was).forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v))));
  Object.assign(process.env, { PATH: `${s.d}:${process.env.PATH}`, IMAGES: s.images });
  assert.equal((await dockerProbe({ tag: 'img:1', machine: 'm1' }))?.caps.dotnet.why, 'the container exited 3 before any check (its entrypoint?) (in img:1)');
});

// #176: the image a why names is kept on a long why: the why is cut, never the image.
test('a docker check\'s long why keeps the image it names', { skip: STAND_IN_SKIP }, async (t) => {
  const s = standIn(t);
  s.image('img:1', `#!/bin/sh\necho "dotnet no ${'x'.repeat(300)}"\n`);
  const r = await dockerProbe({ tag: 'img:1', machine: 'm1' }, s.exec);
  assert.ok(r?.caps.dotnet.why.endsWith('x (in img:1)'), r?.caps.dotnet.why);
  assert.equal(r.caps.dotnet.why.length, 200);
});

// Only a silent container that failed is named so: one that said nothing and ended well, or one whose
// checks ran before it failed, keeps what its checks said.
test('a docker check names the exit only when the container failed before any check', async () => {
  const probe = (code, out) => dockerProbe({ tag: 'img:1', machine: 'm1' }, async () => ({ code, out }));
  assert.deepEqual((await probe(0, '')).caps.dotnet, { ok: false, why: 'its check said nothing (in img:1)' });
  const ran = await probe(1, 'dotnet ok SDK 9\n');
  assert.deepEqual(ran.caps.dotnet, { ok: true, why: 'SDK 9 (in img:1)' });
  assert.deepEqual(ran.caps.gpu, { ok: false, why: 'its check said nothing (in img:1)' });
});

// #186: exit 125 is docker's own: no container ran (its daemon down, a bad -v, no such image). It
// says so with docker's first line, never "the container exited 125"; a container's own 125 after its
// checks ran keeps what they said.
test('a docker check that docker could not run says so, with docker\'s first line (#186)', { skip: STAND_IN_SKIP }, async (t) => {
  const s = standIn(t); // no image made: the stand-in fails as docker does
  const was = { PATH: process.env.PATH, IMAGES: process.env.IMAGES };
  t.after(() => Object.entries(was).forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v))));
  Object.assign(process.env, { PATH: `${s.d}:${process.env.PATH}`, IMAGES: s.images });
  const r = await dockerProbe({ tag: 'img:1', machine: 'm1' });
  for (const n of CHECKS) assert.deepEqual(r?.caps[n], { ok: false, why: 'docker could not run it (exit 125): docker: Error response from daemon: No such image: img:1. (in img:1)' }, n);
});

test('exit 125 after the checks ran keeps what they said; with no word from docker it says the exit (#186)', async () => {
  const probe = (res) => dockerProbe({ tag: 'img:1', machine: 'm1' }, async () => res);
  assert.deepEqual((await probe({ code: 125, out: 'dotnet ok SDK 9\n', err: '' })).caps.dotnet, { ok: true, why: 'SDK 9 (in img:1)' });
  assert.deepEqual((await probe({ code: 125, out: '', err: '' })).caps.dotnet, { ok: false, why: 'docker could not run it (exit 125) (in img:1)' });
  // #195 review: docker's own line, not a WARNING before it; only a warning, that.
  const warned = "WARNING: The requested image's platform (linux/amd64) does not match the detected host platform\ndocker: Error response from daemon: invalid mount config.\nSee 'docker run --help'.";
  assert.deepEqual((await probe({ code: 125, out: '', err: warned })).caps.dotnet, { ok: false, why: 'docker could not run it (exit 125): docker: Error response from daemon: invalid mount config. (in img:1)' });
  assert.deepEqual((await probe({ code: 125, out: '', err: 'WARNING: low disk\nError: no space left on device' })).caps.dotnet.why, 'docker could not run it (exit 125): Error: no space left on device (in img:1)');
  assert.deepEqual((await probe({ code: 125, out: '', err: 'WARNING: low disk\n' })).caps.dotnet.why, 'docker could not run it (exit 125): WARNING: low disk (in img:1)');
});

// #186: a tag too long for the why is cut, never the why to nothing: at most 200 in all. #203: by the
// rule every place in a reason is cut by (where), so its end, the tag itself, is kept.
test('a docker check\'s very long tag is cut so its why still says something, 200 at most (#186, #203)', async () => {
  const tag = 'registry.example/' + 'a'.repeat(240) + ':1';
  const why = (await dockerProbe({ tag, machine: 'm1' }, async () => ({ code: 0, out: 'dotnet ok SDK 9\n', err: '' }))).caps.dotnet.why;
  assert.equal(why, `SDK 9 (in ${where(tag)})`);
  const long = (await dockerProbe({ tag, machine: 'm1' }, async () => ({ code: 0, out: `dotnet no ${'x'.repeat(300)}\n`, err: '' }))).caps.dotnet.why;
  assert.deepEqual([long.length, long.startsWith('x'.repeat(80))], [200, true]);
});

// #186: the host's check reads what its shell printed (runOut's out), its own path.
test('a host check reads its shell\'s output', { skip: STAND_IN_SKIP }, async (t) => {
  const d = tmp(t);
  const shell = path.join(d, 'shell');
  fs.writeFileSync(shell, '#!/bin/sh\necho "dotnet ok SDK 9"\n', { mode: 0o755 });
  const r = await hostProbe({ bash: shell, prelude: '', env: { PATH: process.env.PATH } });
  assert.deepEqual([r?.caps.dotnet, r?.caps.gpu], [{ ok: true, why: 'SDK 9' }, { ok: false, why: 'its check said nothing' }]);
});

// A check that hangs in its container (a stuck mount, a tool waiting on input): the docker CLI is
// killed at the timeout, but its container would run on. It has a name, and goes by it.
test('a docker check that would not finish removes its container by name', async () => {
  const calls = [];
  const r = await dockerProbe({ tag: 'img:1', machine: 'm1' }, async (cmd, args) => (calls.push([cmd, ...args]), calls.length === 1 ? null : { code: 0, out: '' }));
  assert.equal(r, null, 'the last state stays');
  const run = calls[0];
  const name = run[run.indexOf('--name') + 1];
  assert.match(name ?? '', /^jobq-caps-m1-[0-9a-f]{8}$/, run.join(' '));
  assert.deepEqual(calls.slice(1), [['docker', 'rm', '-f', name]]);
});

// Docker Desktop is not up yet when a PC's worker starts: docker's error is no image name, and the
// worker looks again each round until one answers. An image pruned since is said so, not "checking".
test('dockerCaps: only a docker answer that succeeded names an image; a failed one is never kept; a pruned image is said so', async () => {
  const answers = [
    { code: 1, out: 'error during connect: Get "http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine/v1.47/images/json": open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.\n' },
    { code: 0, out: '' },
    { code: 0, out: 'app-runner:6d1880ebc0f8\napp-runner:375aa17e0c11\n' },
    { code: 0, out: '<none>:<none>\n' },
  ];
  const probed = [];
  const d = dockerCaps({ list: async () => answers.shift(), probeTag: async (tag) => (probed.push(tag), { caps: { gpu: { ok: true, why: tag } }, env: {} }) });
  assert.equal(await d.probe(), null, 'docker not up: the last state stays');
  assert.match(d.waiting(), /^checking \(docker images: error during connect: /);
  const none = await d.probe();
  assert.deepEqual(Object.keys(none.caps).sort(), [...CHECKS].sort());
  for (const c of Object.values(none.caps)) assert.deepEqual(c, { ok: false, why: 'no image to check: none built yet, or it was pruned' });
  assert.deepEqual(await d.probe(), { caps: { gpu: { ok: true, why: 'app-runner:6d1880ebc0f8' } }, env: {} });
  assert.equal(d.use('app-runner:6d1880ebc0f8'), false, 'the image it checks already');
  assert.equal((await d.probe()).caps.gpu.why, 'no image to check: none built yet, or it was pruned', 'pruned: an untagged image is none');
  assert.deepEqual(probed, ['app-runner:6d1880ebc0f8']);
});

test('server: config may only take a capability away (never); a hand-written needs list is refused at the start; so is an unknown never', (t) => {
  const d = tmp(t);
  const cfg = (m) => {
    const f = path.join(d, `c${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(f, JSON.stringify({ machines: [{ name: 'a', os: 'linux', budget: 4, ...m }] }));
    return f;
  };
  assert.throws(() => loadConfig(cfg({ needs: ['browser'] })), /machine a: needs: what a machine offers is found by its worker now \(#114\); config may only take one away: never: \[\.\.\.\]/);
  assert.throws(() => loadConfig(cfg({ never: ['app-fonts'] })), /machine a: never: app-fonts is not a need any machine offers/);
  assert.deepEqual(loadConfig(cfg({ never: ['gpu'] })).machines[0].never, ['gpu']);
  assert.deepEqual(loadConfig(cfg({})).machines[0].never, []);
  // #401: with why, for the tile and `jobq status`; and no GPU pages for a job that only prefers one.
  const [m] = loadConfig(cfg({ gpuPages: 24, never: { gpu: 'slow driver' } })).machines;
  assert.deepEqual([m.never, m.neverWhy, m.gpuPages], [['gpu'], { gpu: 'slow driver' }, undefined]);
  assert.throws(() => loadConfig(cfg({ never: { 'app-fonts': 'x' } })), /never: app-fonts is not a need any machine offers/);
  // Browsers on another chip for a while: a job that measures the GPU stays away, its pages stay for one that prefers it.
  const [amd] = loadConfig(cfg({ gpuPages: 24, never: ['gh-push'], drawsOn: { chip: 'AMD', why: 'NVIDIA is slow' } })).machines;
  assert.deepEqual([amd.never, amd.neverWhy, amd.gpuPages], [['gh-push', 'gpu'], { gpu: 'draws on AMD, not its usual chip: NVIDIA is slow' }, 24]);
  for (const bad of ['AMD', { chip: 'AMD' }, { chip: '', why: 'x' }, null]) assert.throws(() => loadConfig(cfg({ drawsOn: bad })), /a: drawsOn: \{ "chip"/);
});

test('server: a machine offers what its beat found, less never; a job that cannot be placed says why; an unknown need is refused', async (t) => {
  const said = [];
  const w = await world(t, { log: (m) => said.push(m) });
  w.config.machines[0].never = ['gpu'];
  await w.on('m1');
  await w.beat('m1', [], { caps: { dotnet: { ok: false, why: 'dotnet not found' }, gpu: { ok: true, why: 'RTX' }, browser: { ok: true, why: 'x' }, 'app-fonts': { ok: true, why: 'old' } } });
  const m1 = async () => (await w.api('GET', '/api/state')).json.machines.find((m) => m.name === 'm1');
  assert.deepEqual((await m1()).needs.sort(), ['browser', 'gh-push']);
  assert.deepEqual((await m1()).caps.find((c) => c.name === 'gpu'), { name: 'gpu', ok: false, why: 'never, by config' }); // the config's reason, not its check's
  assert.deepEqual((await m1()).caps.find((c) => c.name === 'dotnet'), { name: 'dotnet', ok: false, why: 'dotnet not found' });
  const dn = (await w.submit({ needs: ['dotnet'] })).json;
  assert.match(dn.place.reason, /m1: has no dotnet \(dotnet not found\)/);
  const g = (await w.submit({ needs: ['gpu'], gpuPages: 1 })).json; // #339: with its pages
  assert.match(g.place.reason, /m1: has no gpu \(never, by config\)/);
  // #412: WebKit is a browser: its job takes a browser place, and where no machine has it, it says so at once.
  const wk = (await w.submit({ needs: ['webkit'] })).json;
  assert.match(wk.place.reason, /m1: has no webkit/);
  assert.deepEqual((await w.job(wk.id)).needs, ['webkit', 'browser']);
  const bad = await w.submit({ needs: ['app-fonts'] });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /needs: app-fonts is not a need any machine offers \(android-sdk, browser, dotnet, gpu, pid-namespaces, webkit, xcode, gh-push, secrets:<name>\)/);
  // A worker older than #114 sends no capabilities: it offers none (gh-push stays its login's), said once.
  await w.beat('m1', [], { caps: undefined });
  await w.beat('m1', [], { caps: undefined });
  assert.deepEqual((await m1()).needs, ['gh-push']);
  assert.equal(said.filter((m) => /m1: its worker is older than #114/.test(m)).length, 1, said.join('\n'));
  assert.match((await w.submit({ needs: ['browser'] })).json.place.reason, /m1: has no browser \(its worker is older than #114\)/);
  // The page's tile says it: gh-push only, and every check it lacks with the server's why (#114).
  const v = (await w.api('GET', '/api/view')).json.machines.find((m) => m.name === 'm1');
  assert.deepEqual(v.caps.offers, ['gh-push']);
  assert.deepEqual(v.caps.lacks.map((l) => l.name).sort(), [...CHECKS].sort());
  for (const l of v.caps.lacks) assert.equal(l.why, l.name === 'gpu' ? 'never, by config' : 'its worker is older than #114', JSON.stringify(l));
});

// A docker worker asks for a check when it runs a new image (image(tag)); one asked while a check
// runs must not be lost: that check has the old image's answer. The watcher checks once more after it.
test('capsWatcher: a check asked while one runs is run once more after it, and its answer is the one kept', async () => {
  const calls = [];
  const probe = () => new Promise((resolve) => calls.push(resolve));
  const w = capsWatcher({ probe, every: 3_600_000 });
  assert.equal(calls.length, 1); // the start's check
  const asked = w.check(); // a new image, while the first check runs
  w.check(); // and another: still one more check, not two
  calls[0]({ caps: { gpu: { ok: false, why: 'the old image' } }, env: {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 2, 'checked again after the running one');
  calls[1]({ caps: { gpu: { ok: true, why: 'the new image' } }, env: {} });
  await asked;
  assert.deepEqual(w.status().gpu, { ok: true, why: 'the new image' });
  assert.equal(calls.length, 2);
});
