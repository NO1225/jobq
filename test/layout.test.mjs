// The page's layout in a real browser (#325): what jsdom cannot see. Every popover opens beside the
// button it belongs to (under it, or above it when there is no room below), inside the window, at a
// phone's, a narrow and a wide width. The browser is a Playwright chromium, as a job that needs `browser` gets one
// (its PLAYWRIGHT_BROWSERS_PATH); without one the test is skipped and says so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { shell, view } from '../page.mjs';
import { fake } from './fake-state.mjs';
import { childEnv } from './profile.mjs';

const NAMES = ['chrome-headless-shell', 'headless_shell', 'chrome-headless-shell.exe', 'headless_shell.exe', 'chrome', 'Chromium'];
function chromium(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const roots = fs.readdirSync(dir).filter((d) => /^chromium(_headless_shell)?-\d+$/.test(d) && fs.existsSync(path.join(dir, d, 'INSTALLATION_COMPLETE')));
  roots.sort((a, b) => Number(b.includes('headless')) - Number(a.includes('headless')) || Number(b.split('-')[1]) - Number(a.split('-')[1]));
  for (const r of roots) {
    const walk = (d, depth) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isFile() && NAMES.includes(e.name)) return p;
        if (e.isDirectory() && depth < 4 && !e.name.endsWith('.app')) { const f = walk(p, depth + 1); if (f) return f; }
        if (e.isDirectory() && e.name.endsWith('.app')) { const f = path.join(p, 'Contents', 'MacOS', 'Chromium'); if (fs.existsSync(f)) return f; }
      }
      return null;
    };
    const bin = walk(path.join(dir, r), 0);
    if (bin) return bin;
  }
  return null;
}
const BIN = chromium(process.env.PLAYWRIGHT_BROWSERS_PATH);

// Opens each popover by its own button, as a click does, and measures both boxes.
const PROBE = `<pre id="out"></pre><script>
const out = [];
for (const d of document.querySelectorAll('main details')) d.open = true; // a job's command, its other places
for (const x of document.querySelectorAll('main .tile .expand')) x.checked = true; // a narrow tile's rest
for (const b of document.querySelectorAll('main button[popovertarget]')) {
  if (!b.checkVisibility()) continue;
  const p = document.getElementById(b.getAttribute('popovertarget'));
  // Mid-window, and at the window's bottom edge, where it has to open above. Opened by its button, and
  // by showPopover() with no invoker: an engine without implicit popover anchors, or any other path,
  // anchors it only by its explicit anchor-name (17 Dec: it was seen at the window's bottom).
  for (const block of ['center', 'end']) for (const how of ['click', 'showPopover']) {
    b.scrollIntoView({ block });
    if (how === 'click') b.click(); else p.showPopover();
    const box = (r) => ({ l: r.left, t: r.top, r: r.right, b: r.bottom });
    out.push({ id: p.id + ' (' + block + ', ' + how + ')', open: p.matches(':popover-open'), chip: box(b.getBoundingClientRect()), box: box(p.getBoundingClientRect()), w: innerWidth, h: innerHeight });
    if (p.matches(':popover-open')) p.hidePopover();
  }
}
document.getElementById('out').textContent = JSON.stringify(out);
</script>`;

// The page with the page test's own data, drawn once (lit keeps the document it was loaded with).
async function pageHtml() {
  const dom = new JSDOM(shell);
  globalThis.document = dom.window.document;
  document.querySelector('script').remove();
  const { draw } = await import('../template.mjs');
  draw(document.querySelector('main'), view(fake, {}));
  return dom.serialize().replace('</body>', `${PROBE}</body>`);
}
const HTML = BIN ? await pageHtml() : '';

function measure(t, width) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobq-layout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'page.html');
  fs.writeFileSync(file, HTML);
  const r = spawnSync(BIN, ['--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${path.join(dir, 'profile-chromium')}`,
    `--window-size=${width},900`, '--virtual-time-budget=1000', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', env: childEnv(dir), timeout: 60_000 });
  const json = r.stdout.match(/<pre id="out">(.*?)<\/pre>/s)?.[1];
  assert.ok(json, `${BIN} printed no measures (exit ${r.status}): ${r.stderr.slice(-600)}`);
  return JSON.parse(new JSDOM(`<p>${json}</p>`).window.document.querySelector('p').textContent);
}

for (const width of [360, 570, 1280]) {
  test(`at ${width} px every popover opens beside its button, inside the window (#325)`, { skip: !BIN && 'no Playwright chromium (PLAYWRIGHT_BROWSERS_PATH): a job that needs browser has one', timeout: 90_000 }, async (t) => {
    const all = measure(t, width);
    assert.ok(all.length >= 8, `only ${all.length} popovers measured`);
    assert.ok(all.some((m) => m.id.startsWith('lacks-')), 'a "not here" chip was measured');
    assert.ok(all.some((m) => m.id.endsWith('(end, click)') && m.box.b <= m.chip.t + 8), 'one opened above its button');
    const bad = [];
    for (const { id, open, chip, box, w, h } of all) {
      const why = [];
      if (!open) why.push('did not open');
      if (box.l < -0.5 || box.t < -0.5 || box.r > w + 0.5 || box.b > h + 0.5) why.push('outside the window');
      if (!(Math.abs(box.t - chip.b) <= 8 || Math.abs(chip.t - box.b) <= 8)) why.push('not under or above its button');
      if (!(box.l < chip.r && box.r > chip.l)) why.push('not beside its button');
      if (why.length) bad.push(`${id}: ${why.join(', ')} (button ${JSON.stringify(chip)}, popover ${JSON.stringify(box)}, window ${w}×${h})`);
    }
    assert.deepEqual(bad, []);
  });
}
