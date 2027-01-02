import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as v from '../vitals.mjs';
import { steps } from '../install.mjs';

test('a Mac uses the available percentage and used swap from sysctl (#83)', () => {
  assert.deepEqual(v.macMemory('76\ntotal = 2048.00M  used = 753.31M  free = 1294.69M  (encrypted)\n'), { memUsedPct: 24, swapMB: 753 });
  assert.deepEqual(v.macMemory('0\ntotal = 0.00M used = 0.00M free = 0.00M'), { memUsedPct: 100, swapMB: 0 });
  assert.deepEqual(v.macMemory(null), {});
});

// #446: what each system itself says of its memory, and the one place that says when that is short.
test('memory is short when the system itself says so: critical pressure on a Mac, a tenth of the last minute lost on Linux (#446)', () => {
  assert.deepEqual(v.macMemory('18\ntotal = 8192.00M  used = 7649.19M  free = 542.81M  (encrypted)\n4\n'), { memUsedPct: 82, swapMB: 7649, memPressure: 4 });
  const psi = (n) => `some avg10=90.00 avg60=80.00 avg300=0.45 total=1131394678\nfull avg10=50.00 avg60=${n} avg300=0.38 total=919721713\n`;
  assert.deepEqual(v.linuxPressure(psi('1.11')), { memStall: 0.0111 });
  assert.deepEqual(v.linuxPressure(''), {}); // a kernel without PSI
  const short = (x) => v.memoryShort(x);
  assert.deepEqual([1, 2, 4].map((memPressure) => short({ memPressure })), [false, false, true]);
  assert.deepEqual(['1.11', '9.99', '10.00'].map((n) => short(v.linuxPressure(psi(n)))), [false, false, true]);
  assert.deepEqual([short({}), short(null), short({ memUsedPct: 99, swapMB: 9000 })], [false, false, false]); // no word of its own: never short
});

test('Linux counts available cache, swap growth compares consecutive samples (#83)', () => {
  assert.deepEqual(v.linuxMemory('MemTotal: 10000 kB\nMemFree: 500 kB\nMemAvailable: 6500 kB\nSwapTotal: 8192 kB\nSwapFree: 2048 kB\n'), { memUsedPct: 35, swapMB: 6 });
  const sample = v.trackSwap();
  assert.deepEqual([0, 2, 2, 1, undefined, 4].map(sample), [false, true, false, false, false, false]);
});

test('Windows and WSL distinguish missing, stale and failed sensors and keep swap if Core Temp stops (#84)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jobq-temp-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'temps.json');
  const read = () => v.fileTemps('windows', file);
  assert.equal((await v.fileTemps('wsl')).cpuTempWhy, 'no temps file configured');
  assert.equal((await read()).cpuTempWhy, 'temps file missing');
  await fs.writeFile(file, '{"cpu_temp":57,"swapMB":32}');
  assert.deepEqual(await read(), { cpuTemp: 57, swapMB: 32 });
  await fs.utimes(file, 1, 1);
  assert.match((await read()).cpuTempWhy, /temps file stale/);
  await fs.writeFile(file, '{"cpu_temp":null,"swapMB":0}');
  assert.deepEqual(await read(), { cpuTempWhy: 'Core Temp unavailable', swapMB: 0 });
  await fs.writeFile(file, 'bad');
  assert.equal((await read()).cpuTempWhy, 'temps file unreadable');
  assert.equal((await v.fileTemps('wsl', file)).cpuTempWhy, 'sensor read failed');
});

// #99: a WSL worker on a Windows host that runs jobq's own temps writer (install/windows/temps.ps1, the
// PC) reads its JSON too. Only its CPU temperature: the page file is Windows', not the VM's swap.
test('WSL reads jobq\'s own Windows temps file as well as the key=value one; its swap is the VM\'s, not the page file (#99)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jobq-temp-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'temps.json');
  await fs.writeFile(file, '{"cpu_temp":49,"swapMB":291,"at":1797327340}');
  assert.deepEqual(await v.fileTemps('wsl', file), { cpuTemp: 49 });
  await fs.writeFile(file, ' {"cpu_temp":null,"swapMB":0}');
  assert.deepEqual(await v.fileTemps('wsl', file), { cpuTempWhy: 'Core Temp unavailable' });
  await fs.writeFile(file, 'cpu=74 fan1=2900\n');
  assert.equal((await v.fileTemps('wsl', file)).cpuTemp, 74);
  await fs.writeFile(file, '{"cpu_temp":49');
  assert.equal((await v.fileTemps('wsl', file)).cpuTempWhy, 'temps file unreadable');
});

test('Mac reader distinguishes missing configuration, failed sensor and a real reading (#84)', async () => {
  assert.equal((await v.macTemp()).cpuTempWhy, 'no smctemp configured');
  assert.equal((await v.macTemp('smctemp', async () => '0')).cpuTempWhy, 'smctemp failed');
  assert.deepEqual(await v.macTemp('/tools/smctemp', async (bin, args) => {
    assert.equal(bin, '/tools/smctemp');
    assert.deepEqual(args, ['-c']);
    return '50.2\n';
  }), { cpuTemp: 50 });
});

test('install provisions both readers before starting workers (#84)', () => {
  const plan = (os, uninstall = false) => steps('box', { os, worker: 'examples/worker-' + os + '.json', service: true }, { root: '', uninstall }).map(s => s.sh).join('\n');
  assert.match(plan('windows'), /temps\.ps1.*C:.*temps\.json.*-Start/);
  assert.match(plan('windows', true), /Unregister-ScheduledTask.*jobq temperature/);
  assert.match(plan('mac'), /smctemp.*[0-9a-f]{40}/);
});
