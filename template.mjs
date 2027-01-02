import { html, render, nothing, repeat } from './lit-html.js';

export const pollMs = 5000;
const byName = x => x.name;
const byId = x => x.id;
const link = j => html`<a href="/api/jobs/${j.id}/log" aria-label="#${j.id}: its log">#${j.id}</a>`;
// A current button or one whose request waits stays disabled; what it waits for is said beside it.
const button = b => html`<button class="b${b.danger ? ' danger' : ''}${b.cancel ? ' cancel' : ''}${b.current ? ' current' : ''}${b.waiting ? ' waiting' : ''}" data-post=${b.post}
  data-ask=${b.ask ?? nothing} ?disabled=${b.current || !!b.waiting}>${b.label}</button>${b.waiting ? html`<span class="dim">${b.waiting}</span>` : nothing}`;
// What a word means (#175 d), never only in a title (touch and keys never see one): a button and its
// popover, the machine menu's pattern, open on a tap, a click or a key, on hover or focus where the
// browser has interestfor. lit binds no open: an open one stays open across polls (and draw() opens
// one again that a move closed).
// #325: each popover's anchor is its button by name, not only the implicit one a click on it sets: opened
// any other way, or in an engine without implicit popover anchors, position-area would fall back to the window.
const anchor = (id) => '--' + id.replace(/[^\w-]/g, '_');
const anchorOf = (id) => `anchor-name: ${anchor(id)}`;
const anchoredTo = (id) => `position-anchor: ${anchor(id)}`;
const explain = (id, cls, text, about, label) => html`<button class=${cls ? 'explain ' + cls : 'explain'} style=${anchorOf(id)} popovertarget=${id} popovertargetaction="show" interestfor=${id} aria-label=${label ?? nothing}>${text}</button><div popover class="about" style=${anchoredTo(id)} id=${id}>${about}</div>`;
const device = 'https://github.com/login/device';
const github = g => g ? html`<div class="github">${g.code
  ? html`<span>enter <code>${g.code}</code> at <a href=${device} target="_blank" rel="noopener">github.com/login/device</a></span>`
  : html`<span class=${g.warn ? 'warn' : 'dim'}>${g.text}</span>`}${g.login ? button(g.login) : nothing}</div>` : nothing;
const buttons = list => repeat(list, b => b.post, button);

// What it can run as chips; what it cannot behind one chip whose popover gives each reason, on a
// tap, a click or a key, and on hover or focus where the browser has interestfor (#175).
// A click only opens it (a mouse's hover may have just done so); a tap outside or Esc closes it.
const lacksLabel = (n) => `${n} ${n === 1 ? 'capability' : 'capabilities'} not here: show why`;
function caps(m) {
  const id = 'lacks-' + encodeURIComponent(m.name);
  return html`<div class="caps">${repeat(m.caps.lost, x => x.name, x => html`<span class="chip warn">${x.text}</span>`)}${m.caps.offers.length ? repeat(m.caps.offers, n => n, n => html`<span class="chip">${n}</span>`) : html`<span class="dim">can run nothing</span>`}${m.caps.asOf ? html`<span class="dim">(${m.caps.asOf})</span>` : nothing}${m.caps.lacks.length ? html`<button class="chip not" style=${anchorOf(id)} popovertarget=${id} popovertargetaction="show" interestfor=${id} aria-label="${lacksLabel(m.caps.lacks.length)}">+${m.caps.lacks.length} not here</button>
    <div popover class="lacks" style=${anchoredTo(id)} id=${id}>${repeat(m.caps.lacks, l => l.name, l => html`<div><b>${l.name}</b><span>${l.why}</span></div>`)}</div>` : nothing}</div>`;
}

const bar = m => html`<div class="bar${m.heldOver || m.busyOver ? ' over' : ''}"><i style="width:${m.held}%"></i>${m.tick == null ? nothing : html`<s style="left:${m.tick}%"></s>`}</div>`;
// On a phone (#175 d) a tile is its header and this one row, its bar, CPU and warnings in words (the
// summary's list); offline, its header's "offline" and when it was last seen, no old vitals. A tap on it
// (a native checkbox: no script, no request, and lit binds no checked) shows the rest. Wider, hidden.
const brief = m => html`<label class="brief"><input type="checkbox" class="expand" aria-label="${m.name}: show all">${m.state === 'offline' ? nothing : html`<span class="bits">${bar(m)}<span>CPU <b class=${m.cpuClass}>${m.cpuBrief}</b></span>${repeat(m.warns, x => x.text, x => html`<span class=${x.cls}>${x.text}</span>`)}</span>`}</label>`;

function tile(m) {
  const menu = 'actions-' + encodeURIComponent(m.name);
  const id = (what) => what + '-' + encodeURIComponent(m.name);
  return html`<section class="tile ${m.state}">
  <header><h3>${m.name}</h3><span class="state">${m.status}</span>${m.lastSeen ? html`<span class="seen">${m.lastSeen}</span>` : nothing}${m.hold ? explain(id('hold'), 'warn', m.hold.text, m.hold.about) : nothing}${m.throttled ? html`<span class="hot">throttling</span>` : nothing}${m.pushFailing ? explain(id('push'), 'warn', 'push failing', 'the server cannot push to it') : nothing}${m.memory ? explain(id('memory'), 'warn', m.memory, 'its own system says so, whoever filled it; what runs there goes on') : nothing}${m.cannot ? explain(id('cannot'), 'warn', `cannot run jobs: ${m.cannot}`, 'its worker runs no job until this is fixed') : nothing}${brief(m)}
    <button class="more" aria-label="Actions for ${m.name}" style=${anchorOf(menu)} popovertarget=${menu}>…</button>
    <div popover style=${anchoredTo(menu)} id=${menu}>${buttons(m.buttons)}</div>
  </header>
  ${bar(m)}
  ${explain(id('load'), 'load', html`<span class=${m.heldOver ? 'warn' : nothing}>${m.cores}</span> · <span class=${m.busyOver ? 'warn' : nothing}>${m.busy}</span>${m.setsOverlap ? html` · <span class="warn">CPU sets overlap</span>` : nothing}`, "the bar: cores held, its running jobs' cores of its budget; its tick: threads busy, its real load")}
  ${m.pace ? html`<div class="pace">${m.pace}</div>` : nothing}
  <div class="counts"><span><b>${m.running}</b> running · ${m.browsers}</span>${m.pinned ? html`<span>${m.pinned}</span>` : nothing}${m.likely ? html`<span class="est">${m.likely}</span>` : nothing}</div>
  <div class="vitals">
    <div><span>CPU <b class=${m.cpuClass}>${m.cpu}</b></span><span>GPU <b class=${m.gpuHot ? 'hot' : ''}>${m.gpu}</b>${m.gpuLoad ? html` <b>${m.gpuLoad}</b>` : nothing}</span></div>
    <div><span>RAM <b class=${m.ramWarn ? 'warn' : ''}>${m.ram}</b></span><span>Swap <b class=${m.swapWarn ? 'warn' : ''}>${m.swap}</b></span><span>Disk free <b class=${m.diskWarn ? 'warn' : ''}>${m.disk}</b></span>${m.browsersGB ? html`<span class="warn">${m.browsersGB}</span>` : nothing}</div>
  </div>
  ${m.lastSeen ? html`<p class="stale">Vitals and capabilities are from before it went silent.</p>` : caps(m)}
  ${github(m.github)}
</section>`;
}

// One grid for running and waiting rows (#175): what it is (its short title; the full command in its
// toggle), lane, where, its time; then its last line, or why it waits with every other machine's
// reasons a click away (lit binds no open: an open toggle stays open across polls).
const elsewhere = j => j.elsewhere.length ? html`<details class="elsewhere"><summary>${j.elsewhereLabel}</summary><table>${repeat(j.elsewhere, e => e.machine, e => html`<tr><th>${e.machine}</th><td>${e.cores}</td><td>${e.why}</td></tr>`)}</table></details>` : nothing;
// Its last line is text, to select and copy (#213); the whole line is a tap away, on the "…" beside it.
const lastLine = j => html`<div class="lastline"><span class="last">${j.line}</span>${explain('last-' + j.id, 'full', '…', j.line, `#${j.id}: its whole last line`)}</div>`;
const job = j => html`<div class="job">
  <div class="what">${link(j)}<span class="kind">${j.kind}</span><span class="title">${j.title}</span>${j.attempt ? html`<span>${j.attempt}</span>` : nothing}${j.labels.length ? html`<span class="labels">${repeat(j.labels, l => l.text, l => html`<span class=${l.warn ? 'warn' : nothing}>${l.text}</span>`)}</span>` : nothing}<details class="cmd"><summary>command</summary><code>${j.cmd}</code></details></div>
  <div class="meta"><span class="lane">${j.lane}</span><span class=${j.whereGuess ? 'where est' : 'where'}>${j.where}</span>
    <div class="time${j.over ? ' over' : ''}">${j.timeTitle ? explain('time-' + j.id, '', j.time, j.timeTitle) : html`<span>${j.time}</span>`}${j.progress != null ? html`<div class="bar${j.over ? ' over' : ''}"><i style="width:${j.progress}%"></i></div>` : nothing}${j.hung ? html`<span class="hot">${j.hung}</span>` : nothing}${j.waited ? html`<span>${j.waited}</span>` : nothing}${j.shares ? html`<span class="warn">${j.shares}</span>` : nothing}</div></div>
  <div class="actions">${buttons(j.buttons)}${j.noCancel ? html`<span class="nocancel">${j.noCancel}</span>` : nothing}</div>
  <div class="line">${j.line ? lastLine(j) : nothing}${j.fills ? html`<span class="waits">${j.fills}</span>` : nothing}${j.beat ? html`<span class="waits">${j.beat}</span>` : nothing}${j.waits ? html`<span class="waits">${j.waits}</span>` : nothing}${elsewhere(j)}</div>
</div>`;

const jobs = (list, empty) => list.length ? html`<div class="jobs">${repeat(list, byId, job)}</div>` : html`<p class="empty">${empty}</p>`;

const lane = l => html`<div class="lanechip${l.paused ? ' paused' : ''}"><b>${l.name}</b><span class="dim">${l.waiting} waiting</span>${l.paused ? html`<span class="pill">paused</span>` : nothing}${l.button ? button(l.button) : nothing}</div>`;

const filter = f => html`<label>${f.name} <select name=${f.name}><option value="">all</option>${repeat(f.options, x => x, x => html`<option ?selected=${x === f.value}>${x}</option>`)}</select></label>`;
// On a phone (#175 d) a row is a two-line card, its kind, tests, peak temp and links a tap away (the
// last cell's checkbox, hidden wider).
const historyRow = j => html`<tr><td class="id">${link(j)}</td><td class="lane">${j.lane}</td><td class="kind">${j.kind}</td><td class="machine">${j.machine}${j.slot ? html` <span class="slot">${j.slot}</span>` : nothing}</td><td class="exit ${j.resultClass}">${j.resultTitle ? explain('result-' + j.id, '', j.result, j.resultTitle) : j.result}</td><td class=${j.tookOver ? 'took over' : 'took'}>${j.tookTitle ? explain('took-' + j.id, '', j.took, j.tookTitle) : j.took}${j.waited ? html` <span>${j.waited}</span>` : nothing}</td><td class="tests">${j.counts.length ? repeat(j.counts, byName, c => html`<span class="n ${c.name}">${c.count} ${c.name}</span> `) : j.noTests}</td><td class="temps">${j.temps}${j.throttled ? html` <span class="exit bad">throttled</span>` : nothing}</td><td class="ended">${j.ended}</td><td class="links"><a href="/api/jobs/${j.id}/log">log</a>${j.files ? html` · <a href="/api/jobs/${j.id}/files">files</a>` : nothing}</td><td class="tog"><label><input type="checkbox" class="expand" aria-label="#${j.id}: show all"></label></td></tr>
`;

export function draw(main, v) {
  // An open popover whose row repeat moves (a job takes another place, #213) is closed by the browser:
  // the node leaves the document for a moment. Its own button opens it again, anchored as before.
  const open = [...main.querySelectorAll('[popover]')].find((p) => p.matches(':popover-open'));
  // #175: the summary, then machines, running, queued with its lanes as chips (a paused lane is often
  // why a job waits), history (ten rows, the rest behind "show 50", the page's own: no request). How
  // fresh the page is, "updated N s ago", is live.mjs's: lit never sets that text again.
  render(html`<div class="top"><h1>jobq</h1><span class="dim">${v.clock} · <span class="ago">updated 0 s ago</span></span></div>
    <nav class="summary" aria-label="Summary">${repeat(v.summary, x => x.key, x => html`<a href=${x.href} class=${x.cls}>${x.text}</a>`)}</nav>
    <h2 class="sr">Machines</h2>
    ${v.paceRef ? html`<p class="pace-ref">${v.paceRef}</p>` : nothing}
    <div class="tiles" id="machines">${repeat(v.machines, byName, tile)}</div>
    <h2 id="running">Running <span>${v.running.length}</span></h2>
    ${jobs(v.running, 'Nothing runs.')}
    <h2 id="queued">Queued <span>${v.queued.length} · planned order</span></h2>
    <div class="lanes" role="group" aria-label="Lanes">${repeat(v.lanes, byName, lane)}</div>
    ${jobs(v.queued, 'Nothing waits.')}
    <h2 id="history">History</h2>
    <form class="filters" method="get">${repeat(v.filters, byName, filter)}<button class="b">Show</button></form>
    ${v.recent.length > 10 ? html`<input type="checkbox" id="history-all"><label class="more-history" for="history-all">show ${v.recent.length}</label>` : nothing}
    ${v.recent.length ? html`<div class="scroll"><table><thead><tr><th>Job</th><th>Lane</th><th>Kind</th><th>Machine</th><th>Result</th><th>Took</th><th>Tests</th><th>Peak temp</th><th>Ended</th><th></th></tr></thead>
    <tbody>${repeat(v.recent, byId, historyRow)}</tbody></table></div>` : html`<p class="empty">No jobs match.</p>`}`, main);
  if (open && !open.matches(':popover-open')) main.querySelector(`[popovertarget="${open.id}"]`)?.click();
}
