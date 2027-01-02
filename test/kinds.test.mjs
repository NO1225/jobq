import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('the example config loads; a browser limit of 0 is refused (#128 review)', async (t) => {
  const { loadConfig } = await import('../server.mjs');
  assert.ok(loadConfig(fileURLToPath(new URL('../examples/config.json', import.meta.url))).machines.length > 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-kinds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'machines.json');
  // A machine with no browser lacks the browser need: its limit is 1 or more.
  const machine = (browserMax) => (fs.writeFileSync(file, JSON.stringify({ machines: [{ name: 'box', os: 'linux', budget: 4, browserMax }] })), () => loadConfig(file));
  assert.throws(machine(0), /box: browserMax must be 1 or more/);
  assert.equal(machine(undefined)().machines[0].browserMax, 1);
  const beside = (gateBrowsers) => (fs.writeFileSync(file, JSON.stringify({ machines: [{ name: 'box', os: 'linux', budget: 4, gateBrowsers }] })), () => loadConfig(file));
  assert.throws(beside(-1), /box: gateBrowsers: .* 0 or more/); // #401
  assert.equal(beside(0)().machines[0].gateBrowsers, 0);
});
