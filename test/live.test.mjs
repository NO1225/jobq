import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { fake } from './fake-state.mjs';
import * as page from '../page.mjs';

const { window } = new JSDOM('<main></main><p role="status"></p>', { url: 'http://localhost/?lane=bugs', pretendToBeVisual: true });
const doc = globalThis.document = window.document;
const main = doc.querySelector('main');

test('only the elapsed text changes, then one row leaves and another joins without disturbing selection', async () => {
  const { draw } = await import('../template.mjs');
  const s = structuredClone(fake);
  s.running[0].cmd = '<script>alert("x")</script>';
  draw(main, page.view(s));
  assert.equal(main.querySelector('.job details.cmd code').textContent, s.running[0].cmd); // the full command, a click away (#175 d)
  assert.equal(main.querySelector('script'), null);
  const code = main.querySelector('.job .last'); // its last line, selected
  const range = doc.createRange();
  range.selectNodeContents(code);
  window.getSelection().addRange(range);
  const elements = [...main.querySelectorAll('*')];
  const observer = new window.MutationObserver(() => {});
  observer.observe(main, { subtree: true, childList: true, characterData: true, attributes: true });
  s.running[0].started -= 60000;
  draw(main, page.view(s));
  // Its time's text and its progress bar's width (#175), nothing else.
  const changed = observer.takeRecords();
  const [text, ...attrs] = changed;
  assert.equal(text.target.parentElement, main.querySelector('.time > span'));
  assert.equal(text.target.data, '15 m of ~20 m');
  // and the two attributes that carry it: its progress bar's width, its Cancel's confirm (#175).
  assert.deepEqual(attrs.map((r) => [r.type, r.attributeName, r.target]), [['attributes', 'style', main.querySelector('.time .bar i')], ['attributes', 'data-ask', main.querySelector('[data-post="/api/jobs/812/cancel"]')]]);
  assert.equal(attrs[0].target.style.width, '75%');
  assert.match(attrs[1].target.dataset.ask, /It has run 15 m;/);
  assert.equal(window.getSelection().toString(), code.textContent);
  const updated = main.querySelectorAll('*');
  assert.equal(elements.length, updated.length);
  elements.forEach((el, i) => assert.equal(el, updated[i]));
  const select = main.querySelector('select');
  select.value = 'bugs';
  select.focus();
  const rows = [...main.querySelectorAll('.job')];
  s.running.splice(1, 1);
  s.running.unshift({ ...s.running[0], id: 999 });
  draw(main, page.view(s));
  const after = main.querySelectorAll('.job');
  assert.equal(after.length, rows.length);
  assert.equal(after[1], rows[0]);
  assert.equal(rows[1].isConnected, false);
  assert.match(after[0].textContent, /#999/);
  rows.slice(2).forEach((row, i) => assert.equal(row, after[i + 2]));
  assert.equal(doc.activeElement, select);
  assert.equal(select.value, 'bugs');
});

test('poll only while visible, recover from failures, update filters and refresh after a JSON control', async () => {
  const { start } = await import('../live.mjs');
  const calls = [];
  let tick, failure = false;
  window.setInterval = (fn, ms) => { assert.equal(ms, 5000); tick = fn; };
  window.fetch = async (url, opts) => {
    calls.push([String(url), opts]);
    if (failure) throw Error('offline');
    return Response.json({ ...page.view(fake, { lane: 'bugs' }), version: 'v1' });
  };
  const settled = () => new Promise(resolve => setImmediate(resolve));
  Object.defineProperty(doc, 'hidden', { value: true, writable: true });
  start(window);
  await settled();
  assert.equal(calls.length, 0);
  doc.hidden = false;
  doc.dispatchEvent(new window.Event('visibilitychange'));
  await settled();
  assert.equal(calls[0][0], '/api/view?lane=bugs');
  failure = true;
  await tick();
  assert.match(calls[1][0], /since=v1/);
  const status = doc.querySelector('[role=status]');
  assert.match(status.textContent, /server not answering since \d\d:\d\d/);
  assert.ok(main.querySelector('.job'));
  failure = false;
  await tick();
  assert.equal(status.textContent, '');
  main.querySelector('select').value = 'search';
  main.querySelector('form').requestSubmit();
  await settled();
  assert.equal(window.location.search, '?lane=search');
  assert.equal(calls.at(-1)[0], '/api/view?lane=search');
  const asked = [];
  window.confirm = (m) => (asked.push(m), true); // To front asks first (#175): the page cannot undo it
  main.querySelector('[data-post$="/front"]').click();
  await settled();
  assert.deepEqual(asked, ['Move #818 (spec, bugs) to the front? It goes before every other waiting normal job; the page cannot undo it.']);
  assert.equal(calls.at(-2)[1].method, 'POST');
  assert.equal(calls.at(-2)[1].headers['content-type'], 'application/json');
  assert.equal(calls.at(-2)[1].body, '{}');
  assert.match(calls.at(-1)[0], /^\/api\/view/);
  doc.hidden = true;
  doc.dispatchEvent(new window.Event('visibilitychange'));
  const count = calls.length;
  await tick();
  assert.equal(calls.length, count);
});

const settle = () => new Promise(resolve => setImmediate(resolve));
async function client(state = fake) {
  return clientAt(() => Date.now(), state);
}
async function clientAt(now, state = fake) {
  const { start } = await import('../live.mjs');
  const w = new JSDOM(page.shell, { url: 'http://localhost/', pretendToBeVisual: true }).window;
  const calls = [], alerts = [];
  const v = page.view(state);
  const c = {
    v, calls, alerts, doc: w.document, FormData: w.FormData, history: w.history, reloads: 0,
    document: w.document, location: { get search() { return w.location.search; }, reload() { c.reloads++; } },
    setInterval(fn) { c.tick = fn; },
    Date: { now },
    answer: () => Response.json(v),
    fetch(url, opts) { calls.push({ url, ...opts }); return c.answer(url); },
    alert(msg) { alerts.push(msg); }, confirm: () => true,
    status: w.document.querySelector('[role=status]'),
    hide() {
      Object.defineProperty(w.document, 'hidden', { value: true });
      w.document.dispatchEvent(new w.Event('visibilitychange'));
    },
  };
  start(c);
  await settle();
  return c;
}

test('304 leaves the DOM alone and clears the outage using server time', async () => {
  const c = await client();
  const job = c.doc.querySelector('.job');
  c.answer = () => { throw Error('network'); };
  await c.tick();
  assert.equal(c.status.textContent, 'server not answering since ' + c.v.clock);
  c.answer = () => new Response(null, { status: 304 });
  await c.tick();
  assert.equal(c.status.textContent, '');
  assert.equal(c.doc.querySelector('.job'), job);
});

test('a late poll cannot draw over a new filter or overlap a timer poll', async () => {
  const c = await client();
  const old = Promise.withResolvers();
  c.answer = () => old.promise;
  const pending = c.tick();
  const overlap = c.tick();
  assert.equal(c.calls.length, 2);
  c.answer = () => Response.json({ ...c.v, recent: [] });
  c.doc.querySelector('select').value = 'bugs';
  c.doc.querySelector('form').requestSubmit();
  await settle();
  assert.equal(c.calls.at(-1).url, '/api/view?lane=bugs');
  assert.equal(c.doc.querySelector('tbody'), null);
  old.resolve(Response.json(c.v));
  await Promise.all([pending, overlap]);
  assert.equal(c.doc.querySelector('tbody'), null);
});

test('hiding the tab aborts a request already in flight', async () => {
  const c = await client();
  const pending = c.tick();
  const signal = c.calls.at(-1).signal;
  assert.equal(signal.aborted, false);
  c.hide();
  assert.equal(signal.aborted, true);
  await pending;
});

test('a hung poll is aborted after ten seconds and the next poll recovers', async t => {
  const c = await client();
  const timeout = new AbortController();
  const delays = [];
  t.mock.method(AbortSignal, 'timeout', ms => { delays.push(ms); return timeout.signal; });
  const response = Promise.withResolvers();
  c.answer = () => response.promise;
  const pending = c.tick();
  assert.deepEqual(delays, [10000]);
  timeout.abort();
  assert.equal(c.calls.at(-1).signal.aborted, true);
  response.reject(Error('timeout'));
  await pending;
  assert.match(c.status.textContent, /server not answering/);
  c.answer = () => Response.json(c.v);
  await c.tick();
  assert.equal(c.status.textContent, '');
});

test('a failed control alerts, and a button made current during its POST stays disabled', async () => {
  const c = await client();
  const post = Promise.withResolvers();
  const s = structuredClone(fake);
  s.machines[0].on = false;
  c.answer = url => url.startsWith('/api/view') ? Response.json(page.view(s)) : post.promise;
  const b = c.doc.querySelector('[data-post="/api/machines/tower/off"]');
  b.click();
  assert.ok(b.disabled);
  await c.tick();
  assert.ok(b.classList.contains('current'));
  post.resolve(new Response('refused', { status: 409 }));
  await settle();
  assert.deepEqual(c.alerts, ['refused']);
  assert.equal(b.disabled, true);
});

test('a refused control re-enables its button when the view does not change', async () => {
  const c = await client();
  c.answer = url => url.startsWith('/api/view') ? new Response(null, { status: 304 }) : new Response('refused', { status: 409 });
  const b = c.doc.querySelector('[data-post="/api/machines/tower/off"]');
  assert.equal(b.classList.contains('current'), false);
  const before = c.doc.querySelector('main').innerHTML;
  b.click();
  assert.equal(b.disabled, true);
  await settle();
  await settle();
  assert.deepEqual(c.alerts, ['refused']);
  assert.equal(c.calls.at(-1).url, '/api/view?since=' + c.v.version);
  assert.equal(b.isConnected, true);
  assert.equal(b.disabled, false);
  assert.equal(c.doc.querySelector('main').innerHTML, before);
});

test('invalid JSON and rendering failures have distinct banners', async () => {
  const c = await client();
  c.answer = () => new Response('not json');
  await c.tick();
  assert.match(c.status.textContent, /invalid JSON/);
  c.answer = () => Response.json({ ...c.v, machines: null });
  await c.tick();
  assert.match(c.status.textContent, /cannot display/);
});

test('a client code change reloads once, ordinary data changes do not', async () => {
  const c = await client();
  assert.match(c.v.client, /^[a-f0-9]{64}$/);
  c.answer = () => Response.json({ ...c.v, version: 'changed' });
  await c.tick();
  assert.equal(c.reloads, 0);
  c.answer = () => Response.json({ ...c.v, client: 'new' });
  await c.tick();
  await c.tick();
  assert.equal(c.reloads, 1);
});

// #146 review (B1, #82): a tile's lacks list is keyed by name: one that goes leaves the others' nodes.
test('a capability a machine gains leaves the other lacking ones in place', async () => {
  const { draw } = await import('../template.mjs');
  const root = document.createElement('main');
  const s = structuredClone(fake);
  const li = (name) => [...root.querySelector('.tile .lacks').children].find((x) => x.querySelector('b').textContent === name);
  draw(root, page.view(s));
  const android = li('android-sdk');
  assert.ok(li('xcode') && android);
  s.machines[0].caps.find((c) => c.name === 'xcode').ok = true; // the first lacking one goes
  draw(root, page.view(s));
  assert.equal(li('xcode'), undefined);
  assert.equal(li('android-sdk'), android);
});

test('GitHub warnings and controls reflect only the reported state and offered capabilities', async () => {
  const { draw } = await import('../template.mjs');
  const root = document.createElement('main');
  const s = structuredClone(fake);
  const machine = s.machines[0];
  for (const [state, warning, login, canPush] of [
    ['login', /not logged in to GitHub.*cannot run gh-push jobs/, true, false],
    ['repo', /missing repo scope.*cannot run gh-push jobs/, true, false],
    ['workflow', /pushes changing \.github\/workflows will fail/, true, true],
    ['missing', /gh missing or broken.*jobq install/, false, false],
    ['checking', /checking GitHub login/, false, false],
    ['pending', /waiting for GitHub device code/, false, true],
    ['ok', null, false, true],
    [undefined, null, false, false],
  ]) {
    // Only the state, a pending login's code and the request flag are the page's; any other field stays out.
    machine.github = state && { state, canPush, ...(state !== 'pending' && { code: 'NOTSHOWN' }), output: 'PRIVATE', token: 'PRIVATE' };
    machine.caps = [{ name: 'gh-push', ok: canPush, why: canPush ? '' : 'its GitHub login cannot push' }];
    const v = page.view(s);
    assert.doesNotMatch(JSON.stringify(v), /PRIVATE|NOTSHOWN/);
    draw(root, v);
    const tile = root.querySelector('.tile');
    const notice = tile.querySelector('.github');
    if (warning) assert.match(notice?.textContent ?? '', warning);
    else assert.equal(notice, null);
    const b = tile.querySelector('[data-post$="/github"]');
    assert.equal(!!b, login, state);
    if (login) assert.equal(b.textContent, 'Log in to GitHub');
    // What keeps it from pushing, or from installing gh, warns; a check or a login under way does not.
    assert.equal(!!notice?.querySelector('.warn'), ['login', 'repo', 'workflow', 'missing'].includes(state), state);
    assert.equal([...tile.querySelectorAll('.caps > .chip:not(.not)')].some((c) => c.textContent === 'gh-push'), canPush); // a chip: what it can run
  }
  // A tab that opens while a login is requested draws its button disabled, saying why.
  machine.github = { state: 'login', canPush: false, requested: true };
  draw(root, page.view(s));
  const b = root.querySelector('[data-post$="/github"]');
  assert.equal(b.disabled, true);
  // #175 (d): said beside it, not only in a title a disabled button never shows to a tap or a key.
  assert.equal(b.title, '');
  assert.match(b.nextElementSibling.textContent, /login requested/);
});

test('GitHub login waits for the worker, displays only the pending device code, then clears it', async () => {
  const s = structuredClone(fake);
  const m = s.machines[0];
  m.github = { state: 'login', canPush: false };
  const c = await client(s);
  const b = c.doc.querySelector('[data-post="/api/machines/tower/github"]');
  assert.ok(b);
  // The server keeps the request until the worker's next beat, and says so in the view: a poll
  // that shows it while the POST is still out keeps the button disabled after the POST ends.
  const post = Promise.withResolvers();
  c.answer = url => url.startsWith('/api/view') ? Response.json(page.view(s)) : (m.github.requested = true, post.promise);
  b.click();
  await c.tick();
  post.resolve(Response.json({ requested: true }));
  await settle();
  await settle();
  assert.equal(b.disabled, true);
  assert.match(b.nextElementSibling.textContent, /requested/); // said beside it (#175 d)
  b.click();
  await settle();
  const posts = c.calls.filter(x => x.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/api/machines/tower/github');
  assert.equal(posts[0].headers['content-type'], 'application/json');
  assert.equal(posts[0].body, '{}');
  m.github = { state: 'pending', canPush: false, code: 'ABCD-2345' };
  await c.tick();
  assert.equal(b.isConnected, false);
  const link = c.doc.querySelector('.github a');
  assert.equal(link.href, 'https://github.com/login/device');
  assert.equal(link.target, '_blank');
  assert.equal(link.rel, 'noopener');
  assert.equal(c.doc.querySelector('.github code').textContent, 'ABCD-2345');
  m.github.state = 'ok';
  await c.tick();
  assert.doesNotMatch(c.doc.body.textContent, /ABCD-2345/);
  assert.equal(c.doc.querySelector('.github'), null);
  assert.doesNotMatch(JSON.stringify(page.view(s)), /ABCD-2345/);
});

test('a rejected login can be retried and an offline machine offers no login', async () => {
  const s = structuredClone(fake);
  s.machines[0].github = { state: 'login', canPush: false };
  const c = await client(s);
  c.answer = url => url.startsWith('/api/view') ? Response.json(page.view(s)) : Response.json({ error: 'offline' }, { status: 409 });
  const b = c.doc.querySelector('[data-post$="/github"]');
  assert.ok(b);
  b.click();
  await settle();
  assert.match(c.alerts[0], /offline/);
  assert.equal(b.disabled, false);
  Object.assign(s.machines[0], { online: false, github: undefined }); // the server's view of an offline machine
  await c.tick();
  assert.equal(c.doc.querySelector('[data-post$="/github"]'), null);
});


// #175 (c): the header says how fresh the page is, from the browser's own clock: "updated N s ago",
// amber past 15 s (a frozen page shows), on every poll tick, a 304 too; no second timer.
test('the header says "updated N s ago", amber past 15 s, a 304 counting as fresh (#175)', async () => {
  let t = 1_000_000;
  const c = await clientAt(() => t);
  const ago = c.doc.querySelector('.ago');
  assert.deepEqual([ago.textContent, ago.classList.contains('warn')], ['updated 0 s ago', false]);
  c.answer = () => { throw Error('network'); };
  t += 10_000;
  await c.tick();
  assert.deepEqual([ago.textContent, ago.classList.contains('warn')], ['updated 10 s ago', false]);
  t += 4_000;
  await c.tick();
  assert.deepEqual([ago.textContent, ago.classList.contains('warn')], ['updated 14 s ago', false]);
  t += 2_000;
  await c.tick();
  assert.deepEqual([ago.textContent, ago.classList.contains('warn')], ['updated 16 s ago', true]);
  t += 4_000;
  await c.tick();
  assert.deepEqual([ago.textContent, ago.classList.contains('warn')], ['updated 20 s ago', true]);
  t += 100_000;
  await c.tick();
  assert.equal(ago.textContent, 'updated 2 m ago');
  c.answer = () => new Response(null, { status: 304 });
  t += 5_000;
  await c.tick();
  assert.deepEqual([ago.textContent, ago.classList.contains('warn')], ['updated 0 s ago', false]);
  assert.equal(c.doc.querySelector('.ago'), ago); // the same node: a redraw never resets it
  // The wall clock (#175 c review): a phone woken after hours says so at once, amber, before the poll
  // it starts answers (a monotonic clock stops in device sleep); a clock set back says 0 s, never less.
  c.answer = () => new Promise(() => {});
  Object.defineProperty(c.doc, 'hidden', { value: true, writable: true });
  c.doc.dispatchEvent(new c.doc.defaultView.Event('visibilitychange'));
  t += 3 * 3_600_000;
  c.doc.hidden = false;
  c.doc.dispatchEvent(new c.doc.defaultView.Event('visibilitychange'));
  assert.deepEqual([ago.textContent, ago.classList.contains('warn')], ['updated 180 m ago', true]);
  const back = await clientAt(() => t);
  back.answer = () => { throw Error('network'); };
  t -= 60_000;
  await back.tick();
  assert.equal(back.doc.querySelector('.ago').textContent, 'updated 0 s ago');
});
