// lit-html binds untrusted values as text or attributes. Controls accept JSON POSTs only.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { LOGIN_STATES } from './github.mjs';
import { titleOf } from './plan.mjs';
import { outcome, askedText, waitedText, slotText, gpuText, updatingText, browsersText, diskLow, memoryText, settingsText } from './outcome.mjs';

const mins = (ms) => (ms == null ? '' : ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} m` : `${(ms / 3_600_000).toFixed(1)} h`);
const clock = (t) => (t == null ? '' : new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }));
const deg = (c) => (c == null ? '–' : `${Math.round(c)}°`);
const button = (label, post, options) => ({ label, post, ...options });
const missing = '–';

// A machine's pace (#316 item 3): what a stated minute takes there, and where that came from.
// #324: one from its old setup says since when that changed (changed: ms ago, when known).
export function paceText(p, changed = null) {
  if (!p) return '';
  const old = () => `${changed != null ? `setup changed ${mins(changed)} ago, ` : ''}pace from the old setup until 3 keys (${p.now} now)`;
  const from = p.from === 'reference' ? 'the reference' : p.from === 'learned' ? `learned from ${p.keys} keys` : p.from === 'seed' ? `configured: ${p.keys} keys shared, too few` : p.from === 'old setup' ? old() : `${p.from}, from ${p.keys} keys`;
  const tools = Object.entries(p.tools ?? {}).map(([t, x]) => `${t} ${x.pace} from ${x.keys}`).join(', ');
  return `pace ${p.pace} (${from}${tools ? `; ${tools}` : ''})`;
}
// The pace reference (#316): a stated minute is its scale × that machine's time; when it last moved and why.
export function refText(r, now) {
  if (!r) return '';
  return `pace reference: ${r.machine}, a stated minute = ${r.scale} × its time${r.was ? `, since ${mins(now - r.since)} ago (was ${r.was}: ${r.why})` : ''}`;
}

function tile(m, s) {
  const v = m.vitals ?? {};
  const running = s.running.filter(j => j.machine === m.name);
  const planned = s.queued.filter(j => j.place?.machine === m.name);
  // One queue (#49): a pin or a chain binds a waiting job to it (the server's boundTo); the plan's
  // other placements there are its likely next, an estimate (#175).
  const bound = s.queued.filter(j => j.boundTo === m.name);
  const likely = planned.filter(j => j.boundTo !== m.name);
  const state = !m.online ? 'offline' : m.on ? 'on' : running.length ? 'draining' : 'off';
  const whole = running.find(j => j.exclusive);
  const drains = planned.find(j => j.exclusive);
  const url = '/api/machines/' + encodeURIComponent(m.name);
  const tile = {
    name: m.name, state, status: state,
    // Offline (#175): what it shows is from its last word, and says so.
    lastSeen: m.online ? null : m.lastBeat != null ? `last seen ${mins(s.now - m.lastBeat)} ago` : 'never seen',
    hold: whole ? { text: `held whole by #${whole.id}`, about: `it runs nothing else until #${whole.id} ends` }
      : drains ? { text: `held whole by #${drains.id} (draining)`, about: drains.place.drain?.until <= s.now ? `until #${drains.id} has run it starts no job behind it` : `until #${drains.id} has run it starts only jobs that end before it${drains.place.drain ? `, by ${at(drains.place.drain.until)}` : ''}` } : null,
    throttled: !!(m.online && v.throttled), pushFailing: !!m.pushFailing, cannot: m.cannot ?? null, memory: m.online && m.shortUntil ? memoryText(clock(m.shortUntil)) : '', // #446
    settings: settingsText(m, s.machines), // #449
    // Its runs' CPU sets share a core (#253): more was claimed than it has cores.
    setsOverlap: !!(m.online && m.setsOverlap),
    // Its worker runs another jobq than the server (#297): which, and for how long.
    jobqStale: m.jobqSince != null ? `jobq ${m.jobq === 'unknown' ? m.jobq : m.jobq.slice(0, 7)}, not the server's, for ${mins(s.now - m.jobqSince)}${m.updating ? `, ${updatingText(m.updating, s.now)}` : ''}` : '',
    buttons: [
      button('On', url + '/on', { current: m.on }),
      button('Off', url + '/off', { current: !m.on, ask: `Turn ${m.name} off? Its running job finishes.` }),
      button('Off now', url + '/off?now=1', { danger: true, ask: `Turn ${m.name} off now? Its running job stops and goes back to the front of the queue; ${s.offNowKeeps} finish.` }),
    ],
    ...load(m),
    pace: paceText(m.pace, m.setupAt != null ? s.now - m.setupAt : null),
    // Its browser jobs running of its browser places (#125); full, when the first frees (the plan's
    // reason on the waiting rows, said here once, #175).
    browsers: `browser ${m.browsers ?? missing} of ${m.browserMax ?? missing}${m.gateBrowsers != null ? `, ${m.gateBrowsers} beside a landing` : ''}${browserFree(m, s)}`,
    // #339: its GPU's pages taken of those it draws at once; a GPU with none set says so (it gets no job).
    gpuPages: m.gpuPages ? `GPU ${m.gpuTaken ?? 0} of ${m.gpuPages} pages` : (m.caps ?? []).some((c) => c.name === 'gpu' && c.ok) ? 'GPU pages not set' : '',
    running: running.length,
    likely: likely.length ? `≈${likely.length} likely next` : '', pinned: bound.length ? `${bound.length} pinned or chained here` : '',
    gpu: deg(v.gpuTemp), gpuHot: v.gpuTemp >= 85,
    gpuLoad: v.gpuLoad == null ? '' : v.gpuLoad + '%',
    cpu: v.cpuTemp == null ? `no reading (${v.cpuTempWhy || 'no sample'})` : deg(v.cpuTemp),
    cpuClass: v.cpuTemp == null ? 'warn' : v.cpuTemp >= 90 ? 'hot' : '',
    // A phone's one row (#175 d): its CPU, and its warnings in words (warnsOf; its header has the rest).
    cpuBrief: deg(v.cpuTemp),
    ram: v.memUsedPct == null ? missing : v.memUsedPct + '%' + (v.memUsedPct >= 90 ? ' high' : ''), ramWarn: v.memUsedPct >= 90,
    swap: v.swapMB == null ? missing : `${v.swapMB} MB${v.swapGrowing ? ' growing' : ''}`, swapWarn: !!v.swapGrowing,
    disk: v.diskFreeGB == null ? missing : v.diskFreeGB + ' GB' + (diskLow(v) ? ' low' : ''), diskWarn: diskLow(v), browsersGB: browsersText(v),
    github: github(m.github, url),
    caps: capsOf(m, s.machines),
  };
  return { ...tile, warns: warnsOf(tile) };
}

// A tile's warnings in words, one list from its own flags, each with its class (#175 d review): the
// summary says them and a folded phone tile shows them. An offline machine's vitals are from before it
// went silent: they warn of nothing now (it says offline).
function warnsOf(m) {
  if (m.state === 'offline') return [];
  const w = (on, text, cls = 'warn') => on && { text, cls };
  return [
    w(m.cpuClass === 'hot', 'CPU hot', 'hot'), w(m.cpuClass === 'warn', 'no CPU reading'), w(m.gpuHot, 'GPU hot', 'hot'),
    w(m.memory, m.memory), w(m.settings, m.settings), w(m.ramWarn, 'RAM high'), w(m.swapWarn, 'swap growing'), w(m.diskWarn, 'disk low'), w(m.browsersGB, m.browsersGB),
    w(m.heldOver, `cores over by ${m.heldBy}`), w(m.busyOver, `threads over by ${m.busyBy}`), w(m.setsOverlap, 'CPU sets overlap'), w(m.jobqStale, m.jobqStale),
    ...m.caps.lost.map((x) => w(true, `${x.name} lost`)),
  ].filter(Boolean);
}

function browserFree(m, s) {
  const until = s.queued.flatMap((j) => j.place?.why ?? []).filter((w) => w.machine === m.name && w.kind === 'browser').map((w) => w.until);
  return until.length ? `, free ${at(Math.min(...until))}` : '';
}

// Two measures of load, by name, everywhere (#175): cores held, the plan's budget (its running jobs'
// reserved cores, #125), and threads busy, the real load. The bar is cores held, its tick threads
// busy (none unread). Each is amber past its own limit and says by how much: cores past the budget,
// threads past the load rule's loadMax; a machine with no loadMax has no threads limit.
const one = (x) => String(Math.round(x * 10) / 10);
function load(m) {
  const pct = (x) => (m.budget ? Math.round(100 * Math.min(x, m.budget) / m.budget) : 0);
  const by = (x, max) => (max != null && x > max ? one(x - max) : null);
  const heldBy = by(m.cores, m.budget);
  const busyBy = by(m.busy, m.loadMax);
  const over = (n) => (n != null ? ` (over by ${n})` : '');
  const busy = m.busy == null ? missing : m.loadMax != null ? `${one(m.busy)} of ${m.loadMax}` : one(m.busy);
  return {
    held: pct(m.cores ?? 0), tick: m.busy == null ? null : pct(m.busy),
    heldOver: heldBy != null, busyOver: busyBy != null, heldBy, busyBy,
    cores: `${m.cores ?? missing} of ${m.budget ?? missing} cores held${over(heldBy)}`,
    busy: `${busy} threads busy${over(busyBy)}`,
  };
}

// A machine's GitHub login (#70), as its worker reports it; nothing while its login is ok. Only the
// state, a pending login's device code and the request reach the page.
const githubSays = {
  login: 'not logged in to GitHub: it cannot run gh-push jobs',
  repo: 'its GitHub login is missing repo scope: it cannot run gh-push jobs',
  workflow: 'its GitHub login is missing workflow scope: pushes changing .github/workflows will fail',
  missing: 'gh missing or broken: run the jobq install on it',
  checking: 'checking GitHub login…',
};
// The same, in the summary's few words (#175 c review); a check under way is no warning.
const githubWord = { login: 'not logged in to GitHub', repo: 'GitHub login lacks repo scope', workflow: 'GitHub login lacks workflow scope', missing: 'gh missing' };
// Its jobs' gh finds a login in the OS keyring (#100 item 4): what to do, whatever its own state.
const keyringSays = 'a job\'s gh finds a GitHub login in the OS keyring: run gh auth logout on this machine, then log in again here';
function github(g, url) {
  if (g?.keyring) return { text: keyringSays, warn: true, word: 'GitHub login in the OS keyring', login: null };
  if (!g || g.state === 'ok') return null;
  if (g.state === 'pending') return g.code ? { code: g.code } : { text: 'waiting for GitHub device code…' };
  // g is the worker's report, plus the server's own requested: a login asked for and not yet started.
  const login = LOGIN_STATES.includes(g.state)
    && button('Log in to GitHub', url + '/github', g.requested ? { waiting: 'login requested: its worker starts it at its next beat' } : {});
  return { text: githubSays[g.state], warn: g.state !== 'checking', word: githubWord[g.state] ?? null, login: login || null };
}

// What a machine offers, and why it lacks each other capability any machine has (#114): the same
// names on every tile, none silently ("–" when its check gave no reason). The server gives every
// machine every name; one it did not is "not reported".
function capsOf(m, machines) {
  const names = orderedNeeds([...new Set(machines.flatMap((x) => (x.caps ?? []).map((c) => c.name)))]);
  const by = new Map((m.caps ?? []).map((c) => [c.name, c]));
  const why = (c) => (!c ? 'not reported' : c.why || missing); // the server's reason, the waiting row's too
  return {
    offers: names.filter((n) => by.get(n)?.ok),
    // Kept from before the server's start, until the machine's first beat (#155): not a fresh claim.
    asOf: m.capsAsOf ? `last reported ${clock(m.capsAsOf)}` : '',
    lacks: names.filter((n) => !by.get(n)?.ok).map((n) => ({ name: n, why: why(by.get(n)) })),
    // One it had at the last check and lost since: news, on the tile in amber until it is back (#175).
    lost: names.filter((n) => by.get(n)?.lostAt).map((n) => ({ name: n, text: `${n} lost at ${clock(by.get(n).lostAt)}` })),
  };
}

const needOrder = ['browser', 'webkit', 'dotnet', 'xcode', 'android-sdk', 'gpu', 'gh-push'];
function orderedNeeds(needs = []) {
  return [...needOrder.filter(n => needs.includes(n)), ...needs.filter(n => !needOrder.includes(n)).sort()];
}

// Chips only for what sets a job apart (#175): not a need every machine that is on offers (common), not
// a normal priority, and on a running row not the submitter's estimate (its time says the one time).
function labels(j, needs, waiting, common) {
  const tag = (text, warn = false) => text && { text, warn };
  return [
    j.priority && j.priority !== 'normal' && tag(j.priority),
    ...needs.filter((n) => !common.has(n)).map((n) => tag(n)),
    j.exclusive && tag(j.max ? `exclusive (max ${j.max} m)` : 'exclusive', true),
    j.pin && tag(`pinned to the ${j.pin}`),
    // A run that needs the GPU has it (its need chip says so); one that prefers it may not.
    !waiting && tag(gpuText({ gpu: j.gpu, wanted: j.prefers?.includes('gpu') })),
    j.os && j.os !== 'any' && tag(`os: ${j.os}`),
    j.same != null && tag(`same machine as #${j.same}`),
    j.after != null && tag(`after #${j.after}${j.after_end ? ' ends, whatever its result' : ''}`),
    !waiting && tag(askedText(j)),
    waiting && j.minutes && tag(`est ${j.minutes} m`),
  ].filter(Boolean);
}

// Why a waiting job does not start now (#123), one reason in plain words; the planner's blockers().
const the = (m) => `the ${m}`;
// Every time here is the plan's estimate (a p90 end, a planned start): "~".
const at = (t) => `~${clock(t)}`;
const machineState = (w) => the(w.machine) + (w.state ? ` (${w.state})` : '');
const why = (w) => ({
  // #446: with `every`, no machine that fits the job has memory: each and when it may take jobs again.
  memory: () => w.every ? `every machine that fits it is short of memory and takes no new job: ${w.every.map((x) => `${the(x.machine)} until ${at(x.until)}`).join(', ')}, at the earliest`
    : `${the(w.machine)} is short of memory: it takes no new job until ${at(w.until)} at the earliest`,
  whole: () => w.placed ? `${the(w.machine)} is held for #${w.id} until ${at(w.until)}${w.past ? ': no job behind it starts there' : w.by != null ? `, and this would not end by ${at(w.by)}, before it` : ''}` : `${the(w.machine)} is held whole by #${w.id} until ${at(w.until)}`,
  browser: () => `${the(w.machine)}'s browser limit (${w.running} of ${w.max} running) until ${at(w.until)}`,
  // #401: until the graphics chip's slow way is solved.
  beside: () => `a landing (#${w.id}) ${w.at ? `starts on ${the(w.machine)} ${at(w.at)}` : `runs on ${the(w.machine)}`}: at most ${w.max} browser ${w.max === 1 ? 'job' : 'jobs'} beside it${w.at ? '' : `, ${w.running} now, until ${at(w.until)}`} (jobq #401)`,
  gpu: () => `${the(w.machine)}'s GPU (${w.taken} of ${w.max} pages taken, it needs ${w.needs}) until ${at(w.until)}`,
  cores: () => `needs ${w.needs} ${w.needs === 1 ? 'core' : 'cores'}, ${the(w.machine)} has ${w.free} free until ${at(w.until)}`,
  // #268: a CPU set takes whole cores, and never a CPU another run's set holds.
  cpus: () => `waits for ${w.needs} free CPUs for its set: ${w.free} free now, likely ${at(w.until)}`,
  planned: () => `${the(w.machine)}'s ${w.what.map((x) => ({ cores: 'cores', cpus: 'CPUs', gpu: 'GPU pages' })[x] ?? 'browser place').join(' and ')} ${w.what.length > 1 || w.what[0] !== 'browser' ? 'are' : 'is'} planned for ${w.ids.map((id) => '#' + id).join(', ')} at ${at(w.at)}`,
  // The plan's figure: the last reading, what was claimed since and what this plan starts now.
  load: () => `${the(w.machine)}: ${Math.round(w.busy)} of ${w.max} threads busy or starting; this job adds ${w.adds}`,
  idle: () => `needs ${the(w.machine)} nearly idle: ${Math.round(w.busy)} threads busy or starting, at most ${w.max}`,
  // #331: the ends the plan compared; one that would end sooner was kept for jobs only it can run (#72).
  // Always with its ends: the plan names a machine so only when it has an option there (blockers() at
  // now is empty, so earliest() starts it now: one test of a start).
  prefers: () => w.holdsBack ? `${the(w.machine)} could start it now and end ${at(w.ends)}, before ${the(w.on)}'s ${at(w.onEnds)}, but that would hold back later jobs only ${the(w.machine)} can run`
    : `${the(w.machine)} could start it now, but would end ${at(w.ends)}, after ${the(w.on)}'s ${at(w.onEnds)}`,
  // #366: a machine that waits too: the start and end the plan compared with the one it chose.
  later: () => w.holdsBack ? `${the(w.machine)} would start ${at(w.starts)} and end ${at(w.ends)}, before ${the(w.on)}'s ${at(w.onEnds)}, but that would hold back later jobs only ${the(w.machine)} can run`
    : `${the(w.machine)} would start ${at(w.starts)} and end ${at(w.ends)}, after ${the(w.on)}'s ${at(w.onEnds)}`,
  // #370: a running job's machine it beat (the plan's best other option when it started).
  beat: () => {
    const there = `would start ${at(w.start)} and end ${at(w.end)}`;
    return !w.sooner ? `beat ${the(w.machine)}: there it ${there}, after this one's ${at(w.onEnds)}`
      : `${the(w.machine)} ${there}, before this one's ${at(w.onEnds)}, but ${({ gpu: `this one has a free GPU here${w.slack ? ` and its time is within ${w.slack}× of that one's` : ''}`, overbook: `this one started on the cores free here (overbook)`, holdsBack: `that would hold back later jobs only ${the(w.machine)} can run` })[w.sooner]}`;
  },
  // #385: a drain: which jobs may start in it, and until when; a running one that did.
  // Once that time is past, no job behind it starts there: "ends by" a time gone by told nobody that.
  drain: () => `${the(w.machine)} drains for it: ${w.past ? 'no job behind it starts there' : `only a job that ends by ${at(w.by)} may start there`}${w.ids.length ? ` (${w.ids.map((id) => '#' + id).join(', ')} did)` : ''}`,
  fills: () => `fits before #${w.id}, which ${the(w.machine)} is held for: planned to end ${at(w.end)}, by ${at(w.by)}`,
  // #379: the jobs planned first on its machine, and the order's reason for the first of them.
  ahead: () => `${the(w.machine)} is planned first for ${w.ids.map((id) => '#' + id).join(', ')} (${at(w.from)}–${at(w.to)})${w.by ? `: ${({ priority: `a ${w.priority} priority job`, front: 'moved to the front', turn: `lanes take turns (${w.lane} has ${w.n} running or ahead, ${w.other} ${w.otherN})`, lastStart: `lanes take turns (${w.other} started a job longest ago)`, submitted: 'submitted earlier' })[w.by]}` : ''}`,
  first: () => w.after ? `runs after #${w.id}${w.ends != null ? ` (ends ${at(w.ends)})` : ''}` : `waits for its first #${w.id}${w.starts != null ? ` (starts ${at(w.starts)})` : ''}`,
  lacks: () => `${machineState(w)} ${w.what}`,
  away: () => `waits for ${machineState(w)}`,
  out: () => machineState(w),
  behind: () => `waiting behind the first ${w.n}`,
  follower: () => `no machine that is on can run it with its follower #${w.id}`,
})[w.kind]();

// A waiting row's one "waits" line (#123): where it will likely run and when (the planner's estimate,
// not an assignment: a pin or a same-machine chain is a real binding, said plainly), then why it is not
// running yet, in one reason (#175): the likely machine's, or one no machine owns (its first, the
// queue's front), else the first. Every other machine's reasons are a click away ("why not
// elsewhere"), with the cores it would take there: no reason is hidden.
// Of a placed (or unplaced) job's reasons, the ones its line says; jobq status says the same.
function lineWhy(p) {
  const all = p?.why ?? [];
  let mine = all.filter((w) => w.machine == null || w.machine === p?.machine);
  // #446: every machine that is on and fits it is short of memory: said, so nobody looks for a fault.
  const memory = all.filter((w) => w.kind === 'memory');
  const fits = new Set(all.filter((w) => w.machine != null && !['lacks', 'out'].includes(w.kind)).map((w) => w.machine));
  if (memory.length > 1 && memory.length === fits.size) mine = [{ ...memory[0], every: memory }, ...mine.filter((w) => w.kind !== 'memory')];
  // #355: a machine that could start it now, or would end it sooner (#401's 4741), turned down, is on the
  // line too: the one that would end soonest (the plan's best other choice); the rest stay a click away.
  const could = all.filter((w) => w.kind === 'prefers' || w.holdsBack).reduce((a, w) => (!a || w.ends < a.ends ? w : a), null);
  return mine.length ? [...mine, ...(could ? [could] : [])] : all.filter((w) => w.machine === all[0].machine); // placed nowhere: its first machine's
}
// jobq status' row, which says its first and the jobs ahead of it in short already.
export const notNow = (p) => (p?.machine ? lineWhy(p).filter((w) => !['ahead', 'first'].includes(w.kind)).map(why).join('; ') : '');
function waits(j, now, held) {
  const p = j.place;
  const bound = j.boundTo; // a pin, or a same-machine chain (the server's)
  const where = p?.machine && p.start != null
    ? [`${bound ? 'on' : 'likely'} ${the(p.machine)}`, p.start <= now ? 'now' : `~in ${mins(p.start - now)}`, p.shownEnd != null && `until ~${clock(p.shownEnd)}`].filter(Boolean).join(', ')
    : '';
  const all = held ? [] : p?.why ?? [];
  const main = held ? [] : lineWhy(p);
  const reasons = held ? [held] : main.map(why);
  const others = new Map();
  for (const w of all.filter((x) => !main.includes(x))) (others.get(w.machine) ?? others.set(w.machine, []).get(w.machine)).push(w);
  const n = others.size;
  return {
    // Placed nowhere: how many other machines the toggle holds, one row each (#175 review).
    waits: [where, p && gpuText(p), reasons.length && `not now: ${reasons.join('; ')}${!where && n ? ` (+${n} ${n === 1 ? 'machine' : 'machines'})` : ''}`].filter(Boolean).join(' · '),
    elsewhereLabel: where ? 'why not elsewhere' : 'other machines',
    elsewhere: [...others].map(([machine, ws]) => ({ machine, cores: ws[0].cores != null ? `${ws[0].cores} ${ws[0].cores === 1 ? 'core' : 'cores'}` : missing, why: ws.map(why).join('; ') })),
  };
}

// One over-time rule (#175 c review), for a running row and an ended one alike: past its estimate and
// within its p90 (the plan's own end) is not over yet; past the p90, or the estimate where it has none,
// is "over by", amber. No estimate: neither, and no words.
function overTime(took, expected, p90) {
  const over = expected != null && took > (p90 ?? expected);
  const past = !over && expected != null && took > expected;
  return {
    over,
    text: over ? `${mins(took)} · over by ${mins(took - expected)} (expected ~${mins(expected)})`
      : past ? `${mins(took)} · past ~${mins(expected)}, usually done by ~${mins(p90)}` : null,
  };
}

function jobRow(j, now, waiting, common) {
  const p = j.place;
  const held = waiting && j.held; // the server's reason, in its words (#240, #255): a paused lane, a commit fetched
  // A waiting row names a machine only when it is bound to one (#123); the plan's guess is "≈" (#175).
  const machine = waiting ? j.boundTo ?? missing : j.machine;
  const guess = waiting && !j.boundTo && p?.machine && p.start != null ? p.machine : null;
  // "N cores" is one measure (#215): what a running job holds, what the plan gives a waiting one; a
  // waiting job the plan gives none says what it asks ("asks 4 cores"); else "–", never "auto".
  const cores = waiting ? p?.cores : j.reserved;
  const coreWord = (n) => `${n} ${n === 1 ? 'core' : 'cores'}`;
  // A lost job's clock stops when its machine went silent (#65).
  const took = (j.silentSince ?? now) - (j.started ?? now);
  // One expected time, the planner's (#175): over it is "over by" in amber once past its p90 (the
  // plan's own end); no CPU past its window (#156) is red, likely hung, and its lane decides.
  const expected = j.est_ms;
  // Past its estimate, within its p90: a full bar, and words that say it is not over yet.
  const late = !waiting && j.silentSince == null ? overTime(took, expected, j.est_p90) : { over: false, text: null };
  const over = late.over && !j.over;
  const ran = late.text ?? `${mins(took)}${expected ? ` of ~${mins(expected)}` : ''}`;
  // #341: what the job says is left ("gating one by one, 3 left").
  const left = !waiting && j.left?.n != null ? ` · ${j.left.text ? `${j.left.text}, ` : ''}${j.left.n} left` : '';
  // Its command has ended: nothing of it runs, whatever its time says.
  const time = waiting ? `${mins(now - j.submitted)} waiting` : j.over ? `ran ${mins(j.over - j.started)}, sending its files` : j.silentSince != null ? `silent since ${clock(j.silentSince)} (ran ${ran})` : `${ran}${left}`;
  const source = waiting ? p?.source : j.time_source;
  const what = `#${j.id} (${j.kind}, ${j.lane})`;
  const buttons = [];
  if (waiting && !held) buttons.push(button('To front', `/api/jobs/${j.id}/front`, { ask: `Move ${what} to the front? It goes before every other waiting ${j.priority ?? 'normal'} job; the page cannot undo it.` }));
  if (j.canCancel) buttons.push(button('Cancel', `/api/jobs/${j.id}/cancel`, { cancel: true,
    ask: waiting ? `Cancel ${what}? It has waited ${mins(now - j.submitted)}.` : `Cancel ${what} on the ${j.machine}? It has run ${mins(took)}; that work is lost.` }));
  return {
    id: j.id, kind: j.kind, title: titleOf(j.cmd), lane: j.lane, machine: machine ?? 'unassigned',
    // One machine slot on every row (#175 review): where it runs or is bound, plainly; the plan's guess
    // as "≈" (italic); placed nowhere "–". Then its cores: what a running job holds ("–" for none),
    // what the plan gives a waiting one (#215, above).
    // A running job's CPU set, where its machine gives one (#253); its slot (#48).
    where: `${guess ? `≈ ${guess}` : machine ?? 'unassigned'} · ${cores ? coreWord(cores) : waiting && p?.cores == null && j.cores ? `asks ${coreWord(j.cores)}` : missing}${!waiting && j.cpus ? ` · CPUs ${j.cpus}` : ''}${!waiting && slotText(j) ? ` · ${slotText(j)}` : ''}`,
    slot: waiting ? '' : slotText(j),
    whereGuess: !!guess,
    attempt: !waiting && j.attempt > 1 ? `try ${j.attempt}` : '',
    time, timeTitle: source ? `estimated time from ${source}` : '', over,
    progress: !waiting && j.silentSince == null && expected ? Math.min(100, Math.round(100 * took / expected)) : null,
    hung: !waiting && j.silentSince == null && j.noCpuSince != null ? `no CPU for ${mins(now - j.noCpuSince)} · likely hung` : '',
    waited: waiting ? '' : waitedText(j),
    fills: !waiting && j.fills ? why({ kind: 'fills', machine: j.machine, ...j.fills }) : '', // #385
    beat: !waiting && j.beat ? why({ kind: 'beat', ...j.beat }) : '', // #370: no hidden rule for a job that started at once
    // #268: a set that shares CPUs with another run's, and why the plan let it (it never starts one that would).
    shares: waiting || !j.sharesWith?.length ? '' : `shares CPUs ${j.sharesWith.map((x) => `${x.cpus} with #${x.id}`).join(', ')}: placed before its machine said how its sets are cut, or a run from before`,
    labels: labels(j, orderedNeeds(j.needs), waiting, common),
    cmd: j.cmd ?? '', line: waiting ? '' : j.lastLine ?? '', ...(waiting ? waits(j, now, held) : { waits: '', elsewhere: [] }), buttons,
    // Where the page may not cancel it, the button's place says why (the server's words).
    noCancel: j.canCancel ? '' : j.cancelWhy ?? '',
  };
}

// When it ended (#175): the time today, "yesterday" or the date before it, by the calendar (#202: a
// day the clocks change is 23 or 25 hours long).
function ended(t, now) {
  if (t == null) return missing;
  const day = (x) => new Date(x).toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return day(t) === day(now) ? clock(t) : day(t) === day(yesterday) ? `yesterday ${clock(t)}`
    : `${new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${clock(t)}`;
}

// A history row says what happened (#175): how it was stopped, else the worst of its exit and its tests
// (outcome.mjs, `jobq status`'s rule too; the exit a tap away), its time with what was expected only when it
// ran past its p90 (its estimate's source no longer matters), "–" for every blank.
// What a run's tests came to, in the page's words.
const TESTS = [['passed'], ['failed'], ['flaky'], ['skipped'], ['notRun', 'not run']];
function historyRow(j, now) {
  const v = j.vitals ?? {};
  const o = outcome(j);
  const took = j.started != null && j.ended != null ? j.ended - j.started : null;
  const late = took == null ? { over: false, text: null } : overTime(took, j.est_ms, j.est_p90);
  return {
    id: j.id, lane: j.lane, kind: j.kind, machine: j.machine ?? missing,
    result: o.text, resultTitle: o.why, resultClass: o.cls,
    // The Running row's words (#175 c review): over is amber, with when it is usually done a tap away.
    took: took == null ? missing : late.text ?? mins(took), tookOver: late.over,
    tookTitle: late.over && j.est_p90 != null ? `usually done by ~${mins(j.est_p90)}` : '',
    counts: TESTS.filter(([k]) => j.counts?.[k]).map(([k, name = k]) => ({ name, count: j.counts[k] })),
    noTests: TESTS.some(([k]) => j.counts?.[k]) ? '' : missing,
    temps: ['cpu', 'gpu'].filter(k => v[k + 'Temp'] != null).map(k => k.toUpperCase() + ' ' + deg(v[k + 'Temp'])).join(' ') || missing,
    throttled: !!v.throttled, waited: waitedText(j), slot: slotText(j), ended: ended(j.ended, now), files: !!j.files,
  };
}

// One line under the title (#175): how much runs and waits, what is over time or likely hung, each
// machine that is off, offline or warned (one item each; an offline one's old vitals say nothing), each
// paused lane. Every item links to its section.
function summary(v) {
  const n = (list, f) => list.filter(f).length;
  const over = n(v.running, (j) => j.over);
  const hung = n(v.running, (j) => j.hung);
  const machine = (m) => {
    if (m.state === 'offline') return { text: `${m.name} offline`, cls: 'hot' };
    const words = [m.state === 'off' && { text: 'off', cls: '' }, m.state === 'draining' && { text: 'draining', cls: 'warn' }, m.throttled && { text: 'throttling', cls: 'hot' },
      ...m.warns, m.pushFailing && { text: 'push failing', cls: 'warn' }, m.github?.word && { text: m.github.word, cls: 'warn' }].filter(Boolean);
    const cls = words.some((w) => w.cls === 'hot') ? 'hot' : words.some((w) => w.cls) ? 'warn' : '';
    return words.length && { key: 'm:' + m.name, text: `${m.name} ${words.map((w) => w.text).join(', ')}`, cls };
  };
  // Keyed by what each is (#175 c review): a count that changes keeps its link, and the keyboard's focus.
  return [
    { key: 'running', text: `${v.running.length} running`, href: '#running', cls: '' },
    { key: 'queued', text: `${v.queued.length} waiting`, href: '#queued', cls: '' },
    over && { key: 'over', text: `${over} over time`, href: '#running', cls: 'warn' },
    hung && { key: 'hung', text: `${hung} likely hung`, href: '#running', cls: 'hot' },
    ...v.machines.map(machine).filter(Boolean).map((x) => ({ ...x, href: '#machines' })),
    ...v.lanes.filter((l) => l.paused).map((l) => ({ key: 'lane:' + l.name, text: `${l.name} paused`, href: '#queued', cls: 'warn' })),
  ].filter(Boolean);
}

export function view(s, filters = {}) {
  // The needs every machine that is on offers: no chip on a row (#175 review). None on: every need is one.
  const on = s.machines.filter((m) => m.online && m.on);
  const offers = (m, n) => (m.caps ?? []).some((c) => c.name === n && c.ok);
  const common = new Set((on[0]?.caps ?? []).map((c) => c.name).filter((n) => on.every((m) => offers(m, n))));
  const shown = {
    client, clock: clock(s.now),
    machines: s.machines.map(m => tile(m, s)),
    paceRef: refText(s.paceRef, s.now),
    running: s.running.map(j => jobRow(j, s.now, false, common)),
    queued: s.queued.map(j => jobRow(j, s.now, true, common)),
    lanes: s.lanes.map(({ name, paused, waiting, pausable }) => {
      const url = '/api/lanes/' + encodeURIComponent(name);
      return { name, paused, waiting, button: paused ? button('Resume', url + '/resume')
        : pausable ? button('Pause', url + '/pause', { ask: `Pause ${name}? Its waiting jobs stay queued and none start.` }) : null };
    }),
    filters: ['lane', 'machine', 'kind'].map(name => ({
      name, value: filters[name] || '',
      options: [...new Set([...(s.filterValues?.[name] ?? []), filters[name]].filter(Boolean))].sort(),
    })),
    recent: s.recent.map(j => historyRow(j, s.now)),
  };
  shown.summary = summary(shown);
  // Hash only displayed values. Raw milliseconds would defeat every conditional request.
  const version = createHash('sha256').update(JSON.stringify(shown)).digest('base64url');
  return { now: s.now, version, ...shown };
}

export const shell = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>jobq</title>
<style>
/* #175 (d): borders darker; a bar's track (its outline) 3:1 against the card in both themes. */
:root { color-scheme: light dark; --bg: #f6f7f9; --card: #fff; --ink: #1b1f24; --dim: #66707c; --line: #c9ced6; --track: #868d97; --accent: #245fc2; --ok: #157641; --bad: #c8372d; --warn: #995500; --off: #66707c; }
@media (prefers-color-scheme: dark) { :root { --bg: #111418; --card: #1a1e24; --ink: #e6e8eb; --dim: #a6b0bf; --line: #3a424d; --track: #6b7480; --accent: #86b1ff; --ok: #4cc27e; --bad: #ff6b5e; --warn: #f0a830; --off: #9aa3ad; } }
* { box-sizing: border-box; }
/* Three type sizes (#175 d): 13 px, 12 px for what is secondary, 16-20 px headings. */
body { margin: 0; font: 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--ink); }
main { max-width: 1280px; margin: 0 auto; padding: 12px 14px 40px; font-variant-numeric: tabular-nums; }
h1, h3 { font-size: 16px; margin: 0; } h1 { font-size: 20px; }
h2 { font-size: 16px; margin: 18px 0 7px; } h2 span, .top .dim { color: var(--dim); font: 400 13px system-ui; margin-left: 5px; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.explain { font: inherit; color: inherit; background: none; border: 0; padding: 0; text-align: left; cursor: help; text-decoration: underline dotted; text-underline-offset: 3px; }
[popover].about { width: 280px; padding: 8px 10px; font-size: 12px; overflow-wrap: anywhere; white-space: normal; }
.brief, td.tog { display: none; }
.top, .load, .counts, .tile header, .meta, .actions { display: flex; align-items: center; gap: 8px; }
.top, .counts { justify-content: space-between; }
.tiles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 10px; }
@media (min-width: 900px) { .tiles { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
.tile, .jobs, [popover] { background: var(--card); border: 1px solid var(--line); border-radius: 10px; color: var(--ink); }
.tile { padding: 7px 12px 10px; font-size: 12px; color: var(--dim); }
.tile header { flex-wrap: wrap; gap: 3px 8px; }
h3, .tile b { color: var(--ink); font-weight: 600; }
.state { font-weight: 600; } .state::before { content: ''; display: inline-block; width: 6px; height: 6px; margin: 0 5px 2px 0; border-radius: 50%; background: currentColor; }
.on .state { color: var(--ok); } .off .state { color: var(--off); } .offline .state, .tile .hot { color: var(--bad); } .draining .state, .warn, .tile .warn { color: var(--warn); }
.more { margin: 0 -5px 0 auto; padding: 0 0 8px; width: 32px; font: bold 16px/20px system-ui; border: 0; border-radius: 6px; background: transparent; color: var(--dim); cursor: pointer; }
.more:hover, .more:focus-visible { color: var(--ink); background: var(--line); }
[popover] { padding: 4px; width: 130px; box-shadow: 0 6px 24px #0004; }
/* #325: a popover opens at its button at every width: under it (above when there is no room below),
   centred on it (span-all's default) and shifted to stay 8 px inside the window. */
@supports (position-area: bottom span-all) { [popover] { inset: auto; margin: 2px 8px; max-width: calc(100vw - 16px); position-area: bottom span-all; position-try-fallbacks: flip-block; } }
[popover] .b { width: 100%; text-align: left; padding: 6px 10px; border-color: transparent; }
.tile > .bar { margin: 9px 0 6px; } .load { color: var(--ink); gap: 0 5px; flex-wrap: wrap; }
.tile.offline { border-color: var(--bad); } .offline .bar { opacity: .55; }
.offline .load, .offline .counts, .offline .vitals, .offline .load *, .offline .counts *, .offline .vitals * { color: var(--dim); } .seen { color: var(--bad); } .stale { margin: 6px 0 0; }
.bar { flex: 1; height: 5px; background: var(--line); box-shadow: inset 0 0 0 1px var(--track); border-radius: 4px; position: relative; } .bar i { display: block; height: 100%; border-radius: 4px; background: var(--accent); } .bar.over i { background: var(--warn); }
.bar s { position: absolute; top: -3px; bottom: -3px; width: 2px; margin-left: -1px; background: var(--ink); }
.est { font-style: italic; }
.counts { flex-wrap: wrap; gap: 3px; } .vitals { display: grid; gap: 2px; border-top: 1px solid var(--line); padding-top: 6px; margin-top: 7px; }
/* One a line, label left and value right (#213): four tiles in a row left a third of a tile too narrow
   for "Disk free 212 GB". Each slot is fixed (#175 d): a word that comes ("growing") moves no other. */
.vitals > div { display: grid; gap: 2px; } .vitals span { display: flex; gap: 4px; } .vitals b:first-of-type { margin-left: auto; text-align: right; }
/* One grid for running and waiting rows (#175): what, lane, where, time, actions; then its line. */
/* Under 1050 px the title has its own line and lane, where and time keep fixed columns: the time
   starts at one x on every row (#175 review). The buttons stay on the first line. */
.job { display: grid; grid-template-columns: 80px 150px minmax(0, 1fr) auto; grid-template-areas: "what what what actions" "lane where time time" "line line line line"; align-items: start; gap: 3px 12px; padding: 8px 11px; font-size: 13px; }
.what { grid-area: what; display: flex; flex-wrap: wrap; align-items: baseline; gap: 3px 8px; overflow-wrap: anywhere; } .job .meta { grid-area: meta; display: contents; }
.job .lane { grid-area: lane; } .where { grid-area: where; min-width: 0; overflow-wrap: anywhere; } .job .time { grid-area: time; } .job .actions { grid-area: actions; } .line { grid-area: line; }
.title { font-weight: 600; } .kind { color: var(--dim); font-weight: 400; }
.time { display: grid; gap: 3px; } .time .bar { flex: none; height: 4px; } .time.over { color: var(--warn); } .time .hot { color: var(--bad); }
.line { display: grid; gap: 2px; color: var(--dim); font-size: 12px; min-width: 0; } .last { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lastline { display: flex; align-items: center; gap: 6px; min-width: 0; } .explain.full { flex: none; min-height: 24px; padding: 0 6px; text-decoration: none; border-radius: 5px; } .explain.full:hover, .explain.full:focus-visible { color: var(--ink); background: var(--line); }
.job summary { cursor: pointer; width: max-content; min-height: 24px; line-height: 24px; } .cmd summary { color: var(--dim); font-size: 12px; } .cmd[open] { flex-basis: 100%; }
.cmd code { display: block; max-height: 40vh; overflow: auto; padding: 4px 6px; border: 1px solid var(--line); border-radius: 5px; font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; } .elsewhere table { width: auto; margin: 3px 0 0; } .elsewhere td, .elsewhere th { padding: 1px 12px 1px 0; border: 0; font-size: 12px; } .elsewhere th { color: var(--ink); text-align: left; }
.nocancel { color: var(--dim); font-size: 12px; max-width: 150px; }
.job + .job { border-top: 1px solid var(--line); }
.caps { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; margin-top: 7px; }
.chip { font: inherit; font-size: 12px; background: var(--bg); border: 1px solid var(--line); border-radius: 5px; padding: 0 5px; color: var(--ink); }
.chip.warn { border-color: var(--warn); } .chip.not { border-style: dashed; color: var(--dim); cursor: pointer; font-size: 12px; min-height: 24px; } .chip.not:hover, .chip.not:focus-visible { color: var(--ink); border-color: var(--accent); }
[popover].lacks { width: 300px; padding: 8px 10px; font-size: 12px; } .lacks div { padding: 2px 0; overflow-wrap: anywhere; } .lacks b { margin-right: 6px; } .lacks span { color: var(--dim); }
@media (max-width: 600px) {
  .chip.not { min-height: 32px; } .job summary { min-height: 32px; line-height: 32px; }
  .b, .more, .explain.full { min-height: 32px; }
  /* #175 (d): a tile is one row, its header and brief; a tap shows the rest. */
  .tiles { grid-template-columns: 1fr; }
  .brief { display: flex; flex: 1 1 140px; align-items: center; gap: 8px; min-height: 32px; cursor: pointer; } .offline .brief { flex-basis: 16px; }
  .brief::after { content: '▸'; margin-left: auto; color: var(--dim); font-size: 16px; } .tile:has(.expand:checked) .brief::after { content: '▾'; }
  .brief .bits { display: flex; flex: 1; align-items: center; gap: 4px 8px; flex-wrap: wrap; } .brief .bar { flex: 0 0 48px; }
  .tile:has(.expand:checked) .brief .bits { visibility: hidden; }
  .brief:has(.expand:focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
  .tile:not(:has(.expand:checked)) > :not(header, .github, .stale) { display: none; }
  /* History: a two-line card a row, the rest a tap away. */
  .scroll thead { display: none; }
  .scroll tr { display: grid; grid-template-columns: auto auto minmax(0, 1fr) 32px; grid-template-areas: "id exit took tog" "lane machine ended tog" "kind tests tests tog" "temps temps links tog"; border-bottom: 1px solid var(--line); padding: 4px 0; }
  .scroll tr:last-child { border-bottom: 0; } .scroll td { border: 0; padding: 2px 8px; }
  .scroll tr:not(:has(.expand:checked)) :is(.kind, .tests, .temps, .links) { display: none; }
  /* An opened card names its cells, in their column headings (#213); the links say log and files. */
  .scroll td.kind::before { content: "Kind"; } .scroll td.tests::before { content: "Tests"; } .scroll td.temps::before { content: "Peak temp"; }
  .scroll :is(td.kind, td.tests, td.temps)::before { color: var(--dim); margin-right: 5px; }
  .scroll td.id { grid-area: id; } .scroll td.exit { grid-area: exit; } .scroll td.took { grid-area: took; } .scroll td.lane { grid-area: lane; } .scroll td.machine { grid-area: machine; }
  .scroll td.ended { grid-area: ended; } .scroll td.kind { grid-area: kind; } .scroll td.tests { grid-area: tests; } .scroll td.temps { grid-area: temps; } .scroll td.links { grid-area: links; }
  .scroll td.tog { grid-area: tog; display: block; padding: 0; }
  .tog label { display: flex; align-items: center; justify-content: center; height: 32px; cursor: pointer; color: var(--dim); font-size: 16px; } .tog label::after { content: '▸'; } .scroll tr:has(.expand:checked) .tog label::after { content: '▾'; }
  .tog label:has(.expand:focus-visible) { outline: 2px solid var(--accent); border-radius: 4px; }
}
.expand { position: absolute; opacity: 0; width: 1px; height: 1px; margin: 0; }
.labels { display: flex; flex-wrap: wrap; gap: 3px; font-size: 12px; }
.labels span { background: var(--bg); border: 1px solid var(--line); border-radius: 5px; padding: 0 4px; }
.meta { flex-wrap: wrap; gap: 3px 10px; }
a { color: var(--accent); text-underline-offset: 2px; }
.actions { gap: 5px; justify-content: end; }
@media (min-width: 1050px) {
  .job { grid-template-columns: minmax(0, 1fr) 80px 150px 230px 160px; grid-template-areas: "what lane where time actions" "line line line line actions"; gap: 4px 16px; }
}
@media (max-width: 465px) {
  .job { grid-template-columns: minmax(0, 1fr); grid-template-areas: "what" "meta" "line" "actions"; }
  .job .meta { display: flex; }
}
.lane { color: var(--accent); }
.b { font: inherit; font-size: 13px; padding: 3px 10px; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: var(--ink); cursor: pointer; }
.b:hover { border-color: var(--accent); } .b.danger { color: var(--bad); } .b.danger:hover { border-color: var(--bad); }
.b.cancel:hover, .b.cancel:focus-visible { color: var(--bad); border-color: var(--bad); } /* neutral until pointed at (#175) */ .b[disabled] { opacity: .5; cursor: wait; } .b.current { opacity: 1; cursor: default; background: var(--line); font-weight: 600; }
.github { margin-top: 6px; font-size: 13px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; } .github code { font-size: 16px; font-weight: 600; letter-spacing: 1px; } .github .dim { color: var(--dim); }
.lanes { display: flex; gap: 8px; flex-wrap: wrap; margin: 0 0 8px; }
.summary { display: flex; flex-wrap: wrap; margin: 4px 0 0; font-size: 13px; } .summary a { color: var(--ink); text-decoration: none; } .summary a:hover, .summary a:focus-visible { text-decoration: underline; }
.summary a:not(:last-child)::after { content: '·'; display: inline-block; color: var(--dim); margin: 0 7px; } .summary a.warn { color: var(--warn); } .summary a.hot { color: var(--bad); }
#history-all:not(:checked) ~ .scroll tbody tr:nth-child(n+11) { display: none; } #history-all { margin-right: 6px; vertical-align: middle; } .more-history { display: inline-flex; align-items: center; margin: 0 0 7px; color: var(--dim); font-size: 13px; min-height: 24px; cursor: pointer; user-select: none; -webkit-user-select: none; }
.lanechip { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 6px 10px; display: flex; align-items: center; gap: 8px; }
.lanechip.paused { border-color: var(--warn); } .lanechip .dim { color: var(--dim); font-size: 12px; } .lanechip .pill { color: var(--warn); }
.scroll { overflow-x: auto; background: var(--card); border: 1px solid var(--line); border-radius: 10px; }
table { width: 100%; border-collapse: collapse; }
td:first-child { white-space: nowrap; }
th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--line); vertical-align: top; font-variant-numeric: tabular-nums; }
th { font-size: 12px; color: var(--dim); font-weight: 600; } tr:last-child td { border-bottom: 0; }
td.over { color: var(--warn); } .exit.ok { color: var(--ok); } .exit.bad { color: var(--bad); font-weight: 600; } .exit.cancelled { color: var(--off); }
.n.failed { color: var(--bad); } .n.passed { color: var(--ok); } .n.flaky { color: var(--warn); } .n.skipped { color: var(--dim); }
.empty { color: var(--dim); padding: 10px 0; }
.filters { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 8px; font-size: 13px; } .filters select { font: inherit; }
[role=status]:not(:empty) { position: sticky; top: 0; background: var(--card); color: var(--bad); padding: 8px; }
</style></head><body><div role="status"></div><main></main><script type="module">import { start } from '/live.mjs'; start(window);</script></body></html>`;

// Include the deployed client in the conditional version, even when no job changed.
const client = createHash('sha256').update(shell)
  .update(readFileSync(new URL('./live.mjs', import.meta.url)))
  .update(readFileSync(new URL('./template.mjs', import.meta.url)))
  .update(readFileSync(new URL('./lit-html.js', import.meta.url))).digest('hex');
