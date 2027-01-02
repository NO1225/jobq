// Development tool only. Run npm ci for jsdom first.
// The page with made-up data: node bin/page-preview.mjs [lane=bugs] > preview.html
// It uses the page test's own data on purpose: the picture shows exactly what the test checks.
// With `calm`, an ordinary day of that data, no warnings: the README's picture (docs/page.png).
import { JSDOM } from 'jsdom';
import { shell, view } from '../page.mjs';
import { calm, fake } from '../test/fake-state.mjs';

const arg = process.argv[2] ?? '';
const dom = new JSDOM(shell);
globalThis.document = dom.window.document;
document.querySelector('script').remove();
const { draw } = await import('../template.mjs');
draw(document.querySelector('main'), arg === 'calm' ? view(calm, {}) : view(fake, Object.fromEntries(new URLSearchParams(arg))));
process.stdout.write(dom.serialize());
