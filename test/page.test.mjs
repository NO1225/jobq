import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { shell, view, notNow } from '../page.mjs';
import { settingsText } from '../outcome.mjs';
import { fake } from './fake-state.mjs';

globalThis.document = new JSDOM().window.document;
const { draw } = await import('../template.mjs');
const hm = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); // the page's clock

// What an explanation button opens (#175 d): its popover's text, or undefined.
// An element's text as drawn: without its popovers' (#175 d).
const seen = (el) => { const c = el.cloneNode(true); for (const p of c.querySelectorAll('[popover]')) p.remove(); return c.textContent; };
const about = (root, el) => [...root.querySelectorAll('[popover]')].find((p) => p.id === el.getAttribute('popovertarget'))?.textContent;

// Serialize the real DOM without lit's internal marker comments.
function dom(state, filters) {
  const main = document.createElement('main');
  draw(main, view(state, filters));
  return main;
}
function render(state, filters) {
  return dom(state, filters).innerHTML.replace(/<!--.*?-->/gs, '');
}

test('the page escapes everything from a job or a log, and has no other script than its own', () => {
  const s = structuredClone(fake);
  s.running[0].lastLine = '<img src=x onerror=alert(1)> & "q"';
  s.running[0].cmd = "echo '<b>'";
  s.machines[0].name = 'lap<top>';
  s.lanes[0].name = 'bu"gs';
  const main = dom(s);
  assert.equal(main.querySelector('img, script, top, code b, [onerror]'), null);
  const line = main.querySelector('.line .last');
  assert.equal(line.textContent, s.running[0].lastLine);
  assert.equal(about(main, line.parentElement.querySelector('button')), s.running[0].lastLine); // #175 (d): the whole line a tap away (#213: beside it)
  assert.equal(main.querySelector('.job details.cmd code').textContent, s.running[0].cmd);
  assert.equal(main.querySelector('h3').textContent, s.machines[0].name);
  assert.ok(main.querySelector('[data-post="/api/lanes/bu%22gs/pause"]'));
});

test('the page: refresh, a tile per machine with its switches, lane pause, job controls, history filters', () => {
  const html = render(fake, { lane: 'bugs' });
  assert.match(html, /<option selected="">bugs<\/option>/);
  assert.match(html, /<option>search<\/option>/); // the filter's values come from the server, all of them (search is only there)
  assert.doesNotMatch(html, /refreshes every/); // #175: "updated N s ago" says it instead (live.mjs)
  assert.doesNotMatch(shell, /location\.reload/);
  assert.match(html, /<form class="filters" method="get">/);
  const tiles = html.match(/<section class="tile [^"]+">.*?<\/section>/gs);
  assert.equal(tiles.length, fake.machines.length);
  for (const [i, m] of fake.machines.entries()) {
    assert.ok(tiles[i].includes(`<h3>${m.name}</h3>`));
    assert.ok(tiles[i].includes(`popovertarget="actions-${m.name}"`));
    const menu = tiles[i].match(/<div popover="" style="position-anchor: --actions-[^"]+" id="([^"]+)">(.*?)<\/div>/s); // #325: anchored to its button by name
    assert.equal(menu[1], `actions-${m.name}`);
    const buttons = [...menu[2].matchAll(/<button ([^>]+)>([^<]+)<\/button>/g)];
    assert.deepEqual(buttons.map((b) => b[2]), ['On', 'Off', 'Off now']);
    for (const [n, action] of ['on', 'off', 'off?now=1'].entries()) {
      assert.ok(buttons[n][1].includes(`data-post="/api/machines/${m.name}/${action}"`));
      assert.equal(buttons[n][1].includes('disabled'), n === (m.on ? 0 : 1));
    }
    assert.match(buttons[1][1], /data-ask="Turn .* off\?/);
    assert.match(buttons[2][1], /danger.*data-ask="Turn .* off now\?/);
  }
  assert.match(html, /data-post="\/api\/lanes\/refactor\/resume"/);
  assert.match(html, /data-post="\/api\/lanes\/bugs\/pause"/);
  assert.match(html, /data-post="\/api\/jobs\/818\/front"/);
  assert.match(html, /data-post="\/api\/jobs\/812\/cancel"/);
  // History is what the server gave (it filters in SQL); the page does not filter again.
  const hist = html.slice(html.indexOf('<h2 id="history">History'));
  assert.deepEqual([...hist.matchAll(/>#(\d+)</g)].map((x) => x[1]), fake.recent.map((j) => String(j.id)));
  assert.match(html, /last seen 12 m ago/);
  assert.match(html, /throttling/);
});

test('a machine whose worker cannot run jobs says why on its tile (#180)', () => {
  const s = structuredClone(fake);
  s.machines[0].cannot = 'no csc.exe in C:\\W\\Microsoft.NET (.NET Framework 4)';
  const tile = dom(s).querySelector('section.tile');
  const flag = [...tile.querySelectorAll('header .warn')].find((x) => x.textContent.startsWith('cannot run jobs'));
  assert.equal(flag?.textContent, 'cannot run jobs: no csc.exe in C:\\W\\Microsoft.NET (.NET Framework 4)');
  assert.equal([...dom(fake).querySelectorAll('header .warn')].some((x) => x.textContent.startsWith('cannot run jobs')), false);
});

test('a machine taken whole shows by which job: one running, or one it drains for (#46)', () => {
  const s = structuredClone(fake);
  assert.doesNotMatch(render(s), /held whole/);
  s.running.find((j) => j.id === 815).exclusive = true;
  const held = (state) => {
    const main = dom(state);
    const b = main.querySelector('.tile header .explain');
    const h3 = b.parentElement.querySelector(':scope > h3');
    return [h3.textContent, h3.nextElementSibling === b.previousElementSibling, b.previousElementSibling.className, b.previousElementSibling.textContent, b.className, b.textContent, about(main, b)];
  };
  assert.deepEqual(held(s), ['tower', true, 'state', 'on', 'explain warn', 'held whole by #815', 'it runs nothing else until #815 ends']);
  const q = structuredClone(fake);
  q.queued.find((j) => j.id === 818).exclusive = true;
  assert.deepEqual(held(q), ['tower', true, 'state', 'on', 'explain warn', 'held whole by #818 (draining)', 'until #818 has run it starts only jobs that end before it']);
  const by = q.now + 20 * 60_000;
  q.queued.find((j) => j.id === 818).place.drain = { since: q.now, until: by }; // #385
  assert.equal(held(q).at(-1), `until #818 has run it starts only jobs that end before it, by ~${hm(by)}`);
  q.queued.find((j) => j.id === 818).place.drain.until = q.now; // past: nothing fits before it any more
  assert.equal(held(q).at(-1), 'until #818 has run it starts no job behind it');
});

test('the overview counts running jobs and the jobs waiting for a machine, shows draining until idle and warns about memory and disk', () => {
  const s = structuredClone(fake);
  const html = render(s);
  assert.match(html, /<h3>tower<\/h3><span class="state">on<\/span>/);
  assert.match(html, /<b>3<\/b> running · /);
  assert.match(html, /<h3>pc<\/h3><span class="state">draining<\/span>/);
  assert.match(html, /<h3>pad<\/h3><span class="state">offline<\/span><span class="seen">last seen 12 m ago<\/span>/);
  assert.match(html, /class="warn">97%/);
  assert.match(html, /class="warn">18 GB/);
  s.running = [];
  assert.match(render(s), /<h3>pc<\/h3><span class="state">off<\/span>/);
});

// #449: which machine has another settings file than the others.
test('a machine with other run settings than at least two others says so and names them; two against two says nothing (#449)', () => {
  const says = (...shas) => {
    const all = shas.map((sha, i) => ({ name: 'abcde'[i], settings: sha ? { file: 'job-env.sh', sha } : null }));
    return all.map((m) => settingsText(m, all));
  };
  assert.deepEqual(says('1', '1', '1', '1'), ['', '', '', '']);
  assert.deepEqual(says('1', '1', '1', '2'), ['', '', '', 'other run settings than a, b, c (job-env.sh)']);
  assert.deepEqual(says('1', '1', '2', '3'), ['', '', 'other run settings than a, b (job-env.sh)', 'other run settings than a, b (job-env.sh)']);
  for (const nothing of [['1', '1', '2', '2'], ['1', '2'], ['1', '2', '3'], ['1', '1', null, null], [null, null]]) assert.deepEqual(says(...nothing), nothing.map(() => ''));
  const s = structuredClone(fake);
  const [other, ...rest] = s.machines;
  for (const m of s.machines) Object.assign(m, { online: true, settings: { file: 'job-env.sh', sha: m === other ? '2' : '1' } });
  assert.ok(rest.length > 1);
  const text = `other run settings than ${rest.map((m) => m.name).join(', ')} (job-env.sh)`;
  assert.deepEqual([...dom(s).querySelectorAll('.tile header')].map((x) => x.textContent.includes(text)), s.machines.map((m) => m === other));
});

// #446: the tile, the summary and a waiting job say that a machine is short of memory, and until when.
test('a machine short of memory says so on its tile and in the summary, a job that waits for it on its row (#446)', () => {
  const s = structuredClone(fake);
  const until = s.now + 5 * 60_000;
  const hm = new Date(until).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  s.machines[0].shortUntil = until;
  const text = `short of memory: takes no new job, until ${hm} at the earliest`;
  assert.ok(view(s).machines[0].warns.some((x) => x.text === text));
  const d = dom(s);
  assert.equal([...d.querySelectorAll('.tile')][0].querySelector('header').textContent.includes(text), true);
  assert.equal([...dom(fake).querySelectorAll('header')].some((x) => x.textContent.includes('short of memory')), false);
  const memory = (machine, u = until) => ({ machine, cores: 4, kind: 'memory', until: u });
  const place = (why) => ({ machine: 'tower', start: until, shownEnd: until + 60_000, why });
  assert.equal(notNow(place([memory('tower'), { machine: 'mac', kind: 'lacks', what: 'has no dotnet' }])), `the tower is short of memory: it takes no new job until ~${hm} at the earliest`);
  // Every machine that fits it: said, so nobody takes it for a fault.
  assert.equal(notNow(place([memory('tower'), { machine: 'tower', kind: 'later', starts: until, ends: until, on: 'tower', onEnds: until }, memory('mac', until + 60_000), { machine: 'pad', kind: 'lacks', what: 'has no dotnet' }])).split('; ')[0],
    `every machine that fits it is short of memory and takes no new job: the tower until ~${hm}, the mac until ~${new Date(until + 60_000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}, at the earliest`);
});

// #444: nothing clears a machine's browsers by itself, so the page says when they take much room.
test('a machine whose browser folder is over 6 GB says so on its tile and in its warnings (#444)', () => {
  const s = structuredClone(fake);
  const tower = (gb) => { s.machines[0].vitals.browsersGB = gb; return view(s).machines[0]; };
  assert.equal(tower(6).browsersGB, '');
  assert.ok(!tower(6).warns.some((x) => /browsers/.test(x.text)));
  assert.equal(tower(6.3).browsersGB, 'browsers take 6.3 GB');
  assert.ok(tower(6.3).warns.some((x) => x.text === 'browsers take 6.3 GB'));
  assert.match(render(s), /class="warn">browsers take 6\.3 GB</);
});

// The colour the page's own CSS gives el (light theme). jsdom 26's getComputedStyle ignores
// specificity (the last matching rule wins), so this applies the cascade itself: of the shell's style
// rules setting prop on el, the most specific wins, then the later; none: its parent's for color
// (inherited), else null. (A shorthand such as border with a var() is not expanded: border-color reads
// only a rule's own border-color.)
const sheet = new JSDOM(shell).window.document.styleSheets[0];
const varsOf = (css) => Object.fromEntries([...css.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const rootVars = varsOf(sheet.cssRules.find((r) => r.selectorText === ':root').cssText);
const darkVars = { ...rootVars, ...varsOf(sheet.cssRules.find((r) => /prefers-color-scheme: dark/.test(r.cssText)).cssText) };
function specificity(sel) {
  const s = sel.replace(/::[\w-]+/g, '');
  const n = (re) => (s.match(re) || []).length;
  return [n(/#[\w-]+/g), n(/\.[\w-]+|\[[^\]]*\]|:[\w-]+/g), n(/(?:^|[\s>+~])[a-z][\w-]*/gi)];
}
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
function colourOf(el, prop = 'color', vars = rootVars) {
  let best = null;
  for (const r of sheet.cssRules) {
    const v = r.selectorText && r.style.getPropertyValue(prop);
    if (!v) continue;
    for (const sel of r.selectorText.split(',').map((x) => x.trim())) {
      const sp = specificity(sel);
      if (el.matches(sel) && (!best || compare(sp, best.sp) >= 0)) best = { sp, v };
    }
  }
  if (!best) return prop === 'color' && el.parentElement ? colourOf(el.parentElement, prop, vars) : null;
  return best.v.replace(/var\((--[\w-]+)\)/, (_, k) => vars[k]);
}

// #175 finding 3: .tile b (0,1,1) beat .warn (0,1,0), so a RAM, swap, disk or CPU warning showed
// in plain ink. A warned value is amber and says so in a word too, not by colour alone.
test('a tile\'s warned values are amber and say why in a word: RAM high, swap growing, disk low, no CPU reading', () => {
  const s = structuredClone(fake);
  s.machines[0].vitals = { ...s.machines[0].vitals, swapMB: 512, swapGrowing: true, cpuTemp: null, cpuTempWhy: 'file stale' };
  const main = document.body.appendChild(dom(s));
  try {
    const tile = (name) => [...main.querySelectorAll('.tile')].find((x) => x.querySelector('h3').textContent === name);
    const value = (name, label) => [...tile(name).querySelectorAll('.vitals span')].find((x) => x.firstChild.textContent.trim() === label).querySelector('b');
    for (const [name, label, text] of [['mac', 'RAM', '97% high'], ['mac', 'Disk free', '18 GB low'], ['tower', 'Swap', '512 MB growing'], ['tower', 'CPU', 'no reading (file stale)']]) {
      const b = value(name, label);
      assert.equal(b.textContent, text, `${name} ${label}`);
      assert.equal(colourOf(b), rootVars['--warn'], `${name} ${label} is amber`);
    }
    for (const [name, label, text] of [['tower', 'RAM', '58%'], ['tower', 'Disk free', '212 GB']]) {
      assert.equal(value(name, label).textContent, text);
      assert.equal(colourOf(value(name, label)), rootVars['--ink'], `${name} ${label} is plain`);
    }
    assert.equal(colourOf(tile('mac').querySelector('.vitals b.hot')), rootVars['--bad']); // 96°: hot stays red
  } finally { main.remove(); }
});

// #175: two measures of load by name, cores held and threads busy; the bar is cores held, its tick
// threads busy. Cores past the budget are amber and say by how much; threads busy only past the load
// rule's loadMax (review: the pc, with none, was amber all the time). No reading, no tick.
test('a tile\'s load: the bar is cores held, its tick threads busy; each past its own limit is amber, in words too (#175)', () => {
  const s = structuredClone(fake);
  Object.assign(s.machines[0], { cores: 34, budget: 30, busy: 20.5 }); // overbooked; the pc's host is busier than its budget (9.8 of 6), it has no loadMax
  s.machines[2].loadMax = 2; // the mac's 3.1 threads are past its 2
  const main = document.body.appendChild(dom(s));
  try {
    const tile = (name) => [...main.querySelectorAll('.tile')].find((x) => x.querySelector('h3').textContent === name);
    const load = (name) => {
      const t = tile(name);
      const bar = t.querySelector('.bar');
      const [cores, busy] = t.querySelectorAll('.load > span');
      return { over: bar.classList.contains('over'), held: bar.querySelector('i').style.width, tick: bar.querySelector('s')?.style.left ?? null,
        cores: cores.textContent, coresColour: colourOf(cores), busy: busy.textContent, busyColour: colourOf(busy) };
    };
    const ink = rootVars['--ink'];
    const warn = rootVars['--warn'];
    assert.deepEqual(load('tower'), { over: true, held: '100%', tick: '68%', cores: '34 of 30 cores held (over by 4)', coresColour: warn, busy: '20.5 of 30 threads busy', busyColour: ink });
    assert.deepEqual(load('pc'), { over: false, held: '67%', tick: '100%', cores: '4 of 6 cores held', coresColour: ink, busy: '9.8 threads busy', busyColour: ink });
    assert.deepEqual(load('mac'), { over: true, held: '0%', tick: '39%', cores: '0 of 8 cores held', coresColour: ink, busy: '3.1 of 2 threads busy (over by 1.1)', busyColour: warn });
    assert.deepEqual(load('pad'), { over: false, held: '0%', tick: null, cores: '0 of 6 cores held', coresColour: rootVars['--dim'], busy: '– threads busy', busyColour: rootVars['--dim'] }); // offline: dimmed
  } finally { main.remove(); }
});

// #175: a capability lost since the last check is amber on the tile, with when, beside the chips.
test('a capability lost since the last check is an amber chip saying when; it stays in the reasons too (#175)', () => {
  const s = structuredClone(fake);
  const went = s.now - 20 * 60_000;
  s.machines[0].caps.find((c) => c.name === 'browser').ok = false;
  Object.assign(s.machines[0].caps.find((c) => c.name === 'browser'), { why: 'chromium gone', lostAt: went });
  const main = document.body.appendChild(dom(s));
  try {
    const caps = main.querySelector('.tile .caps');
    const lost = caps.querySelector('.chip.warn');
    assert.equal(lost.textContent, `browser lost at ${hm(went)}`);
    assert.equal(colourOf(lost), rootVars['--warn']);
    assert.ok([...caps.querySelectorAll('.lacks div')].some((d) => d.textContent === 'browserchromium gone'));
    assert.equal(main.querySelectorAll('.chip.warn').length, 1); // no other tile lost one
  } finally { main.remove(); }
});

// #175 review: polls redraw every 5 s; an open "not here" popover must be the same node after one
// (lit keyed updates, no reload), or it would close. lit binds no open state, so a mark set on the
// node stands in for the browser's (jsdom has no popover API).
test('an open "not here" popover keeps its node across a redraw, with the new reasons in it (#175)', () => {
  const main = document.createElement('main');
  draw(main, view(fake));
  const [chip, pop] = [main.querySelector('.tile .chip.not'), main.querySelector('.tile .lacks')];
  pop.setAttribute('data-open', '');
  const s = structuredClone(fake);
  s.machines[0].busy = 25;
  s.machines[0].caps.find((c) => c.name === 'xcode').why = 'not a mac, still';
  draw(main, view(s));
  assert.equal(main.querySelector('.tile .chip.not'), chip);
  assert.equal(main.querySelector('.tile .lacks'), pop);
  assert.ok(pop.hasAttribute('data-open'));
  assert.ok(pop.textContent.includes('not a mac, still'), pop.textContent);
});

// #175 review: the "not here" chip is a real target (24 px, 32 px on a phone, a pointer); its popover
// opens at it on a phone too (#325: test/layout.test.mjs, in a real browser); a likely count is italic only; vitals read CPU · GPU, then RAM ·
// Swap · Disk free.
test('the "not here" chip is a 24 px target, 32 px on a phone; vitals in two rows; a likely count is not underlined (#175)', () => {
  const main = document.body.appendChild(dom(fake));
  try {
    const chip = main.querySelector('.chip.not');
    assert.deepEqual(['min-height', 'font-size', 'cursor'].map((p) => colourOf(chip, p)), ['24px', '12px', 'pointer']);
    const phone = [...sheet.cssRules].find((r) => r.media?.mediaText === '(max-width: 600px)');
    const rule = (sel) => [...phone.cssRules].find((r) => r.selectorText === sel);
    assert.equal(rule('.chip.not').style.getPropertyValue('min-height'), '32px');
    assert.equal(colourOf(main.querySelector('.est'), 'border-bottom'), null);
    const rows = [...main.querySelector('.tile .vitals').children].map((d) => [...d.children].map((x) => x.firstChild.textContent.trim()));
    assert.deepEqual(rows, [['CPU', 'GPU'], ['RAM', 'Swap', 'Disk free']]);
  } finally { main.remove(); }
});

// #175: an offline tile says it is old: a red border, when it was last seen, its values dimmed, and no
// capabilities (unknown while silent). An off machine that still speaks is grey, its values live.
test('an offline tile: red border, last seen, dimmed values said to be old, no capabilities; an off one is grey (#175)', () => {
  const s = structuredClone(fake);
  s.running = []; // the pc: off, nothing left to drain
  const main = document.body.appendChild(dom(s));
  try {
    const tile = (name) => [...main.querySelectorAll('.tile')].find((x) => x.querySelector('h3').textContent === name);
    const pad = tile('pad');
    assert.equal(pad.querySelector('.state').textContent, 'offline');
    assert.equal(pad.querySelector('.seen').textContent, 'last seen 12 m ago');
    assert.equal(colourOf(pad.querySelector('.seen')), rootVars['--bad']);
    assert.equal(colourOf(pad, 'border-color'), rootVars['--bad']);
    // Dimmed by colour, which keeps its contrast (review: opacity .55 failed it), the bar by opacity.
    assert.equal(colourOf(pad.querySelector('.bar'), 'opacity'), '.55');
    for (const part of ['.load span', '.counts b', '.vitals b']) {
      assert.equal(colourOf(pad.querySelector(part), 'opacity'), null, part);
      for (const vars of [rootVars, darkVars]) assert.equal(colourOf(pad.querySelector(part), 'color', vars), vars['--dim'], part);
    }
    assert.equal(pad.querySelector('.stale').textContent, 'Vitals and capabilities are from before it went silent.');
    assert.equal(pad.querySelector('.caps'), null);
    const pc = tile('pc');
    assert.equal(pc.querySelector('.state').textContent, 'off');
    assert.equal(colourOf(pc.querySelector('.state')), rootVars['--off']);
    assert.equal(colourOf(pc.querySelector('.state'), 'color', darkVars), darkVars['--off']); // light --off is --dim's grey
    assert.equal(colourOf(pc, 'border-color'), null);
    assert.equal(colourOf(pc.querySelector('.vitals b'), 'color'), rootVars['--ink']);
    assert.equal(pc.querySelector('.seen'), null);
    assert.ok(pc.querySelector('.caps'));
  } finally { main.remove(); }
});

// #175: one expected time on a running row. Within it, "14 m of ~20 m" and a bar; past its p90 (the
// plan's end) "over by" in words and amber, never red; red only for no CPU, likely hung, in words.
test('a running row: one expected time and a bar; over is amber "over by"; no CPU is red "likely hung" (#175)', () => {
  const s = structuredClone(fake);
  const main = document.body.appendChild(dom(s));
  try {
    const row = (id) => [...main.querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#' + id);
    const time = (id) => {
      const t = row(id).querySelector('.time');
      const bar = t.querySelector('.bar');
      return { text: t.firstElementChild.textContent, colour: colourOf(t.firstElementChild), bar: bar?.querySelector('i').style.width ?? null,
        barColour: bar && colourOf(bar.querySelector('i'), 'background'), hung: t.querySelector('.hot')?.textContent ?? null };
    };
    const [ink, warn, accent] = [rootVars['--ink'], rootVars['--warn'], rootVars['--accent']];
    assert.deepEqual(time(812), { text: '14 m of ~20 m', colour: ink, bar: '70%', barColour: accent, hung: null });
    assert.deepEqual(time(815), { text: '31 m · over by 13 m (expected ~18 m)', colour: warn, bar: '100%', barColour: warn, hung: 'no CPU for 14 m · likely hung' });
    assert.equal(colourOf(row(815).querySelector('.time .hot')), rootVars['--bad']);
    assert.deepEqual(time(818), { text: '7 m waiting', colour: ink, bar: null, barColour: null, hung: null });
    // Past its estimate, within its p90 (28 m): not over yet, and its full bar says so in words.
    s.running[0].started = s.now - 22 * 60_000;
    assert.deepEqual([view(s).running[0].time, view(s).running[0].progress], ['22 m · past ~20 m, usually done by ~28 m', 100]);
    assert.equal(view(s).running[0].over, false);
    s.running[0].started = s.now - 20 * 60_000;
    assert.equal(view(s).running[0].time, '20 m of ~20 m');
    s.running[0].left = { n: 3, text: 'gating one by one' }; // #341: what it says is left
    assert.equal(view(s).running[0].time, '20 m of ~20 m · gating one by one, 3 left');
    s.running[0].left = null;
    assert.doesNotMatch(main.querySelector('.jobs').textContent, /est \d+ m/); // no second estimate on a running row
  } finally { main.remove(); }
});

// #175: a Cancel says what is lost; To front says the page cannot undo it; where the page may not
// cancel, the button's place says why. Cancel is neutral until pointed at: red is for failures.
test('Cancel and To front ask in full; a refused Cancel says why; Cancel is red only on hover or focus (#175)', () => {
  const main = document.body.appendChild(dom(fake));
  try {
    const ask = (post) => main.querySelector(`[data-post="${post}"]`)?.dataset.ask;
    assert.equal(ask('/api/jobs/812/cancel'), 'Cancel #812 (spec, bugs) on the tower? It has run 14 m; that work is lost.');
    assert.equal(ask('/api/jobs/818/cancel'), 'Cancel #818 (spec, bugs)? It has waited 7 m.');
    assert.equal(ask('/api/jobs/819/front'), 'Move #819 (gate, features) to the front? It goes before every other waiting high job; the page cannot undo it.');
    const gate = [...main.querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#829');
    assert.equal(gate.querySelector('[data-post$="/cancel"]'), null);
    assert.equal(gate.querySelector('.actions .nocancel').textContent, 'a gate on a machine is stopped with a token (jobq cancel), not from the page');
    assert.equal(main.querySelectorAll('.nocancel').length, 1);
    const cancel = main.querySelector('[data-post="/api/jobs/812/cancel"]');
    assert.equal(cancel.className, 'b cancel');
    assert.equal(colourOf(cancel), rootVars['--ink']);
    const hover = [...sheet.cssRules].find((r) => r.selectorText?.split(',').map((x) => x.trim()).includes('.b.cancel:hover'));
    assert.deepEqual([hover.selectorText, hover.style.getPropertyValue('color')], ['.b.cancel:hover, .b.cancel:focus-visible', 'var(--bad)']);
  } finally { main.remove(); }
});

// #175: a priority is a chip only when it is not normal.
test('a row shows its priority only when it is not normal (#175)', () => {
  const chips = (id) => [...dom(fake).querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#' + id).querySelector('.labels')?.textContent ?? '';
  assert.equal(chips(819), 'high');
  assert.equal(chips(818), '');
});

// #175: a machine's browser places full is said once, on its tile, with when the first frees (the
// waiting rows' reason), not on every row.
test('a tile whose browser places are full says when the first frees, from the waiting rows\' reasons (#175)', () => {
  const s = structuredClone(fake);
  const t1 = s.now + 9 * 60_000;
  const t2 = s.now + 5 * 60_000;
  s.queued[2].place.why = [{ machine: 'mac', cores: 4, kind: 'browser', running: 1, max: 1, until: t1 }];
  s.queued[3].place.why = [{ machine: 'mac', cores: 6, kind: 'browser', running: 1, max: 1, until: t2 }, { machine: 'tower', cores: 6, kind: 'browser', running: 2, max: 2, until: t1 }];
  const browsers = Object.fromEntries(view(s).machines.map((m) => [m.name, m.browsers]));
  assert.deepEqual(browsers, { tower: `browser 1 of 2, free ~${hm(t1)}`, pc: 'browser 0 of 1', mac: `browser 0 of 1, free ~${hm(t2)}`, pad: 'browser 0 of 1' });
});

// #175: running and waiting rows are one grid: the same parts in the same places, so the eye scans
// one column for "how long"; wide, five columns and the line under the first four.
test('running and waiting rows share one grid: what, lane, where, time, actions, then the line (#175)', () => {
  const main = dom(fake);
  for (const row of main.querySelectorAll('.job')) {
    assert.deepEqual([...row.children].map((c) => c.className), ['what', 'meta', 'actions', 'line']);
    assert.deepEqual([...row.querySelector('.meta').children].map((c) => c.className.split(' ')[0]), ['lane', 'where', 'time']);
  }
  const media = (text) => [...sheet.cssRules].find((r) => r.media?.mediaText === text && [...r.cssRules].some((x) => x.selectorText === '.job'));
  const rule = (rules, sel) => [...rules].find((r) => r.selectorText === sel);
  const wide = media('(min-width: 1050px)').cssRules;
  assert.match(rule(wide, '.job').cssText, /grid-template-areas: "what lane where time actions" "line line line line actions"/);
  // #175 review: under 1050 px too, lane, where and time sit in fixed columns, so the time starts at
  // one x on every row; the title has its own line. Only a phone stacks them.
  const base = rule(sheet.cssRules, '.job').style;
  assert.equal(base.getPropertyValue('grid-template-columns'), '80px 150px minmax(0, 1fr) auto');
  assert.equal(base.getPropertyValue('grid-template-areas'), '"what what what actions" "lane where time time" "line line line line"');
  // Cells sit at their tops: an opened command moves no other cell (#175 review 2).
  assert.equal(base.getPropertyValue('align-items'), 'start');
  assert.equal(rule(sheet.cssRules, '.job .meta').style.getPropertyValue('display'), 'contents');
  const phone = media('(max-width: 465px)').cssRules;
  assert.equal(rule(phone, '.job').style.getPropertyValue('grid-template-columns'), 'minmax(0, 1fr)');
  assert.equal(rule(phone, '.job .meta').style.getPropertyValue('display'), 'flex');
  // The buttons stay on the first line: a toggle opened under them moves nothing under the pointer.
  assert.equal(rule(sheet.cssRules, '.job .actions').style.getPropertyValue('align-self'), ''); // the grid's align-items: start, once (#207 review)
  // Each toggle is a 24 px target, 32 px on a phone.
  assert.equal(rule(sheet.cssRules, '.job summary').style.getPropertyValue('min-height'), '24px');
  const small = [...sheet.cssRules].filter((r) => r.media?.mediaText === '(max-width: 600px)').map((r) => rule(r.cssRules, '.job summary')).find(Boolean);
  assert.equal(small?.style.getPropertyValue('min-height'), '32px');
});

// #175: an open "why not elsewhere" stays open across polls: lit binds no open, and keeps the node.
test('an open "why not elsewhere" keeps its node and stays open across a redraw (#175)', () => {
  const main = document.createElement('main');
  draw(main, view(fake));
  const d = main.querySelector('details.elsewhere');
  d.open = true;
  const s = structuredClone(fake);
  s.queued[0].place.why[1].ids = [823];
  draw(main, view(s));
  assert.equal(main.querySelector('details.elsewhere'), d);
  assert.equal(d.open, true);
  assert.match(d.textContent, /planned for #823/);
});

test('the time source follows the current plan while queued and the recorded estimate thereafter (#110)', () => {
  const s = structuredClone(fake);
  s.queued[0].place.source = 'history, like jobs, recorded';
  s.queued[0].time_source = 'previous attempt';
  s.running[0].time_source = 'steps, old';
  s.recent[0].time_source = 'scaled, recorded';
  const root = dom(s);
  // #175: on a row, the source is the time's own (one expected time); (d) a tap, a click or a key away.
  const jobs = [...root.querySelectorAll('.job .time')].map((t) => { const b = t.querySelector('.explain'); return b && about(root, b); });
  assert.equal(jobs[s.running.length], 'estimated time from history, like jobs, recorded');
  assert.equal(jobs[0], 'estimated time from steps, old');
  assert.equal(jobs[1], null);
  assert.doesNotMatch(seen(root.querySelector('.jobs')), /time from|previous attempt/);
  // #175: once a job has ended its estimate's source no longer matters.
  assert.doesNotMatch(root.querySelector('tbody tr').textContent, /time from/);
});

test('jobs show reserved or planned cores, elapsed and waiting times, and the full command a click away', () => {
  const main = dom(fake);
  const row = (id) => [...main.querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#' + id);
  const parts = (id) => ['.kind', '.title', '.lane', '.where', '.time > :first-child'].map((q) => row(id).querySelector(q).textContent);
  assert.deepEqual(parts(812), ['spec', 'cart.spec + 1', 'bugs', 'tower · 12 cores', '14 m of ~20 m']);
  // #175 review: one machine slot on every row. A waiting row's likely machine is the plan's guess,
  // "≈" and italic; a binding is said plainly; placed nowhere, "–".
  assert.deepEqual(parts(821), ['unit', 'dotnet test App.Client.Tests · CouponLink', 'bugs', '≈ mac · 4 cores', '4 m waiting']);
  assert.equal(row(821).querySelector('.where').className, 'where est');
  assert.equal(row(812).querySelector('.where').className, 'where');
  // #215: "N cores" on a waiting row is always the planner's. Placed nowhere, the cores it asked for say
  // so ("asks 4 cores"); none asked, "–", never "auto"; a place that takes no cores, "–" too.
  assert.equal(row(822).querySelector('.where').textContent, '– · –');
  const asked = structuredClone(fake);
  asked.queued.find((j) => j.id === 822).cores = 4;
  Object.assign(asked.queued.find((j) => j.id === 821).place, { cores: 0 });
  const where = (id) => [...dom(asked).querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#' + id).querySelector('.where').textContent;
  assert.deepEqual([where(822), where(821)], ['– · asks 4 cores', '≈ mac · –']);
  Object.assign(asked.queued.find((j) => j.id === 822), { place: { reason: 'waits for #821', why: [{ machine: null, kind: 'first', id: 821 }] } }); // the plan's unplaced: a reason, no cores
  assert.equal(where(822), '– · asks 4 cores');
  const s = structuredClone(fake);
  Object.assign(s.queued.find((j) => j.id === 821), { pin: 'mac', boundTo: 'mac' });
  const bound = [...dom(s).querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#821').querySelector('.where');
  assert.deepEqual([bound.textContent, bound.className], ['mac · 4 cores', 'where']);
  // A running row says what it holds: a gate that holds no cores, "–", not "auto"; none reported,
  // "–" too, never the cores it asked for (#175 review 2: one label, one measure).
  assert.equal(row(829).querySelector('.where').textContent, 'tower · –');
  const unsaid = structuredClone(fake);
  Object.assign(unsaid.running.find((j) => j.id === 817), { reserved: undefined, cores: 8 });
  assert.equal([...dom(unsaid).querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#817').querySelector('.where').textContent, 'pc · –');
  assert.equal(row(821).querySelector('.waits').textContent, `likely the mac, ~in 1 m, until ~${hm(fake.now + 8 * 60_000)}`);
  // The full command: in the row's own toggle, for a pointer, touch and keys alike (#175 review, d).
  for (const j of [...fake.running, ...fake.queued]) {
    const cmd = row(j.id).querySelector('details.cmd');
    assert.equal(row(j.id).querySelector('.title').getAttribute('title'), null);
    assert.deepEqual([cmd.querySelector('summary').textContent, cmd.querySelector('code').textContent, cmd.open], ['command', j.cmd, false]);
  }
  assert.doesNotMatch(main.innerHTML, /NaN|undefined/);
});

test('the page: counts are escaped; a job cancelled while waiting took nothing', () => {
  const s = structuredClone(fake);
  s.recent[0].counts = { passed: '<b>9</b>' };
  const html = render(s);
  assert.doesNotMatch(html, /<b>9<\/b>/);
  const row = render(fake).split('\n').find((l) => l.includes('>#810<'));
  assert.match(row, /<td class="took">–<\/td><td class="tests">–<\/td><td class="temps">–<\/td>/); // took, tests, peak temp: "–" (#175)
  assert.doesNotMatch(row, /NaN|undefined/);
});

test('the page: no pause for the ci lane (it would hold every CI job), no to-front in a paused lane, off now says what finishes', () => {
  const html = render(fake);
  assert.doesNotMatch(html, /data-post="\/api\/lanes\/ci\/pause"/);
  assert.match(html, /<b>ci<\/b>/);
  assert.doesNotMatch(html, /data-post="\/api\/jobs\/820\/front"/); // refactor is paused
  assert.match(html, /data-post="\/api\/jobs\/821\/front"/);
  assert.match(html, /off now\? Its running job stops and goes back to the front of the queue; gates, CI holds, mobile builds and pinned jobs finish\./);
});

test('the page draws its controls from the state: canCancel per job, pausable per lane, what off now keeps', () => {
  const s = structuredClone(fake);
  const by = (id) => [...s.running, ...s.queued].find((j) => j.id === id);
  by(812).canCancel = false; // running
  by(818).canCancel = false; // waiting
  by(819).canCancel = true; // a waiting gate the server lets the page cancel
  s.lanes.find((l) => l.name === 'bugs').pausable = false;
  s.lanes.find((l) => l.name === 'ci').pausable = true;
  s.offNowKeeps = 'gates and lanterns';
  const html = render(s);
  assert.doesNotMatch(html, /data-post="\/api\/jobs\/812\/cancel"/);
  assert.doesNotMatch(html, /data-post="\/api\/jobs\/818\/cancel"/);
  assert.match(html, /data-post="\/api\/jobs\/819\/cancel"/);
  assert.match(html, /data-post="\/api\/jobs\/815\/cancel"/);
  assert.doesNotMatch(html, /data-post="\/api\/lanes\/bugs\/pause"/);
  assert.match(html, /data-post="\/api\/lanes\/ci\/pause"/);
  assert.match(html, /goes back to the front of the queue; gates and lanterns finish\./);
  // Off pauses a machine (#32): its asks say nothing more.
  assert.match(html, /off\? Its running job finishes\."/);
  assert.match(html, /off now\?[^"]*finish\."/);
});

test('a lost job shows since when its machine is silent and how long it ran, not a growing clock (#65)', () => {
  const s = structuredClone(fake);
  const j = s.running.find((x) => x.id === 815);
  Object.assign(j, { state: 'lost', silentSince: s.now - 4 * 3_600_000, started: s.now - 4 * 3_600_000 - 20 * 60_000 });
  const html = render(s);
  const row = html.slice(html.indexOf('#815'), html.indexOf('</div>', html.indexOf('#815')) + 200);
  assert.match(row, /<div class="time"><span>silent since \d\d:\d\d \(ran 20 m of ~18 m\)<\/span><\/div>/);
  assert.doesNotMatch(row, /4\.\d h of ~/);
});

test('a follower shows whom it follows, and a machine it waits for with how long that has been away (#47)', () => {
  const s = structuredClone(fake);
  Object.assign(s.queued.find((j) => j.id === 821), { after: 818, same: 818, place: { id: 821, reason: 'waits for the pad (offline 12 min)', why: [{ machine: 'pad', kind: 'away', state: 'offline 12 min' }] } });
  assert.match(render(s), /same machine as #818<\/span><span>after #818<\/span>.*?<span class="waits">not now: waits for the pad \(offline 12 min\)<\/span>/s);
  s.queued.find((j) => j.id === 821).after_end = 1; // #393
  assert.match(render(s), /<span>after #818 ends, whatever its result<\/span>/);
  assert.doesNotMatch(render(fake), /after #|with #|same machine as #/);
});

test('every tile shows the same fields, in the same place, with the same meaning: "–" for what a machine cannot report, never another measure (#83)', () => {
  const s = structuredClone(fake);
  s.machines = [
    { name: 'hot', os: 'linux', budget: 30, on: true, online: true, lastBeat: s.now, busy: 4, vitals: { cpuTemp: 78, gpuTemp: 58, gpuLoad: 0, memUsedPct: 40, diskFreeGB: 100, threads: 32 } },
    { name: 'cold', os: 'mac', budget: 8, on: true, online: true, lastBeat: s.now, busy: 2.9, vitals: { memUsedPct: 50, diskFreeGB: 90, threads: 8 } },
  ];
  const html = render(s);
  const tiles = [...html.matchAll(/<section class="tile[^"]*">([\s\S]*?)<\/section>/g)].map((x) => x[1].replace(/<div popover[\s\S]*?<\/div>/, '').replace(/<label class="brief">[\s\S]*?<\/label>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));
  assert.equal(tiles.length, 2);
  const labels = (t) => t.match(/\b(CPU|GPU|RAM|Swap|Disk free)\b/g);
  assert.deepEqual(labels(tiles[0]), ['CPU', 'GPU', 'RAM', 'Swap', 'Disk free']);
  assert.deepEqual(labels(tiles[1]), labels(tiles[0]));
  assert.match(tiles[0], /GPU 58° 0% RAM/);
  assert.match(tiles[0], /CPU 78°/);
  assert.match(tiles[1], /GPU – RAM/);
  assert.match(tiles[1], /CPU no reading \(no sample\)/);
  assert.doesNotMatch(tiles[1], /CPU \d+%/); // not busy over threads (36 %): the bar shows the load
});

// #125: every tile shows its limits as the plan sees them, in the same words: the cores its running
// jobs hold of its budget, and its browser jobs running of its browser places. "–" when not given (#83).
test('every tile shows its limits in the same words: cores held of the budget, browser jobs of browserMax', () => {
  const s = structuredClone(fake);
  s.machines.push({ name: 'old', os: 'linux', budget: 8, on: true, online: true, lastBeat: s.now, busy: 1, vitals: {} });
  const text = (h) => h.replace(/<div popover[\s\S]*?<\/div>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const tiles = [...render(s).matchAll(/<section class="tile[^"]*">([\s\S]*?)<\/section>/g)].map((x) => text(x[1]));
  assert.equal(tiles.length, 5);
  const limits = tiles.map((t) => [t.match(/\S+ of \S+ cores held/)?.[0], t.match(/browser \S+ of \S+/)?.[0]]);
  assert.deepEqual(limits, [['18 of 30 cores held', 'browser 1 of 2'], ['4 of 6 cores held', 'browser 0 of 1'], ['0 of 8 cores held', 'browser 0 of 1'], ['0 of 6 cores held', 'browser 0 of 1'], ['– of 8 cores held', 'browser – of –']]);
});

test("#401 a landing with its browser jobs beside it: a waiting job's row says it, and the tile says the limit", () => {
  const s = structuredClone(fake);
  const until = s.now + 10 * 60_000;
  Object.assign(s.machines[0], { gateBrowsers: 2 });
  const j = s.queued.find((x) => x.place);
  const said = (w) => { j.place.machine = 'tower'; j.place.start = until; j.place.why = [{ machine: 'tower', cores: 4, kind: 'beside', id: 9, running: 3, max: 2, until, ...w }]; return view(s).queued.find((x) => x.id === j.id).waits; };
  assert.ok(said().endsWith(`a landing (#9) runs on the tower: at most 2 browser jobs beside it, 3 now, until ~${hm(until)} (jobq #401)`), said());
  assert.ok(said({ at: until }).endsWith(`a landing (#9) starts on the tower ~${hm(until)}: at most 2 browser jobs beside it (jobq #401)`), said({ at: until }));
  assert.match(view(s).machines.find((m) => m.name === 'tower').browsers, /^browser 1 of 2, 2 beside a landing/);
});

test('#396 a running job held to its ask says its runs used all of it; a waiting one and one with room say nothing', () => {
  const words = 'asked 4, used all 4 in 5 of 5 runs';
  const s = structuredClone(fake);
  const labels = (section, cores_source) => {
    s.running = s.queued = [];
    s[section] = [{ ...fake[section][0], cores_source }];
    return [...dom(s).querySelectorAll('.job .labels > span')].map((c) => c.textContent);
  };
  assert.ok(labels('running', `estimate, ${words}`).includes(words));
  assert.ok(labels('running', `history, recorded, ${words}`).includes(words));
  assert.ok(!labels('running', 'history, recorded').some((x) => /asked/.test(x)));
  assert.ok(!labels('queued', `estimate, ${words}`).some((x) => /asked/.test(x)));
});

test('temperature faults are visible and escaped, swap warns only while growing (#83 #84)', () => {
  const s = structuredClone(fake);
  s.machines = s.machines.slice(0, 3);
  for (const [i, m] of s.machines.entries()) {
    m.vitals = { cpuTempWhy: 'file <stale>', memUsedPct: 24, swapMB: i * 512, swapGrowing: i === 2 };
  }
  const tiles = render(s).match(/<section class="tile[^"]*">[\s\S]*?<\/section>/g);
  for (const [i, tile] of tiles.entries()) {
    assert.match(tile, /CPU <b class="warn">no reading \(file &lt;stale&gt;\)<\/b>/);
    assert.match(tile, /RAM <b class="">24%<\/b>\s*<\/span>\s*<span>Swap /);
    assert.ok(tile.includes('Swap <b class="' + (i === 2 ? 'warn' : '') + '">' + i * 512 + ' MB' + (i === 2 ? ' growing' : '') + '</b>'));
  }
});

for (const section of ['queued', 'running']) {
  test(`${section} job shows ordered requests and the exclusive limit on its own row`, () => {
    const s = structuredClone(fake);
    s.running = s.queued = [];
    s[section] = [{ ...fake[section][0], needs: ['secrets:z', 'gpu', 'gh-push', 'android-sdk', 'xcode', 'dotnet', 'browser', 'secrets:a'],
      exclusive: true, max: 90, os: 'linux', same: 4, after: 5, minutes: 45, secrets: { z: 'PRIVATE_VALUE' }, place: { reason: 'no room' } }];
    const html = render(s);
    // #175: chips only for what sets it apart: no browser or gh-push (every machine that is on offers
    // them), no normal priority; the submitter's estimate only while it waits (its time says it).
    const chips = [...dom(s).querySelectorAll('.job .labels > span')];
    assert.deepEqual(chips.map((c) => c.textContent),
      ['dotnet', 'xcode', 'android-sdk', 'gpu', 'secrets:a', 'secrets:z',
        'exclusive (max 90 m)', 'os: linux', 'same machine as #4', 'after #5', ...(section === 'queued' ? ['est 45 m'] : [])]);
    assert.deepEqual(chips.filter((c) => c.className === 'warn').map((c) => c.textContent), ['exclusive (max 90 m)']);
    assert.doesNotMatch(html, /PRIVATE_VALUE/);
  });
}

// #114: what each machine offers, found by its worker, and why it lacks each other one. Every tile
// lists the same capabilities (every machine's, its secrets folders too), none silently: a lacking one
// says why, "–" when its check gave no reason; one the config takes away says so.
test('every tile lists the same capabilities: what it offers, and each it lacks with why (#114)', () => {
  const s = structuredClone(fake);
  const base = { os: 'linux', budget: 8, on: true, online: true, lastBeat: s.now, busy: 1, vitals: {} };
  s.machines = [
    { ...base, name: 'a', caps: [{ name: 'browser', ok: true, why: 'chromium 131' }, { name: 'gh-push', ok: true, why: '' }, { name: 'xcode', ok: false, why: 'not a mac' }, { name: 'gpu', ok: false, why: 'never, by config' }, { name: 'secrets:site', ok: true, why: '2 in /s' }] },
    { ...base, name: 'b', caps: [{ name: 'browser', ok: false, why: '' }, { name: 'gh-push', ok: false, why: 'not logged in to GitHub' }, { name: 'xcode', ok: true, why: 'Xcode 16' }, { name: 'gpu', ok: false, why: 'no GPU' }] },
    { ...base, name: 'c' }, // nothing reported yet
  ];
  // #175: what it can run as chips; what it cannot behind one "+N not here" chip whose popover says why.
  const caps = (tile) => {
    const not = tile.querySelector('.chip.not');
    const pop = tile.querySelector('.lacks');
    assert.equal(not.getAttribute('popovertarget'), pop.id);
    assert.equal(not.getAttribute('interestfor'), pop.id);
    assert.equal(not.getAttribute('popovertargetaction'), 'show'); // a click after hover's open keeps it open
    assert.equal(not.getAttribute('aria-label'), `${pop.children.length} capabilities not here: show why`);
    return [[...tile.querySelectorAll('.caps > .chip:not(.not), .caps > .dim')].map((c) => c.textContent), not.textContent,
      [...pop.querySelectorAll('div')].map((d) => `${d.querySelector('b').textContent}: ${d.querySelector('span').textContent}`)];
  };
  const tiles = [...dom(s).querySelectorAll('.tile')].map(caps);
  assert.deepEqual(tiles[0], [['browser', 'gh-push', 'secrets:site'], '+2 not here', ['xcode: not a mac', 'gpu: never, by config']]);
  assert.deepEqual(tiles[1], [['xcode'], '+4 not here', ['browser: –', 'gpu: no GPU', 'gh-push: not logged in to GitHub', 'secrets:site: not reported']]);
  assert.deepEqual(tiles[2], [['can run nothing'], '+5 not here', ['browser', 'xcode', 'gpu', 'gh-push', 'secrets:site'].map((n) => n + ': not reported')]);
  const names = ([chips, , lacks]) => [...chips, ...lacks.map((l) => l.split(':')[0] === 'secrets' ? 'secrets:site' : l.split(':')[0])].filter((n) => n !== 'can run nothing').sort();
  for (const t of tiles) assert.deepEqual(names(t), ['browser', 'gh-push', 'gpu', 'secrets:site', 'xcode']);
});

// #155: capabilities kept from before the server's start, until the machine's first beat, say so.
test('a tile whose capabilities are from before the server started says when they were last reported (#155)', () => {
  const s = structuredClone(fake);
  const at = s.now - 4 * 60_000;
  const hm = new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const base = { os: 'linux', budget: 8, on: true, online: true, lastBeat: at, busy: 1, vitals: {}, caps: [{ name: 'browser', ok: true, why: '' }, { name: 'xcode', ok: false, why: 'not a mac' }] };
  s.machines = [{ ...base, name: 'a', capsAsOf: at }, { ...base, name: 'b', capsAsOf: null }];
  const text = (h) => h.replace(/<div popover[\s\S]*?<\/div>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const tiles = [...render(s).matchAll(/<section class="tile[^"]*">([\s\S]*?)<\/section>/g)].map((x) => text(x[1]));
  assert.ok(tiles[0].includes(` browser (last reported ${hm}) +1 not here `), tiles[0]);
  assert.ok(tiles[1].includes(' browser +1 not here '), tiles[1]);
  assert.equal(dom(s).querySelector('.chip.not').getAttribute('aria-label'), '1 capability not here: show why');
});

// #175 review: a need is a chip only when it sets the job apart: not one every machine that is on
// offers (the queue's own machines, not a fixed list); with none on, every need is a chip.
test('a need every machine that is on offers is no chip; one that some lack is (#175)', () => {
  const s = structuredClone(fake); // on: the tower and the mac; both offer browser and gh-push
  const of818 = (st) => [...dom(st).querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#818').querySelector('.labels')?.textContent ?? '';
  Object.assign(s.queued[0], { needs: ['browser', 'gh-push', 'dotnet', 'gpu'] });
  assert.equal(of818(s), 'dotnetgpu');
  s.machines[0].caps.push({ name: 'xcode', ok: true, why: '' }); // now both offer it; the pc (off) and the pad (offline) do not count
  s.queued[0].needs = ['xcode', 'browser'];
  assert.equal(of818(s), '');
  s.machines.forEach((m) => (m.on = false));
  assert.equal(of818(s), 'browserxcode');
});

test('labels escape all fields, omit any OS, and connect needs to tiles and the waiting reason', () => {
  const s = structuredClone(fake);
  s.machines[0].caps = [{ name: 'gpu', ok: true, why: '' }, { name: '<tile>', ok: false, why: '<why>' }];
  Object.assign(s.queued[0], { needs: ['gpu'], os: 'any', place: { reason: 'no machine that is on can run it (tower: has no gpu)', why: [{ machine: 'tower', kind: 'lacks', what: 'has no gpu' }] } });
  const html = render(s);
  assert.doesNotMatch(html, /os: any|<tile>/);
  assert.match(html, /<span class="chip">gpu<\/span>/);
  assert.ok(html.includes('<div><b>&lt;tile&gt;</b><span>&lt;why&gt;</span></div>'), html);
  const row = [...dom(s).querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#818');
  assert.deepEqual([row.querySelector('.labels').innerHTML.replace(/<!--.*?-->/gs, ''), row.querySelector('.waits').textContent], ['<span>gpu</span>', 'not now: the tower has no gpu']);
  Object.assign(s.queued[0],{ needs: ['secrets:<name>'], exclusive: true, max: '<limit>', os: '<os>', same: '<same>', after: '<after>', minutes: '<minutes>' });
  const changed = dom(s).querySelector('.labels').innerHTML;
  for (const key of ['name', 'limit', 'os', 'same', 'after', 'minutes']) {
    assert.ok(changed.includes(`&lt;${key}&gt;`), key);
    assert.ok(!changed.includes(`<${key}>`), key);
  }
});

test('the view names the deployed client, and a change to the client code changes it', async (t) => {
  const { mkdtempSync, cpSync, appendFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const files = ['page.mjs', 'live.mjs', 'template.mjs', 'lit-html.js'];
  const copy = async (changed) => {
    const dir = mkdtempSync(join(tmpdir(), 'jobq-client-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    // github.mjs, plan.mjs, outcome.mjs: page.mjs's own (server-side) imports, not client code.
    for (const f of [...files, 'github.mjs', 'plan.mjs', 'outcome.mjs']) cpSync(new URL('../' + f, import.meta.url), join(dir, f));
    if (changed) appendFileSync(join(dir, changed), '\n// changed\n');
    return (await import(pathToFileURL(join(dir, 'page.mjs')).href)).view(fake).client;
  };
  const deployed = view(fake).client;
  assert.equal(await copy(), deployed);
  for (const f of files.slice(1)) assert.notEqual(await copy(f), deployed, f);
});

// One queue (#49): a tile counts the waiting jobs bound to it (the server's boundTo: pinned to it,
// or following a job on it), only when there are any. #175: the plan's other placements there are
// its likely next, an estimate ("≈", the estimate style), never "0 waiting for it" beside a queue
// that names it.
test('every tile counts the waiting jobs bound to it apart from its likely next; rows name their lane (#49 #175)', () => {
  const s = structuredClone(fake);
  const counts = (st) => Object.fromEntries([...dom(st).querySelectorAll('.tile')].map((t) => [t.querySelector('h3').textContent,
    [...t.querySelectorAll('.counts > span')].slice(1).map((x) => x.textContent + (x.className ? ` [${x.className}]` : ''))]));
  assert.deepEqual(counts(s), { tower: ['≈7 likely next [est]'], pc: [], mac: ['≈1 likely next [est]'], pad: [] });
  Object.assign(s.queued.find((j) => j.id === 818), { boundTo: 'tower' });
  Object.assign(s.queued.find((j) => j.id === 821), { boundTo: 'pc' }); // planned on the mac: still its likely next
  Object.assign(s.queued.find((j) => j.id === 820), { boundTo: 'mac' }); // in a paused lane
  Object.assign(s.queued.find((j) => j.id === 822), { pin: 'pad', same: 818, sameOn: 'pad', boundTo: null }); // the server's word, not the page's
  assert.deepEqual(counts(s), { tower: ['1 pinned or chained here', '≈6 likely next [est]'], pc: ['1 pinned or chained here'], mac: ['1 pinned or chained here', '≈1 likely next [est]'], pad: [] });
  const main = dom(s);
  assert.doesNotMatch(main.querySelector('.tiles').textContent, /queued/);
  // Rows name each job's lane as sent, never a stand-in such as "other".
  const lanes = [...main.querySelectorAll('.job .lane')].map((e) => e.textContent);
  assert.deepEqual(lanes, [...s.running, ...s.queued].map((j) => j.lane));
});

// #123: every waiting row says, in one line, where it will likely run (the plan's estimate) and why
// it is not running yet; a pin or a same-machine chain is a real binding and is said plainly.
test('a waiting row: likely machine and times as an estimate, a binding plainly, then why not now', () => {
  const s = structuredClone(fake);
  const at = (id) => s.queued.find((j) => j.id === id);
  const until = s.now + 17 * 60_000;
  at(818).place.why = [
    { machine: 'tower', cores: 12, kind: 'cores', needs: 12, free: 4, until },
    { machine: 'mac', cores: 8, kind: 'browser', running: 1, max: 1, until },
    { machine: 'mac', cores: 8, kind: 'planned', what: ['cores'], ids: [819], at: until },
    { machine: 'pad', cores: 1, kind: 'prefers', on: 'tower', ends: s.now + 40 * 60_000, onEnds: s.now + 24 * 60_000 },
    { machine: 'box', cores: 4, kind: 'prefers', on: 'tower', ends: s.now + 20 * 60_000, onEnds: s.now + 24 * 60_000, holdsBack: true },
  ];
  Object.assign(at(821), { pin: 'mac', boundTo: 'mac' }); // the server's boundTo: a pin
  Object.assign(at(819), { boundTo: 'tower' }); // or a same-machine chain
  const v = view(s);
  const row = (id) => v.queued.find((j) => j.id === id);
  // #175: one reason on the row, the likely machine's; every other machine's a click away, with the
  // cores it would take there.
  // #355: and the machine that could start it now with the soonest end, on the line too.
  assert.equal(row(818).waits, `likely the tower, ~in 4 m, until ~${hm(s.now + 24 * 60_000)} · not now: needs 12 cores, the tower has 4 free until ~${hm(until)}; the box could start it now and end ~${hm(s.now + 20 * 60_000)}, before the tower's ~${hm(s.now + 24 * 60_000)}, but that would hold back later jobs only the box can run`);
  assert.deepEqual(row(818).elsewhere, [
    { machine: 'mac', cores: '8 cores', why: `the mac's browser limit (1 of 1 running) until ~${hm(until)}; the mac's cores are planned for #819 at ~${hm(until)}` },
    { machine: 'pad', cores: '1 core', why: `the pad could start it now, but would end ~${hm(s.now + 40 * 60_000)}, after the tower's ~${hm(s.now + 24 * 60_000)}` },
  ]);
  assert.equal(row(818).machine, '–');
  assert.equal(row(821).waits, `on the mac, ~in 1 m, until ~${hm(s.now + 8 * 60_000)}`);
  assert.equal(row(821).machine, 'mac');
  assert.equal(row(819).machine, 'tower');
  assert.match(row(819).waits, /^on the tower, ~in 9 m/);
  assert.equal(v.running[0].waits, '');
  const html = render(s);
  assert.ok(html.includes(`<span class="waits">${row(818).waits}</span>`));
  const why = [...dom(s).querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#818').querySelector('details.elsewhere');
  assert.equal(why.querySelector('summary').textContent, 'why not elsewhere');
  assert.equal(why.open, false);
  assert.deepEqual([...why.querySelectorAll('tr')].map((tr) => [...tr.children].map((c) => c.textContent)), row(818).elsewhere.map((e) => [e.machine, e.cores, e.why]));
  assert.equal(dom(s).querySelectorAll('.job details.elsewhere').length, 1); // none where nothing else is said
  // Placed nowhere, the toggle is not "elsewhere": there is no likely machine to be away from.
  Object.assign(at(818), { place: { ...at(818).place, machine: null, start: null } });
  const other = [...dom(s).querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#818').querySelector('details.elsewhere');
  assert.equal(other.querySelector('summary').textContent, 'other machines');
});

// #355 (job 1671): a job waiting for a busy machine while another could start it now says so on its
// line, not only behind "why not elsewhere": the one that would end soonest, with the two ends.
test('a waiting row names on its line a machine that could start it now but ends later (#355)', () => {
  const s = structuredClone(fake);
  const j = s.queued.find((x) => x.id === 818);
  const until = s.now + 4 * 60_000;
  const [late, later, onEnds] = [s.now + 40 * 60_000, s.now + 41 * 60_000, s.now + 24 * 60_000];
  j.place.why = [
    { machine: 'tower', cores: 8, kind: 'browser', running: 1, max: 1, until },
    { machine: 'pad', cores: 4, kind: 'prefers', on: 'tower', ends: later, onEnds },
    { machine: 'mac', cores: 30, kind: 'prefers', on: 'tower', ends: late, onEnds },
  ];
  const row = view(s).queued.find((x) => x.id === 818);
  assert.ok(row.waits.endsWith(`not now: the tower's browser limit (1 of 1 running) until ~${hm(until)}; the mac could start it now, but would end ~${hm(late)}, after the tower's ~${hm(onEnds)}`), row.waits);
  assert.deepEqual(row.elsewhere.map((e) => e.machine), ['pad']);
});

// #366: a machine that waits too, not chosen, says under "why not elsewhere" when it would start and end.
test('why not elsewhere: a machine that waits too gives its start and end against the chosen one (#366)', () => {
  const s = structuredClone(fake);
  const j = s.queued.find((x) => x.id === 818);
  const [until, ends, onEnds] = [s.now + 23 * 60_000, s.now + 68 * 60_000, s.now + 64 * 60_000];
  j.place.why = [
    { machine: 'tower', cores: 8, kind: 'browser', running: 1, max: 1, until: s.now + 5 * 60_000 },
    { machine: 'mac', cores: 12, kind: 'cores', needs: 12, free: 6, until },
    { machine: 'mac', cores: 12, kind: 'later', starts: until, ends, on: 'tower', onEnds },
  ];
  const row = view(s).queued.find((x) => x.id === 818);
  assert.deepEqual(row.elsewhere.map((e) => e.why), [`needs 12 cores, the mac has 6 free until ~${hm(until)}; the mac would start ~${hm(until)} and end ~${hm(ends)}, after the tower's ~${hm(onEnds)}`]);
  j.place.why[2] = { ...j.place.why[2], ends: s.now + 60 * 60_000, holdsBack: true };
  // One that would end it sooner but was turned down is on the line itself, no click away.
  assert.match(view(s).queued.find((x) => x.id === 818).waits, /; the mac would start .*, before the tower's .*, but that would hold back later jobs only the mac can run$/);
});

// #370: a running row says which machine it beat when it started, with that one's start and end.
test('a running row says the machine it beat, with its start and end (#370)', () => {
  const s = structuredClone(fake);
  const j = s.running.find((x) => x.id === 812);
  const [start, end, onEnds] = [s.now + 26 * 60_000, s.now + 62 * 60_000, s.now + 58 * 60_000];
  j.beat = { machine: 'mac', start, end, onEnds };
  const row = () => view(s).running.find((x) => x.id === 812).beat;
  const said = `beat the mac: there it would start ~${hm(start)} and end ~${hm(end)}, after this one's ~${hm(onEnds)}`;
  assert.equal(row(), said);
  const line = [...dom(s).querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#812').querySelector('.line');
  assert.ok(line.textContent.includes(said), line.textContent);
  j.beat = { ...j.beat, end: s.now + 40 * 60_000, sooner: 'holdsBack' };
  assert.equal(row(), `the mac would start ~${hm(start)} and end ~${hm(s.now + 40 * 60_000)}, before this one's ~${hm(onEnds)}, but that would hold back later jobs only the mac can run`);
  // A GPU it prefers, free here, within the plan's bound of the sooner end (#377); a row from before
  // the bound says only that.
  j.beat = { ...j.beat, sooner: 'gpu', slack: 2 };
  assert.match(row(), /, but this one has a free GPU here and its time is within 2× of that one's$/);
  j.beat = { ...j.beat, slack: undefined };
  assert.match(row(), /, but this one has a free GPU here$/);
  delete j.beat;
  assert.equal(row(), '');
});

test('why not now, in plain words: each reason the planner and the server give; a paused lane', () => {
  const s = structuredClone(fake);
  const t = s.now + 30 * 60_000;
  const j = Object.assign(s.queued.find((x) => x.id === 820), { lane: 'bugs', held: null }); // its own lane is paused in the fake
  const words = (why) => (j.place = { reason: 'x', why }, view(s).queued.find((x) => x.id === 820).waits);
  assert.equal(words([{ machine: 'tower', kind: 'whole', id: 815, until: t }]), `not now: the tower is held whole by #815 until ~${hm(t)}`);
  assert.equal(words([{ machine: 'tower', kind: 'whole', id: 815, until: t, placed: true }]), `not now: the tower is held for #815 until ~${hm(t)}`);
  // #385: a drain, on the row of a job that would not fit it, and on the exclusive one's.
  assert.equal(words([{ machine: 'tower', kind: 'whole', id: 815, until: t, placed: true, by: s.now }]), `not now: the tower is held for #815 until ~${hm(t)}, and this would not end by ~${hm(s.now)}, before it`);
  assert.equal(words([{ machine: 'tower', kind: 'whole', id: 815, until: t, placed: true, by: s.now, past: true }]), `not now: the tower is held for #815 until ~${hm(t)}: no job behind it starts there`);
  assert.equal(words([{ machine: 'tower', kind: 'drain', by: t, ids: [] }]), `not now: the tower drains for it: only a job that ends by ~${hm(t)} may start there`);
  assert.equal(words([{ machine: 'tower', kind: 'drain', by: t, ids: [818, 819] }]), `not now: the tower drains for it: only a job that ends by ~${hm(t)} may start there (#818, #819 did)`);
  assert.equal(words([{ machine: 'tower', kind: 'drain', by: s.now, past: true, ids: [818] }]), 'not now: the tower drains for it: no job behind it starts there (#818 did)');
  const r = s.running.find((x) => x.id === 815);
  r.fills = { id: 818, by: t, end: s.now };
  assert.equal(view(s).running.find((x) => x.id === 815).fills, `fits before #818, which the ${r.machine} is held for: planned to end ~${hm(s.now)}, by ~${hm(t)}`);
  assert.equal(words([{ machine: 'tower', kind: 'planned', what: ['cores'], ids: [818, 819], at: t }]), `not now: the tower's cores are planned for #818, #819 at ~${hm(t)}`);
  assert.equal(words([{ machine: 'mac', kind: 'planned', what: ['browser'], ids: [818], at: t }]), `not now: the mac's browser place is planned for #818 at ~${hm(t)}`);
  assert.equal(words([{ machine: 'mac', kind: 'planned', what: ['cores', 'browser'], ids: [818], at: t }]), `not now: the mac's cores and browser place are planned for #818 at ~${hm(t)}`);
  // #175: one load vocabulary, the tile's: threads busy, and what this job adds. The plan's figure
  // counts what starts now too (review: the tile's reading alone did not), so it says so.
  assert.equal(words([{ machine: 'tower', kind: 'load', busy: 21.4, adds: 12, max: 30 }]), 'not now: the tower: 21 of 30 threads busy or starting; this job adds 12');
  assert.equal(words([{ machine: 'tower', kind: 'idle', busy: 6.2, max: 4 }]), 'not now: needs the tower nearly idle: 6 threads busy or starting, at most 4');
  assert.equal(words([{ machine: 'tower', kind: 'cores', needs: 1, free: 0, until: t }]), `not now: needs 1 core, the tower has 0 free until ~${hm(t)}`);
  // #268: CPUs no set holds, and CPUs planned for another.
  assert.equal(words([{ machine: 'tower', kind: 'cpus', needs: 8, free: 2, until: t }]), `not now: waits for 8 free CPUs for its set: 2 free now, likely ~${hm(t)}`);
  assert.equal(words([{ machine: 'tower', kind: 'planned', what: ['cpus'], ids: [818], at: t }]), `not now: the tower's CPUs are planned for #818 at ~${hm(t)}`);
  assert.equal(words([{ machine: 'tower', kind: 'planned', what: ['cores', 'cpus'], ids: [818], at: t }]), `not now: the tower's cores and CPUs are planned for #818 at ~${hm(t)}`);
  assert.equal(words([{ machine: null, kind: 'first', id: 818, starts: t }]), `not now: waits for its first #818 (starts ~${hm(t)})`);
  assert.equal(words([{ machine: null, kind: 'first', id: 818, after: true, ends: t }]), `not now: runs after #818 (ends ~${hm(t)})`);
  assert.equal(words([{ machine: null, kind: 'first', id: 818 }]), 'not now: waits for its first #818');
  assert.equal(words([{ machine: null, kind: 'first', id: 818, after: true }]), 'not now: runs after #818');
  // Placed nowhere: its first machine's reasons, how many other machines, and theirs a click away
  // (#175); the count and the toggle's rows are the same machines (#175 review).
  assert.equal(words([{ machine: 'mac', kind: 'lacks', what: 'has no xcode' }, { machine: 'pad', kind: 'out', state: 'off' }, { machine: 'tv', kind: 'out', state: 'offline 5 min' }]), 'not now: the mac has no xcode (+2 machines)');
  assert.deepEqual(view(s).queued.find((x) => x.id === 820).elsewhere, [{ machine: 'pad', cores: '–', why: 'the pad (off)' }, { machine: 'tv', cores: '–', why: 'the tv (offline 5 min)' }]);
  assert.equal(words([{ machine: 'mac', kind: 'lacks', what: 'has no xcode' }, { machine: 'pad', kind: 'out', state: 'off' }, { machine: 'mac', kind: 'out', state: 'off' }]), 'not now: the mac has no xcode; the mac (off) (+1 machine)');
  assert.deepEqual(view(s).queued.find((x) => x.id === 820).elsewhere, [{ machine: 'pad', cores: '–', why: 'the pad (off)' }]);
  assert.equal(words([{ machine: 'm1', kind: 'lacks', what: 'has no gh-push', state: 'off' }]), 'not now: the m1 (off) has no gh-push');
  assert.equal(words([
    { machine: 'pad', kind: 'away', state: 'off' },
    { machine: 'mac', kind: 'out', state: 'off' },
    { machine: 'tv', kind: 'lacks', state: 'off', what: 'has no gpu' },
  ]), 'not now: waits for the pad (off) (+2 machines)');
  assert.equal(words([{ machine: 'pad', kind: 'away' }]), 'not now: waits for the pad');
  assert.equal(words([{ machine: null, kind: 'behind', n: 50 }]), 'not now: waiting behind the first 50');
  assert.equal(words([{ machine: null, kind: 'follower', id: 822 }]), 'not now: no machine that is on can run it with its follower #822');
  // A held job (#240, #255): the server's words, as it gives them; the page has none of its own.
  Object.assign(j, { lane: 'refactor', held: 'lane paused' }); // paused
  assert.equal(view(s).queued.find((x) => x.id === 820).waits, 'not now: lane paused');
});

// #175 (c): one line under the title answers the first questions before any scrolling: how much
// runs and waits, what is over time or likely hung, which machine is off, offline or warned, which
// lane is paused. Each item links to its section; a machine's warnings are one item.
test('a summary strip under the title: counts, over time, likely hung, machines and lanes that need a look (#175)', () => {
  const main = dom(fake);
  const strip = main.querySelector('.summary');
  assert.equal(strip.hidden, false);
  assert.equal(main.firstElementChild.className, 'top');
  assert.equal(main.children[1], strip);
  const items = [...strip.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href'), a.className]);
  assert.deepEqual(items, [
    ['4 running', '#running', ''],
    ['10 waiting', '#queued', ''],
    ['1 over time', '#running', 'warn'],
    ['1 likely hung', '#running', 'hot'],
    ['pc draining', '#machines', 'warn'],
    ['mac throttling, CPU hot, RAM high, disk low', '#machines', 'hot'],
    ['pad offline', '#machines', 'hot'],
    ['refactor paused', '#queued', 'warn'],
  ]);
  for (const id of ['running', 'queued', 'machines']) assert.ok(main.querySelector('#' + id), id);
  // An offline machine's last vitals are old: the strip says offline, not its old warnings.
  const s = structuredClone(fake);
  s.machines[3].vitals.diskFreeGB = 2;
  assert.deepEqual([...dom(s).querySelectorAll('.summary a')].map((x) => x.textContent).filter((x) => x.startsWith('pad')), ['pad offline']);
  // Nothing to look at: the counts alone.
  const calm = structuredClone(fake);
  calm.machines = [calm.machines[0]];
  calm.running = [calm.running[0]];
  calm.lanes.forEach((l) => (l.paused = false));
  assert.deepEqual([...dom(calm).querySelectorAll('.summary a')].map((a) => a.textContent), ['1 running', '10 waiting']);
});

// #175 (c): the page in the order the questions come: summary, machines, running, queued with its
// lanes as chips in its header (a paused lane is often why a job waits), then history.
test('page order: summary, machines, running, queued with its lane chips, history; no Lanes section (#175)', () => {
  const main = dom(fake);
  assert.deepEqual([...main.querySelectorAll('h2')].map((h) => h.id || h.textContent.split(' ')[0]), ['Machines', 'running', 'queued', 'history']);
  assert.equal(main.querySelector('.tiles').id, 'machines');
  const head = main.querySelector('#queued').nextElementSibling;
  assert.equal(head.className, 'lanes');
  const chip = (name) => [...head.querySelectorAll('.lanechip')].find((c) => c.querySelector('b').textContent === name);
  assert.deepEqual([...head.querySelectorAll('.lanechip b')].map((b) => b.textContent), fake.lanes.map((l) => l.name));
  assert.equal(chip('refactor').className, 'lanechip paused');
  assert.ok(chip('refactor').querySelector('[data-post="/api/lanes/refactor/resume"]'));
  assert.ok(chip('bugs').querySelector('[data-post="/api/lanes/bugs/pause"]'));
  assert.equal(head.nextElementSibling.className, 'jobs');
});

// #175 (c): history says what happened: its exit, with its failed tests when the exit says it failed
// ("3 failed", the exit on hover; #83: one that exits 0 has passed), its time with what was expected only when it ran over, a date when not today, "–" for every
// blank, the peak temperatures by that name; ten rows, fifty a click away, the page's own.
test('history: the worst result, its time over only, dates, "–" for blanks, peak temp, ten rows then show 50 (#175)', () => {
  const s = structuredClone(fake);
  const day = 24 * 60 * 60_000;
  const at = (id) => s.recent.find((j) => j.id === id);
  Object.assign(at(814), { exit: 0, state: 'done' }); // a run that exits 0 and prints failures (a mutant run it expected red)
  at(816).started = at(816).ended - 24 * 60_000; // past its estimate (20 m), within its p90 (28 m): not over
  at(811).ended = s.now - day - 30 * 60_000;
  at(809).ended = s.now - 3 * day;
  at(809).started = at(809).ended - 86 * 60_000;
  const v = view(s);
  const row = (id) => v.recent.find((j) => j.id === id);
  // #83 (job 2420, 18 Dec): the exit decides; the failed count is on hover.
  assert.deepEqual([row(814).result, row(814).resultClass, row(814).resultTitle], ['exit 0', 'ok', "its log's last test summary lists 3 failed; the exit decides"]);
  assert.deepEqual([row(816).result, row(816).resultClass, row(816).resultTitle], ['exit 0', 'ok', '']);
  Object.assign(at(814), { exit: 1, state: 'failed', counts: { passed: 3 } });
  assert.deepEqual([view(s).recent.find((j) => j.id === 814).result, view(s).recent.find((j) => j.id === 814).resultClass], ['exit 1', 'bad']);
  Object.assign(at(814), { exit: 0, state: 'done', counts: { passed: 302, failed: 3, flaky: 1 } });
  assert.deepEqual([row(810).result, row(810).machine, row(810).took, row(810).temps], ['cancelled', '–', '–', '–']);
  // #175 (c) review: the Running row's words and amber; why a tap away.
  assert.deepEqual([row(816).took, row(816).tookOver, row(816).tookTitle], ['24 m · past ~20 m, usually done by ~28 m', false, '']);
  assert.deepEqual([row(814).took, row(814).tookOver, row(814).tookTitle], ['33 m · over by 13 m (expected ~20 m)', true, 'usually done by ~28 m']);
  assert.equal(row(813).took, '7 m');
  // No p90: over is past the estimate itself.
  Object.assign(at(811), { est_p90: null, started: at(811).ended - 25 * 60_000 });
  assert.deepEqual(['took', 'tookOver', 'tookTitle'].map((k) => view(s).recent.find((j) => j.id === 811)[k]), ['25 m · over by 5 m (expected ~20 m)', true, '']);
  at(811).started = at(811).ended - 9 * 60_000;
  // The same run, running or ended, reads the same.
  const same = structuredClone(fake);
  const ran = same.running.find((j) => j.id === 815);
  same.recent.push({ ...ran, id: 900, state: 'done', exit: 0, ended: same.now, noCpuSince: null });
  same.running = same.running.filter((j) => j.id !== 815);
  const ranView = view(fake).running.find((j) => j.id === 815);
  assert.equal(view(same).recent.find((j) => j.id === 900).took, ranView.time);
  const d = (t) => new Date(t);
  assert.equal(row(816).ended, hm(at(816).ended));
  assert.equal(row(811).ended, 'yesterday ' + hm(at(811).ended));
  assert.equal(row(809).ended, d(at(809).ended).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ' ' + hm(at(809).ended));
  assert.equal(row(809).took, '1.4 h · over by 1.1 h (expected ~20 m)');
  const main = dom(s);
  assert.deepEqual([...main.querySelectorAll('thead th')].map((th) => th.textContent), ['Job', 'Lane', 'Kind', 'Machine', 'Result', 'Took', 'Tests', 'Peak temp', 'Ended', '']);
  const r814 = [...main.querySelectorAll('tbody tr')].find((tr) => tr.textContent.includes('#814'));
  const took814 = r814.children[5];
  // (d): when it is usually done, a tap, a click or a key away.
  assert.deepEqual([seen(took814), took814.className, took814.getAttribute('title'), about(main, took814.querySelector('.explain')), colourOf(took814)], ['33 m · over by 13 m (expected ~20 m)', 'took over', null, 'usually done by ~28 m', rootVars['--warn']]);
  assert.notEqual(colourOf([...main.querySelectorAll('tbody tr')].find((tr) => tr.textContent.includes('#816')).children[5]), rootVars['--warn']);
  const r810 = [...main.querySelectorAll('tbody tr')].find((tr) => tr.textContent.includes('#810'));
  assert.deepEqual([...r810.children].map((td) => seen(td).trim()).slice(3, 9), ['–', 'cancelled', '–', '–', '–', hm(at(810).ended)]);
  const exit = [...main.querySelectorAll('tbody tr')].find((tr) => tr.textContent.includes('#814')).querySelector('.exit');
  assert.deepEqual([exit.querySelector('.explain').textContent, about(main, exit.querySelector('.explain'))], ['exit 0', "its log's last test summary lists 3 failed; the exit decides"]);
  assert.equal(exit.getAttribute('title'), null);
  // Ten rows; the rest of the server's fifty behind "show 50", the page's own (no request, no reload).
  const many = structuredClone(fake);
  many.recent = Array.from({ length: 50 }, (_, i) => ({ ...fake.recent[0], id: 700 + i }));
  const m = dom(many);
  const toggle = m.querySelector('#history-all');
  assert.equal(toggle.type, 'checkbox');
  assert.equal(m.querySelector('label[for="history-all"]').textContent, 'show 50');
  assert.equal(m.querySelectorAll('tbody tr').length, 50);
  const hide = [...sheet.cssRules].find((r) => r.selectorText === '#history-all:not(:checked) ~ .scroll tbody tr:nth-child(n+11)');
  assert.equal(hide.style.getPropertyValue('display'), 'none');
  // The rule really meets the rows (#175 c review): the eleventh on, until the box is ticked.
  const rows = [...m.querySelectorAll('tbody tr')];
  assert.deepEqual([rows[9], rows[10], rows[49]].map((r) => r.matches(hide.selectorText)), [false, true, true]);
  toggle.checked = true;
  assert.equal(rows[10].matches(hide.selectorText), false);
  assert.equal(dom(fake).querySelector('#history-all'), null); // six rows: nothing to show
});

// #175 (c) review: the strip names every warning a tile shows in amber or red (a lost capability, a
// GitHub login that keeps it from pushing too), an off machine in plain ink; its links are keyed by
// what they are, so a count that changes keeps the node and the keyboard's focus.
test('the summary names each warning a tile shows, an off machine plainly; a changed count keeps its link (#175)', () => {
  const s = structuredClone(fake);
  s.running = s.running.filter((j) => j.machine !== 'pc'); // the pc: off, nothing left to drain
  const tower = s.machines[0];
  tower.vitals = { ...tower.vitals, cpuTemp: null, swapGrowing: true };
  tower.pushFailing = true;
  tower.github = { state: 'login', canPush: false };
  Object.assign(tower.caps.find((c) => c.name === 'browser'), { ok: false, why: 'chromium gone', lostAt: s.now - 60_000 });
  const items = (state) => [...dom(state).querySelectorAll('.summary a')].map((a) => [a.textContent, a.className]).filter(([t]) => /^(tower|pc) /.test(t));
  assert.deepEqual(items(s), [['tower no CPU reading, swap growing, browser lost, push failing, not logged in to GitHub', 'warn'], ['pc off', '']]);
  for (const state of ['repo', 'workflow', 'missing']) {
    tower.github = { state, canPush: false };
    assert.match(items(s)[0][0], { repo: /GitHub login lacks repo scope$/, workflow: /GitHub login lacks workflow scope$/, missing: /gh missing$/ }[state]);
  }
  tower.github = { state: 'checking', canPush: false };
  assert.match(items(s)[0][0], /push failing$/); // a check under way is no warning
  const main = document.body.appendChild(document.createElement('main'));
  try {
    draw(main, view(fake));
    const link = [...main.querySelectorAll('.summary a')].find((a) => a.textContent === '10 waiting');
    link.focus();
    const more = structuredClone(fake);
    more.queued.push({ ...more.queued.at(-1), id: 899 });
    draw(main, view(more));
    assert.equal(main.querySelector('.summary a[href="#queued"]'), link);
    assert.deepEqual([link.textContent, document.activeElement === link], ['11 waiting', true]);
  } finally { main.remove(); }
});

// #175 (d): phone layout and accessibility. The rules of the shell's style, inside a media query or not.
const rulesIn = (media) => [...sheet.cssRules].filter((r) => (media ? r.media?.mediaText === media : r.selectorText)).flatMap((r) => (media ? [...r.cssRules] : [r]));
const ruleOf = (media, sel) => rulesIn(media).find((r) => r.selectorText.split(',').map((x) => x.trim()).includes(sel));
const phone = '(max-width: 600px)';

// #175 (d): every "what does this mean" is a button and its popover (the machine menu's pattern): a tap,
// a click or a key opens it, hover or focus too where the browser has interestfor. A title reaches
// neither touch nor keys, so none is left.
test('no explanation lives only in a title: each is a tap, a click or a key away (#175 d)', () => {
  const s = structuredClone(fake);
  s.running.find((j) => j.id === 815).exclusive = true;
  s.machines[1].pushFailing = true;
  s.machines[1].cannot = 'no csc.exe';
  s.machines[2].github = { state: 'login', canPush: false, requested: true };
  s.queued[0].place.source = 'history, like jobs';
  const main = dom(s);
  assert.deepEqual([...main.querySelectorAll('[title]')].map((e) => e.outerHTML.slice(0, 90)), []);
  const buttons = [...main.querySelectorAll('.explain')];
  const ids = buttons.map((b) => b.getAttribute('popovertarget'));
  assert.equal(new Set(ids).size, ids.length, 'one popover each');
  for (const b of buttons) {
    assert.equal(b.tagName, 'BUTTON');
    assert.equal(b.getAttribute('interestfor'), b.getAttribute('popovertarget'));
    assert.equal(b.getAttribute('popovertargetaction'), 'show');
    assert.ok(about(main, b), b.textContent);
  }
  const said = (re) => buttons.filter((b) => re.test(b.textContent)).map((b) => about(main, b));
  const tile = (name) => [...main.querySelectorAll('.tile')].find((x) => x.querySelector('h3').textContent === name);
  assert.match(about(main, tile('tower').querySelector('.load')), /^the bar: cores held, its running jobs' cores of its budget; its tick: threads busy, its real load$/);
  assert.deepEqual(said(/^held whole/), ['it runs nothing else until #815 ends']);
  assert.deepEqual(said(/^push failing$/), ['the server cannot push to it']);
  assert.deepEqual(said(/^cannot run jobs: no csc\.exe$/), ['its worker runs no job until this is fixed']);
  assert.deepEqual(said(/waiting$/), ['estimated time from history, like jobs']);
  assert.deepEqual(buttons.filter((b) => b.getAttribute('aria-label') === '#812: its whole last line').map((b) => about(main, b)), [s.running[0].lastLine]);
  assert.deepEqual(said(/^(3 failed|cancelled)$/), ['exit 1', 'cancelled on the page', 'cancelled by agents']);
  assert.deepEqual(said(/^33 m · over by/), ['usually done by ~28 m']);
  // A login asked for: its disabled button says why beside it; the job's link says where it goes.
  assert.match(main.querySelector('[data-post$="/github"]').nextElementSibling.textContent, /^login requested: its worker starts it at its next beat$/);
  assert.equal(main.querySelector('.job a').getAttribute('aria-label'), '#812: its log');
});

// #175 (d): the tiles' names were h3 under the h1, a level skipped: a "Machines" h2 for them, read by a
// screen reader and not drawn.
test('headings go one level at a time: a hidden "Machines" heading over the tiles (#175 d)', () => {
  const main = dom(fake);
  const levels = [...main.querySelectorAll('h1, h2, h3')].map((h) => Number(h.tagName[1]));
  for (const [i, n] of levels.entries()) assert.ok(i === 0 || n - levels[i - 1] <= 1, levels.join());
  const h = main.querySelector('h2.sr');
  assert.deepEqual([h.textContent, h.nextElementSibling.id], ['Machines', 'machines']);
  const sr = ruleOf(null, '.sr').style;
  assert.deepEqual(['position', 'width', 'height', 'overflow', 'clip-path', 'white-space'].map((p) => sr.getPropertyValue(p)), ['absolute', '1px', '1px', 'hidden', 'inset(50%)', 'nowrap']);
});

// #175 (d): on a phone the four tiles took 985 px before the first job. Each is one row there: its name,
// state, bar, CPU and any warning in words; a tap (a native checkbox, so no script and no request)
// shows the rest. lit binds no checked: an open tile stays open across polls.
test('on a phone a tile is one row: name, state, bar, CPU, any warning; a tap shows the rest, kept across polls (#175 d)', () => {
  const s = structuredClone(fake);
  s.machines[0].vitals = { ...s.machines[0].vitals, cpuTemp: null, cpuTempWhy: 'file stale', swapGrowing: true };
  const main = document.createElement('main');
  draw(main, view(s));
  const tile = (name) => [...main.querySelectorAll('.tile')].find((x) => x.querySelector('h3').textContent === name);
  const brief = (name) => tile(name).querySelector(':scope > header > label.brief');
  const words = (name) => [...brief(name).querySelectorAll('.bits > :is(.warn, .hot)')].map((x) => x.textContent);
  const cpu = (name) => [brief(name).querySelector('b').textContent, brief(name).querySelector('b').className];
  assert.deepEqual([cpu('mac'), words('mac')], [['96°', 'hot'], ['CPU hot', 'RAM high', 'disk low']]);
  assert.deepEqual([cpu('tower'), words('tower')], [['–', 'warn'], ['no CPU reading', 'swap growing']]);
  assert.deepEqual(words('pc'), []);
  assert.deepEqual([...brief('mac').querySelectorAll('.bits > .hot')].map((x) => x.textContent), ['CPU hot']); // red, the rest amber
  const gpu = structuredClone(s);
  gpu.machines[1].vitals.gpuTemp = 88;
  assert.deepEqual([...dom(gpu).querySelectorAll('.tile')][1].querySelector('.brief .bits > .hot').textContent, 'GPU hot');
  for (const t of main.querySelectorAll('.tile:not(.offline)')) { // an offline one: its own test
    const name = t.querySelector('h3').textContent;
    const box = brief(name).querySelector('input.expand');
    assert.deepEqual([box.type, box.getAttribute('aria-label')], ['checkbox', `${name}: show all`]);
    assert.equal(brief(name).querySelector('.bar').outerHTML, t.querySelector(':scope > .bar').outerHTML); // the same bar
  }
  assert.equal(ruleOf(null, '.brief').style.getPropertyValue('display'), 'none'); // wider: the whole tile, no toggle
  assert.equal(ruleOf(phone, '.brief').style.getPropertyValue('display'), 'flex');
  const fold = rulesIn(phone).find((r) => r.selectorText === '.tile:not(:has(.expand:checked)) > :not(header, .github, .stale)');
  assert.equal(fold?.style.getPropertyValue('display'), 'none'); // a GitHub login it waits for stays in sight, and an offline one's stale line
  const box = brief('mac').querySelector('input');
  box.checked = true;
  const next = structuredClone(s);
  next.machines[2].vitals.diskFreeGB = 40;
  draw(main, view(next));
  assert.equal(brief('mac').querySelector('input'), box);
  assert.equal(box.checked, true);
  assert.deepEqual(words('mac'), ['CPU hot', 'RAM high']);
});

// #175 (d): on a phone the history table was 623 px wide in a 345 px box. Each row is a two-line card
// there, id, result, took / lane, machine, ended; its kind, tests, peak temp and links a tap away.
test('history on a phone: two-line cards, the rest a tap away (#175 d)', () => {
  const main = dom(fake);
  for (const tr of main.querySelectorAll('tbody tr')) {
    assert.deepEqual([...tr.children].map((td) => td.className.split(' ')[0]), ['id', 'lane', 'kind', 'machine', 'exit', 'took', 'tests', 'temps', 'ended', 'links', 'tog']);
    const box = tr.querySelector('td.tog input.expand');
    assert.deepEqual([box.type, box.getAttribute('aria-label')], ['checkbox', `${tr.querySelector('a').textContent}: show all`]);
  }
  assert.equal(ruleOf(null, 'td.tog').style.getPropertyValue('display'), 'none');
  assert.equal(ruleOf(phone, '.scroll thead').style.getPropertyValue('display'), 'none');
  assert.equal(ruleOf(phone, '.scroll tr').style.getPropertyValue('grid-template-areas'), '"id exit took tog" "lane machine ended tog" "kind tests tests tog" "temps temps links tog"');
  const fold = rulesIn(phone).find((r) => r.selectorText === '.scroll tr:not(:has(.expand:checked)) :is(.kind, .tests, .temps, .links)');
  assert.equal(fold?.style.getPropertyValue('display'), 'none');
  for (const area of ['id', 'exit', 'took', 'lane', 'machine', 'ended', 'kind', 'tests', 'temps', 'links', 'tog']) {
    assert.equal(ruleOf(phone, `.scroll td.${area}`)?.style.getPropertyValue('grid-area'), area, area);
  }
});

// #175 (d): four compact tiles fit in one row down to 900 px (2×2 at 1000 px before); one column on a phone.
test('tiles: four in a row from 900 px, one column on a phone (#175 d)', () => {
  assert.equal(ruleOf('(min-width: 900px)', '.tiles')?.style.getPropertyValue('grid-template-columns'), 'repeat(4, minmax(0, 1fr))');
  assert.equal(ruleOf(phone, '.tiles')?.style.getPropertyValue('grid-template-columns'), '1fr');
  assert.equal(ruleOf('(min-width: 1050px)', '.tiles'), undefined);
  assert.equal(ruleOf('(max-width: 525px)', '.tiles'), undefined);
});

// #175 (d): three type sizes (13 px body, 12 px secondary, 16–20 px headings), chips 12 px; 32 px
// buttons on a phone; a bar's track 3:1 against its card in both themes; vitals in fixed slots, so a
// word that comes ("growing") moves no other value.
const hex = (c) => (c.length === 4 ? '#' + [...c.slice(1)].map((x) => x + x).join('') : c);
const lum = (c) => hex(c).slice(1).match(/../g).map((x) => parseInt(x, 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
test('three type sizes, chips 12 px; 32 px buttons on a phone; bar tracks at 3:1; vitals in fixed slots (#175 d)', () => {
  const css = shell.slice(shell.indexOf('<style>'), shell.indexOf('</style>'));
  const sizes = [...css.matchAll(/font(?:-size)?:\s*([^;}]*)/g)].map((m) => m[1].match(/(\d+)px/)?.[1]).filter(Boolean);
  assert.deepEqual([...new Set(sizes)].sort(), ['12', '13', '16', '20']);
  assert.equal(ruleOf(null, 'body').style.getPropertyValue('font').match(/\d+px/)[0], '13px');
  for (const sel of ['.chip', '.labels']) assert.equal(ruleOf(null, sel).style.getPropertyValue('font-size'), '12px', sel);
  for (const sel of ['.b', '.more']) assert.equal(ruleOf(phone, sel)?.style.getPropertyValue('min-height'), '32px', sel);
  for (const vars of [rootVars, darkVars]) assert.ok(ratio(vars['--track'], vars['--card']) >= 3, `${vars['--track']} on ${vars['--card']}: ${ratio(vars['--track'], vars['--card']).toFixed(2)}`);
  assert.match(ruleOf(null, '.bar').style.getPropertyValue('box-shadow'), /^inset 0 0 0 1px var\(--track\)$/);
  assert.deepEqual([rootVars['--line'], darkVars['--line']], ['#c9ced6', '#3a424d']); // borders: the audit's, darker than before
  assert.equal(ruleOf(null, '.vitals span').style.getPropertyValue('display'), 'flex'); // #213: one a line, so each slot is fixed
});

// #175 (d) review: a tile's warnings are one list, built once from the tile's own flags, each word with
// its class: the summary says them and a folded phone tile shows them, in the same words and colours
// (GPU hot was red on the tile and amber in the brief, and missing from the summary; a lost capability
// and a bar over its limit, amber, said nothing in words on a folded tile).
test('a tile\'s warnings: one list, each with its class, in the summary and on a folded phone tile (#175 d review)', () => {
  const s = structuredClone(fake);
  const pc = s.machines[1];
  pc.on = true; // not off or draining: its words are its warnings
  pc.vitals = { ...pc.vitals, gpuTemp: 88 };
  pc.cores = 8; // of 6
  pc.loadMax = 8; // 9.8 busy
  Object.assign(pc.caps.find((c) => c.name === 'browser'), { ok: false, why: 'chromium gone', lostAt: s.now - 60_000 });
  const main = dom(s);
  const tile = [...main.querySelectorAll('.tile')].find((x) => x.querySelector('h3').textContent === 'pc');
  const brief = [...tile.querySelectorAll('.brief .bits > :is(.warn, .hot)')].map((x) => [x.textContent, x.className]);
  assert.deepEqual(brief, [['GPU hot', 'hot'], ['cores over by 2', 'warn'], ['threads over by 1.8', 'warn'], ['browser lost', 'warn']]);
  assert.deepEqual(view(s).machines[1].warns.map((w) => [w.text, w.cls]), brief);
  const item = [...main.querySelectorAll('.summary a')].find((a) => a.textContent.startsWith('pc '));
  assert.deepEqual([item.textContent, item.className], ['pc GPU hot, cores over by 2, threads over by 1.8, browser lost', 'hot']);
  assert.equal(tile.querySelector('.vitals .hot').textContent, '88°'); // the same red on the open tile
  assert.doesNotMatch(readFileSync(new URL('../template.mjs', import.meta.url), 'utf8'), /'CPU hot'/); // no word compared for its colour
  // Alone, each says its own colour: throttling red, a GitHub login amber.
  const alone = (set) => {
    const t = structuredClone(fake);
    t.machines[1].on = true;
    set(t.machines[1]);
    const a = [...dom(t).querySelectorAll('.summary a')].find((x) => x.textContent.startsWith('pc '));
    return [a.textContent, a.className];
  };
  assert.deepEqual(alone((m) => (m.vitals.throttled = true)), ['pc throttling', 'hot']);
  assert.deepEqual(alone((m) => (m.github = { state: 'login', canPush: false })), ['pc not logged in to GitHub', 'warn']);
});

// #175 (d) review: an offline machine on a phone says offline and when it was last seen, like the
// summary; its old vitals are no current warning, and its stale line stays in sight folded.
test('an offline machine on a phone: offline and last seen, no old vitals as warnings, its stale line in sight (#175 d review)', () => {
  const s = structuredClone(fake);
  const pad = s.machines[3];
  pad.vitals = { ...pad.vitals, cpuTemp: 95, memUsedPct: 97, diskFreeGB: 3, throttled: true }; // from before it went silent
  const main = dom(s);
  const tile = [...main.querySelectorAll('.tile')].find((x) => x.querySelector('h3').textContent === 'pad');
  assert.deepEqual(view(s).machines[3].warns, []);
  const brief = tile.querySelector(':scope > header > label.brief');
  assert.deepEqual([brief.querySelector('input.expand')?.type, brief.querySelector('input.expand')?.getAttribute('aria-label'), brief.querySelector('.bits'), brief.textContent.trim()], ['checkbox', 'pad: show all', null, '']);
  const header = tile.querySelector(':scope > header');
  assert.deepEqual([/throttling/.test(header.textContent), header.querySelector('.hot')], [false, null]); // an old reading, no current warning
  assert.deepEqual([tile.querySelector('header .state').textContent, tile.querySelector('header .seen').textContent], ['offline', 'last seen 12 m ago']);
  assert.deepEqual([...main.querySelectorAll('.summary a')].filter((a) => a.textContent.startsWith('pad ')).map((a) => a.textContent), ['pad offline']);
  const stale = tile.querySelector(':scope > .stale');
  assert.equal(stale.textContent, 'Vitals and capabilities are from before it went silent.');
  const fold = rulesIn(phone).find((r) => /^\.tile:not\(:has\(\.expand:checked\)\) > :not\(/.test(r.selectorText));
  assert.equal(stale.matches(fold.selectorText.replace('.tile:not(:has(.expand:checked)) > ', '')), false);
  assert.equal(ruleOf(phone, '.offline .brief')?.style.getPropertyValue('flex-basis'), '16px'); // its chevron beside "last seen", not a line of its own
});
// #202 (1, 2): how a run was stopped comes before its tests (a run killed at its max with 3 failed
// tests read "3 failed"), and `jobq status` says what the page says: one rule, outcome.mjs.
test('history: a stopped run says so before its tests; one rule with jobq status (#202)', async () => {
  const { outcome } = await import('../outcome.mjs');
  const s = structuredClone(fake);
  const at = (id) => s.recent.find((j) => j.id === id);
  Object.assign(at(814), { state: 'failed', stop: 'max', max: 30, exit: -1, reason: 'past its max of 30 min' }); // its counts say 3 failed
  Object.assign(at(811), { state: 'failed', exit: -1, reason: 'machine lost twice', counts: { passed: 2, failed: 1 } });
  const v = view(s);
  const row = (id) => v.recent.find((j) => j.id === id);
  assert.deepEqual(['result', 'resultClass', 'resultTitle'].map((k) => row(814)[k]), ['past its max', 'bad', 'past its max of 30 min']);
  assert.deepEqual(['result', 'resultClass', 'resultTitle'].map((k) => row(811)[k]), ['stopped', 'bad', 'machine lost twice']);
  for (const j of s.recent) assert.deepEqual([row(j.id).result, row(j.id).resultClass], [outcome(j).text, outcome(j).cls], String(j.id));
  assert.deepEqual(outcome({ state: 'done', exit: 0, counts: { failed: 3 } }), { text: 'exit 0', cls: 'ok', why: "its log's last test summary lists 3 failed; the exit decides" });
  assert.deepEqual(outcome({ state: 'failed', exit: 1, counts: { passed: 6, failed: 1 }, reason: null }), { text: '1 failed', cls: 'bad', why: 'exit 1' });
  assert.deepEqual(outcome({ state: 'failed', exit: 2, counts: null, reason: null }), { text: 'exit 2', cls: 'bad', why: '' });
  // No red test, but some never ran: a time limit cut the run. One with a red test says that first.
  assert.deepEqual(outcome({ state: 'failed', exit: 1, counts: { passed: 188, skipped: 43, notRun: 61 }, reason: null }), { text: 'cut off, 61 not run', cls: 'bad', why: 'exit 1' });
  assert.equal(outcome({ state: 'failed', exit: 1, counts: { failed: 1, notRun: 61 } }).text, '1 failed');
  assert.equal(outcome({ state: 'done', exit: 0, counts: { passed: 5, notRun: 2 } }).text, 'exit 0');
  // Cancelled says so in its own colour, before any failed tests, with its reason.
  assert.deepEqual(outcome({ state: 'cancelled', exit: 143, counts: { failed: 2 }, reason: 'cancelled on the page' }), { text: 'cancelled', cls: 'cancelled', why: 'cancelled on the page' });
});

// #202 (3): the view sends every blank, the Tests cell's too; the template writes none itself.
test('history: the Tests cell\'s blank comes from the view (#202)', () => {
  const v = view(fake);
  assert.deepEqual([v.recent.find((j) => j.id === 810).noTests, v.recent.find((j) => j.id === 814).noTests], ['–', '']);
  assert.doesNotMatch(readFileSync(new URL('../template.mjs', import.meta.url), 'utf8'), /'–'/);
  const r810 = [...dom(fake).querySelectorAll('tbody tr')].find((tr) => tr.textContent.includes('#810'));
  assert.equal(r810.querySelector('td.tests').textContent, '–');
});

// #202 (4): a wrapped summary line never starts with its "·": each item but the last ends with it,
// not underlined with its link; the strip and the lane chips are named for a screen reader.
test('summary: separators end an item, never start a line; the strip and the lanes have names (#202)', () => {
  const sep = ruleOf(null, '.summary a:not(:last-child)::after');
  assert.deepEqual([sep?.style.getPropertyValue('content'), sep?.style.getPropertyValue('display')], ["'·'", 'inline-block']);
  assert.equal(rulesIn(null).some((r) => /::before/.test(r.selectorText) && /\.summary/.test(r.selectorText)), false);
  const main = dom(fake);
  assert.equal(main.querySelector('nav.summary').getAttribute('aria-label'), 'Summary');
  const lanes = main.querySelector('.lanes');
  assert.deepEqual([lanes.getAttribute('role'), lanes.getAttribute('aria-label')], ['group', 'Lanes']);
});

// #202 (5): "show 50": its box a step from its words, and a double tap does not select them.
test('history: the show-50 box sits apart from its words, which a tap does not select (#202)', () => {
  assert.equal(ruleOf(null, '#history-all')?.style.getPropertyValue('margin-right'), '6px');
  assert.equal(ruleOf(null, '.more-history').style.getPropertyValue('user-select'), 'none');
});

// #202 (6): "yesterday" by the calendar: the day after the clocks go forward is 23 h from its start,
// so 24 h back lands two days before.
test('history: "yesterday" by the calendar, after a DST change too (#202)', () => {
  const tz = process.env.TZ;
  process.env.TZ = 'Europe/London';
  try {
    const s = structuredClone(fake);
    s.now = Date.parse('2026-03-30T00:30:00+01:00'); // 29 March 2026: the UK's clocks went forward
    const j = s.recent.find((x) => x.id === 816);
    j.ended = Date.parse('2026-03-29T12:00:00+01:00');
    j.started = j.ended - 7 * 60_000;
    assert.equal(view(s).recent.find((x) => x.id === 816).ended, 'yesterday 12:00');
    j.ended = Date.parse('2026-03-28T23:00:00Z');
    assert.equal(view(s).recent.find((x) => x.id === 816).ended, '28 Mar 23:00');
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

// #202 (7): under Queued a lane chip says what waits; what runs is the Running section's.
test('queued: a lane chip says what waits, not what runs (#202)', () => {
  const main = dom(fake);
  const chip = (name) => [...main.querySelectorAll('.lanechip')].find((c) => c.querySelector('b').textContent === name);
  assert.deepEqual(['bugs', 'docs'].map((n) => chip(n).querySelector('.dim').textContent), ['7 waiting', '0 waiting']);
  assert.doesNotMatch(main.querySelector('.lanes').textContent, /running/);
});

// #210: on a phone a history card's time gets the room its id and result leave, so an over-time
// time ("33 m · over by 13 m (expected ~20 m)") takes two lines, not three.
test('history on a phone: the time takes the room the id and result leave (#210)', () => {
  assert.equal(ruleOf(phone, '.scroll tr').style.getPropertyValue('grid-template-columns'), 'auto auto minmax(0, 1fr) 32px');
});

// #213: four tiles in a row left each vitals slot 56 px at 900 px, so "Disk free 212 GB" took two
// lines, and so did "212 GB" at 1280 px. A tile lists its vitals one a line, the label at the left
// and the value at the right: each has the tile's width, and a word that comes still moves no
// other value. (A real browser's measure, 900 to 1100 px: the PR.)
test('a tile lists its vitals one a line, label left and value right, so none wraps (#213)', () => {
  const main = dom(fake);
  for (const t of main.querySelectorAll('.tile:not(.offline)')) {
    for (const slot of t.querySelectorAll('.vitals > div > span')) assert.equal(slot.querySelector('b').matches('.vitals b:first-of-type'), true, slot.textContent);
  }
  const slot = ruleOf(null, '.vitals span')?.style;
  assert.deepEqual([slot?.getPropertyValue('display'), slot?.getPropertyValue('gap')], ['flex', '4px']);
  const value = ruleOf(null, '.vitals b:first-of-type')?.style;
  assert.deepEqual([value?.getPropertyValue('margin-left'), value?.getPropertyValue('text-align')], ['auto', 'right']);
  const columns = [...sheet.cssRules].flatMap((r) => (r.cssRules ? [...r.cssRules] : [r])).filter((r) => r.selectorText?.includes('.vitals') && r.style.getPropertyValue('grid-template-columns'));
  assert.deepEqual(columns.map((r) => r.selectorText), [], 'no vitals slot shares a line');
});

// #213: an opened history card on a phone named none of its cells: "spec" or "CPU 92°" stood alone.
// Each cell the tap shows says what it is, in its column's heading (the links say "log" and "files").
test('history on a phone: an opened card names its cells, in their column headings (#213)', () => {
  const main = dom(fake);
  const heads = [...main.querySelectorAll('thead th')].map((th) => th.textContent);
  for (const [cell, head] of [['kind', 'Kind'], ['tests', 'Tests'], ['temps', 'Peak temp']]) {
    assert.ok(heads.includes(head), head);
    assert.equal(ruleOf(phone, `.scroll td.${cell}::before`)?.style.getPropertyValue('content'), `"${head}"`, cell);
    assert.equal(ruleOf(null, `.scroll td.${cell}::before`), undefined, `${cell}: wider, the heading says it`);
  }
  const label = rulesIn(phone).find((r) => r.selectorText === '.scroll :is(td.kind, td.tests, td.temps)::before').style;
  assert.deepEqual([label.getPropertyValue('color'), label.getPropertyValue('margin-right')], ['var(--dim)', '5px']);
});

// #213: lit's repeat moves a row's node when a job takes another place in the order, and a browser
// closes an open popover whose node leaves the document, even for the moment insertBefore takes.
// jsdom has neither popovers nor that rule. Here a data-open mark is the open state: ':popover-open'
// matches it, an insertBefore of a node that has a parent drops the marks in what it moves (the
// browser's rule), and a click on a button opens its popover the browser's way (show, or toggle).
function popovers(main) {
  const { Element, Node } = document.defaultView;
  const { matches } = Element.prototype;
  const { insertBefore } = Node.prototype;
  Element.prototype.matches = function (sel) { return sel === ':popover-open' ? this.hasAttribute('data-open') : matches.call(this, sel); };
  Node.prototype.insertBefore = function (node, ref) {
    if (node.parentNode && node.nodeType === 1) for (const p of [node, ...node.querySelectorAll('[data-open]')]) p.removeAttribute('data-open');
    return insertBefore.call(this, node, ref);
  };
  const clicked = [];
  const click = (e) => {
    const id = e.target.getAttribute?.('popovertarget');
    if (!id) return;
    clicked.push(e.target);
    const p = main.querySelector(`[id="${id}"]`);
    p.toggleAttribute('data-open', e.target.getAttribute('popovertargetaction') === 'show' || !p.hasAttribute('data-open'));
  };
  main.addEventListener('click', click);
  return { clicked, done: () => { Object.assign(Element.prototype, { matches }); Object.assign(Node.prototype, { insertBefore }); main.removeEventListener('click', click); } };
}
test('an open popover stays open when its row moves, opened again by its own button (#213)', () => {
  const main = document.createElement('main');
  draw(main, view(fake));
  const fake2 = popovers(main);
  try {
    const row = (id) => [...main.querySelectorAll('.job')].find((r) => r.querySelector('a').textContent === `#${id}`);
    const pop = main.querySelector('[id="last-812"]');
    const button = row(812).querySelector('[popovertarget="last-812"]');
    button.click();
    fake2.clicked.length = 0;
    const moved = structuredClone(fake);
    moved.running.push(moved.running.shift()); // 812 goes from first to last
    draw(main, view(moved));
    assert.deepEqual([...main.querySelectorAll('#running ~ .jobs .job a')].slice(0, moved.running.length).map((a) => a.textContent), moved.running.map((j) => `#${j.id}`));
    assert.equal(main.querySelector('[id="last-812"]'), pop);
    assert.equal(pop.hasAttribute('data-open'), true, 'still open after the move');
    assert.deepEqual(fake2.clicked, [button], 'its own button, once');
    assert.deepEqual([...main.querySelectorAll('[data-open]')], [pop], 'no other opened');
    // One that did not move stays open and is not clicked again: a menu's button toggles, and would close it.
    pop.removeAttribute('data-open');
    const menu = main.querySelector('[popovertarget="actions-tower"]');
    menu.click();
    fake2.clicked.length = 0;
    draw(main, view(fake));
    assert.equal(main.querySelector('[id="actions-tower"]').hasAttribute('data-open'), true);
    assert.deepEqual(fake2.clicked, []);
    // One the user closed stays closed.
    main.querySelector('[id="actions-tower"]').removeAttribute('data-open');
    draw(main, view(moved));
    assert.deepEqual([...main.querySelectorAll('[data-open]')], []);
  } finally { fake2.done(); }
});

// #213: the running job's last line was a button (its full text a tap away), so it could not be
// drag-selected and copied. The line is text, and a "…" button beside it shows the whole line.
test('a running row\'s last line is text that selects; a button beside it shows the whole line (#213)', () => {
  const main = dom(fake);
  const j = fake.running[0];
  const line = main.querySelector('.line .last');
  assert.deepEqual([line.tagName, line.textContent, line.closest('button')], ['SPAN', j.lastLine, null]);
  const full = line.parentElement.querySelector('button.explain');
  assert.deepEqual([full.textContent, full.getAttribute('aria-label')], ['…', `#${j.id}: its whole last line`]);
  assert.equal(about(main, full), j.lastLine);
  assert.equal(colourOf(line, 'user-select'), null);
  assert.equal(ruleOf(phone, '.explain.full')?.style.getPropertyValue('min-height'), '32px'); // a phone's target
});

// #253: a running row says its CPU set; a tile whose runs' sets share a core says so, in its load
// line and its warnings.
test('a running row shows its CPU set; overlapping sets warn on the tile (#253)', () => {
  const s = structuredClone(fake);
  s.running[0].cpus = '0-11';
  s.machines[0].setsOverlap = true;
  const v = view(s);
  assert.match(v.running.find((j) => j.id === 812).where, / · CPUs 0-11$/);
  assert.doesNotMatch(v.running.find((j) => j.id === 815).where, /CPUs/);
  const tower = v.machines.find((m) => m.name === 'tower');
  assert.ok(tower.warns.some((x) => x.text === 'CPU sets overlap'), JSON.stringify(tower.warns));
  assert.ok(!v.machines.find((m) => m.name === 'pc').warns.some((x) => x.text === 'CPU sets overlap'));
  const main = dom(s);
  const tile = [...main.querySelectorAll('.tile')].find((x) => x.querySelector('h3').textContent === 'tower');
  assert.match(tile.querySelector('.load').textContent, /threads busy · CPU sets overlap/);
});

// #48: every run row says its slot the same way, running or in history: the slot it reused and the
// commit that slot last ran, or a fresh slot; a row with no slot (none yet, or no checkout) says nothing.
test('a run\'s slot on its row and in history: reused with the commit it last ran, or fresh (#48)', () => {
  const s = structuredClone(fake);
  Object.assign(s.running[0], { slot: 's1', slot_last: 'ab12cd34ef'.repeat(4) });
  Object.assign(s.running[1], { slot: 's3', slot_last: null });
  Object.assign(s.recent[0], { slot: 's2', slot_last: 'ab12cd34ef'.repeat(4) });
  Object.assign(s.recent[1], { slot: 's1', slot_last: null });
  Object.assign(s.queued[0], { slot: 's4', slot_last: null }); // a requeued job keeps its last run's
  const v = view(s);
  assert.deepEqual(v.running.slice(0, 3).map((j) => j.slot), ['slot s1 reused (last ran ab12cd34e)', 'fresh slot', '']);
  assert.match(v.running[0].where, / · slot s1 reused \(last ran ab12cd34e\)$/);
  assert.doesNotMatch(v.running[2].where, /slot/);
  assert.deepEqual(v.recent.slice(0, 2).map((j) => j.slot), ['slot s2 reused (last ran ab12cd34e)', 'fresh slot']);
  assert.ok(v.queued.every((j) => j.slot === '' && !/slot/.test(j.where))); // a waiting job has none yet
  const main = dom(s);
  const history = [...main.querySelectorAll('tr')].find((x) => x.querySelector('.id')?.textContent === `#${s.recent[0].id}`);
  assert.match(history.querySelector('.machine').textContent, /slot s2 reused \(last ran ab12cd34e\)/);
  assert.match([...main.querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#812').textContent, /slot s1 reused \(last ran ab12cd34e\)/);
});

// #260, #299: a run's PSI "some" wait is plain information on its row and its history row, never a
// warning, however high its "full" and throttled shares: none tells a squeezed run from a healthy one.
test('a run says how much it waited for a CPU, plainly, and never a warning (#260, #299)', () => {
  const s = structuredClone(fake);
  Object.assign(s.running[0], { stall: 0.56, stall_full: 0.5, cpu_throttled: 0.5, shared: 0, cap: 12 });
  Object.assign(s.running[1], { stall: 0.31, shared: 1 });
  s.running[2].stall = 0.004;
  Object.assign(s.recent[0], { stall: 0.4, stall_full: 0.5, cpu_throttled: 0.5, shared: 0, cap: 12 });
  Object.assign(s.recent[1], { stall: 0.52, shared: 2 }); // #317: beside a CI hold, whose CPUs are anyone's
  const v = view(s);
  assert.deepEqual(v.running.slice(0, 3).map((j) => j.waited), ['waited 56 %', 'waited 31 % (shared cores)', '']);
  assert.equal(v.recent[0].waited, 'waited 40 %');
  assert.equal(v.recent[1].waited, 'waited 52 % (beside a run with no CPU set)');
  // #299 (18 Dec): those runs by name and for how long, the longest first.
  s.recent[1].shared_by = [{ id: 2299, kind: 'ci', ms: 121_000 }, { id: 2277, kind: 'spec', ms: 30_000 }];
  assert.equal(view(s).recent[1].waited, 'waited 52 % (beside a run with no CPU set: CI hold #2299, 2 min; spec #2277, under 1 min)');
  const time = [...dom(s).querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#812').querySelector('.time');
  assert.match(time.textContent, /waited 56 %/);
  assert.equal(time.querySelector('.warn'), null, 'information, not a warning');
  assert.doesNotMatch(dom(s).textContent, /starved/);
});

// #268: a run whose set shares CPUs with another's says so on its row, with which CPUs, and why.
test('a run whose CPU set shares CPUs says so on its row, with which and why; one that shares none says nothing (#268)', () => {
  const s = structuredClone(fake);
  s.running[0].sharesWith = [{ id: 813, cpus: '0-1' }, { id: 814, cpus: '4' }];
  s.running[1].sharesWith = [];
  const v = view(s);
  const why = 'placed before its machine said how its sets are cut, or a run from before';
  assert.deepEqual(v.running.slice(0, 3).map((j) => j.shares), [`shares CPUs 0-1 with #813, 4 with #814: ${why}`, '', '']);
  const main = dom(s);
  const row = [...main.querySelectorAll('.job')].find((x) => x.querySelector('a').textContent === '#812');
  assert.equal(row.querySelector('.time .warn').textContent, `shares CPUs 0-1 with #813, 4 with #814: ${why}`);
});

// #297: a worker on another jobq than the server warns on its tile and in the summary.
test('a machine whose worker runs another jobq than the server warns, with how long; unknown too (#297)', () => {
  const s = structuredClone(fake);
  s.jobq = 'd'.repeat(40);
  s.machines[0].jobq = 'd'.repeat(40);
  Object.assign(s.machines[1], { jobq: '3'.repeat(40), jobqSince: s.now - 65 * 60_000 });
  Object.assign(s.machines[2], { jobq: 'unknown', jobqSince: s.now - 30_000 });
  const v = view(s);
  const warns = (name) => v.machines.find((m) => m.name === name).warns.map((x) => x.text);
  assert.ok(!warns('tower').some((x) => /jobq/.test(x)), JSON.stringify(warns('tower')));
  assert.ok(warns('pc').includes("jobq 3333333, not the server's, for 1.1 h"), JSON.stringify(warns('pc')));
  assert.ok(warns('mac').includes("jobq unknown, not the server's, for 30 s"), JSON.stringify(warns('mac')));
  assert.ok(!warns('pad').some((x) => /jobq/.test(x)), 'offline: its warnings are its offline word');
  assert.match(dom(s).textContent, /pc draining, jobq 3333333, not the server's, for 1\.1 h/); // the summary (pc runs a job, off)
});

test('each machine tile says its pace and where it came from; the page says the pace reference and when it moved (#316)', () => {
  const s = structuredClone(fake);
  s.machines[0].pace = { pace: 1, from: 'reference' };
  s.machines[1].pace = { pace: 0.65, from: 'learned', keys: 14, tools: { playwright: { pace: 0.7, keys: 3 } } };
  s.paceRef = { machine: s.machines[0].name, scale: 1, since: s.now - 5 * 60_000, was: 'old', why: 'old off 3 days' };
  const main = dom(s);
  const tiles = [...main.querySelectorAll('#machines .tile')];
  assert.equal(tiles[0].querySelector('.pace').textContent, 'pace 1 (the reference)');
  assert.equal(tiles[1].querySelector('.pace').textContent, 'pace 0.65 (learned from 14 keys; playwright 0.7 from 3)');
  assert.equal(main.querySelector('.pace-ref').textContent, `pace reference: ${s.machines[0].name}, a stated minute = 1 × its time, since 5 m ago (was old: old off 3 days)`);
  // A seed says so, with the keys it shares.
  s.machines[1].pace = { pace: 3, from: 'seed', keys: 2 };
  assert.equal(dom(s).querySelectorAll('#machines .pace')[1].textContent, 'pace 3 (configured: 2 keys shared, too few)');
  // #324: a setup change, until 3 keys under the new one.
  Object.assign(s.machines[1], { pace: { pace: 1.52, from: 'old setup', keys: 8, now: 1 }, setupAt: s.now - 2 * 3_600_000 });
  assert.equal(dom(s).querySelectorAll('#machines .pace')[1].textContent, 'pace 1.52 (setup changed 2.0 h ago, pace from the old setup until 3 keys (1 now))');
});

// #339: GPU pages on the page. A tile with them says how many are taken; one whose GPU has none set
// says so; a waiting row says whether it gets the GPU, and why not; a running one, whether it has it.
test('#339 GPU pages: the tile, a waiting row with or without the GPU, the gpu wait and planned pages, a running row', () => {
  const s = structuredClone(fake);
  Object.assign(s.machines.find((m) => m.name === 'tower'), { gpuPages: 8, gpuTaken: 4 });
  // The pc offers a GPU (its never taken away here) with no pages set.
  const pc = s.machines.find((m) => m.name === 'pc');
  Object.assign(pc, { gpuPages: null, gpuTaken: 0, caps: pc.caps.map((c) => (c.name === 'gpu' ? { name: 'gpu', ok: true, why: '' } : c)) });
  Object.assign(s.machines.find((m) => m.name === 'mac'), { gpuPages: null, gpuTaken: 0 });
  const v = view(s);
  assert.deepEqual(Object.fromEntries(v.machines.map((m) => [m.name, m.gpuPages])), { tower: 'GPU 4 of 8 pages', pc: 'GPU pages not set', mac: '', pad: '' });
  const at = (id) => s.queued.find((j) => j.id === id);
  Object.assign(at(821).place, { gpu: 2 });
  Object.assign(at(818).place, { gpu: 0, noGpu: { kind: 'none' } });
  const until = s.now + 6 * 60_000;
  at(818).place.why = [
    { machine: 'tower', cores: 12, kind: 'gpu', taken: 6, max: 8, needs: 4, until },
    { machine: 'mac', cores: 8, kind: 'planned', what: ['gpu'], ids: [819], at: until },
  ];
  const v2 = view(s);
  const row = (id) => v2.queued.find((j) => j.id === id);
  assert.equal(row(821).waits, `likely the mac, ~in 1 m, until ~${hm(s.now + 8 * 60_000)} · with the GPU (2 pages)`);
  assert.equal(row(818).waits, `likely the tower, ~in 4 m, until ~${hm(s.now + 24 * 60_000)} · without the GPU: no machine that could start it now has one · not now: the tower's GPU (6 of 8 pages taken, it needs 4) until ~${hm(until)}`);
  assert.deepEqual(row(818).elsewhere, [{ machine: 'mac', cores: '8 cores', why: `the mac's GPU pages are planned for #819 at ~${hm(until)}` }]);
  // #379: the job planned first on its machine, and why it goes first.
  at(818).place.why = [
    { machine: 'tower', cores: 12, kind: 'cores', needs: 12, free: 0, until },
    { machine: 'tower', kind: 'ahead', ids: [819], from: until, to: s.now + 4 * 60_000, by: 'turn', lane: 'bugs', n: 1, other: 'shop', otherN: 0 },
  ];
  const tail = (w) => w.slice(w.indexOf('not now: '));
  assert.equal(tail(view(s).queued.find((j) => j.id === 818).waits), `not now: needs 12 cores, the tower has 0 free until ~${hm(until)}; the tower is planned first for #819 (~${hm(until)}–~${hm(s.now + 4 * 60_000)}): lanes take turns (bugs has 1 running or ahead, shop 0)`);
  at(818).place.why[1] = { ...at(818).place.why[1], by: 'priority', priority: 'high' };
  assert.match(view(s).queued.find((j) => j.id === 818).waits, /: a high priority job$/);
  // A running row with the GPU, and one that wanted it and runs without.
  Object.assign(s.running[0], { gpu: 4 });
  Object.assign(s.running[1], { gpu: 0, prefers: ['gpu'] });
  const v3 = view(s);
  assert.ok(v3.running[0].labels.some((l) => l.text === 'with the GPU (4 pages)'), JSON.stringify(v3.running[0].labels));
  assert.ok(v3.running[1].labels.some((l) => l.text === 'without the GPU'), JSON.stringify(v3.running[1].labels));
});
