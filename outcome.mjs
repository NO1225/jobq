// What a run came to (#202): one rule for the page's history and `jobq status`. How it was stopped
// comes first (cancelled, past its max, ended with no exit of its own), then its exit, with its failed
// tests when that exit says it failed (#83: a run that exits 0 has passed). `why` is what the text
// leaves out: the exit behind a test count, and the server's reason.
// A run's PSI "some" share (#260), plain information, never a warning: no measure of its wait tells a
// squeezed run from a healthy one (#299: 173 landings). None under 1 %. With what its CPUs
// met (#317): another run's set (1), or a run with no set beside it (2: a CI hold's CPUs are anyone's).
// #299 (18 Dec): those runs by name and for how long, the longest first ("CI hold #2299, 2 min").
const MET = { 1: ' (shared cores)', 2: ' (beside a run with no CPU set)' };
const overlap = (ms) => (ms < 60_000 ? 'under 1 min' : `${Math.round(ms / 60_000)} min`);
const neighbour = (x) => `${x.kind === 'ci' ? 'CI hold' : x.kind ?? 'job'} #${x.id}, ${overlap(x.ms)}`;
const metText = (j) => (j.shared === 2 && j.shared_by?.length ? ` (beside a run with no CPU set: ${j.shared_by.map(neighbour).join('; ')})` : MET[j.shared] ?? '');
export const waitedText = (j) => (Math.round((j.stall ?? 0) * 100) > 0 ? `waited ${Math.round(j.stall * 100)} %${metText(j)}` : '');

// A job held to its ask while most of its command's runs used that much or more (#396), so a lane that
// asks too little can see it: the estimator's words, kept in cores_source. On its row and in jobq status.
export const askedText = (j) => j.cores_source?.match(/asked \d+, used all .*$/)?.[0] ?? '';

// A run's slot (#48), the same words on every row that has one: the slot it reused and the commit that
// slot last ran, or a fresh slot. On its row, its history row and in jobq status.
export const slotText = (j) => (!j.slot ? '' : j.slot_last ? `slot ${j.slot} reused (last ran ${j.slot_last.slice(0, 9)})` : 'fresh slot');

// #339: the GPU in words, one rule for a waiting row (the plan's gpu and noGpu), a running one (its
// gpu pages; without, when it wanted one) and the submit's expected line.
const pages = (n) => `${n} ${n === 1 ? 'page' : 'pages'}`;
export function gpuText(p) {
  if (p.gpu > 0) return `with the GPU (${pages(p.gpu)})`;
  const w = p.noGpu;
  if (!w) return p.wanted ? 'without the GPU' : '';
  if (w.kind === 'big') return `without the GPU: it needs ${w.needs} pages, the most a machine has is ${w.most}`;
  if (w.kind === 'full') return `without the GPU: ${w.full.map((f) => `the ${f.machine}'s is full (${f.taken} of ${f.max} pages taken)`).join(', ')}; it needs ${w.needs}`;
  if (w.kind === 'slow' && w.priority) return `without the GPU: the ${w.machine}'s is free, but there it would end later, and a ${w.priority} priority job never does for one`;
  if (w.kind === 'slow') return `without the GPU: the ${w.machine}'s is free, but there it would take over ${w.slack}× as long`; // #377
  return 'without the GPU: no machine that could start it now has one';
}

export function outcome(j) {
  const why = j.reason ?? '';
  if (j.state === 'cancelled') return { text: 'cancelled', cls: 'cancelled', why };
  if (j.state === 'no-commit') return { text: 'its commit never came from GitHub', cls: 'bad', why }; // #240
  if (j.stop === 'max') return { text: 'past its max', cls: 'bad', why };
  if (j.state === 'failed' && !(Number.isInteger(j.exit) && j.exit >= 0)) return { text: 'stopped', cls: 'bad', why };
  const failed = j.counts?.failed ?? 0;
  // The exit decides, on every row (#83, 18 Dec): a job that exits 0 has passed, whatever its log's last
  // test summary counts (job 2420: its real runs green, then a mutant run it expected red). Its failed
  // count stays on hover and in the Tests cell; a run that failed by its exit says its failed tests.
  if (failed && j.exit !== 0) return { text: `${failed} failed`, cls: 'bad', why: [`exit ${j.exit ?? '–'}`, why].filter(Boolean).join(' · ') };
  if (failed) return { text: 'exit 0', cls: j.state === 'done' ? 'ok' : 'bad', why: [`its log's last test summary lists ${failed} failed; the exit decides`, why].filter(Boolean).join(' · ') };
  // No red test, and some never ran: Playwright's own time limit cut the run (four lists on 31 Dec read as plain failures).
  if (j.counts?.notRun && j.exit !== 0) return { text: `cut off, ${j.counts.notRun} not run`, cls: 'bad', why: [`exit ${j.exit}`, why].filter(Boolean).join(' · ') };
  return { text: `exit ${j.exit ?? '–'}`, cls: j.state === 'done' ? 'ok' : 'bad', why };
}

// #444: nothing clears a machine's Playwright browsers by itself, so the page and `jobq status` say when
// they take much room: over 6 GB, about ten versions of 0.6 GB. '' below that.
const BROWSERS_GB = 6;
export const browsersText = (v) => (v?.browsersGB > BROWSERS_GB ? `browsers take ${v.browsersGB.toFixed(1)} GB` : '');
// #446: `until` as the page and `jobq status` write a time.
export const memoryText = (until) => `short of memory: takes no new job, until ${until} at the earliest`;
// #449: a machine whose runs get another settings file (its config's `prelude`) than at least two others, that are one
// and the same there and more than those with its own. Two against two: nobody knows which is meant, so nothing.
// "Other", never "older": jobq does not know which is right. '' else.
export const settingsText = (m, all) => {
  if (!m.settings) return '';
  const by = Map.groupBy(all.filter((x) => x.settings), (x) => x.settings.sha);
  const own = by.get(m.settings.sha)?.length ?? 0;
  const most = [...by.values()].sort((a, b) => b.length - a.length)[0] ?? [];
  return most.length > Math.max(1, own) ? `other run settings than ${most.map((x) => x.name).join(', ')} (${m.settings.file})` : '';
};
// A disk with little room left, for a job's checkout, its caches and its browsers.
export const diskLow = (v) => v?.diskFreeGB != null && v.diskFreeGB < 20;

// #353: a worker's update to the server's commit, as its beat says it, for the page and `jobq status`.
export function updatingText(u, now) {
  if (!u) return '';
  const to = u.to.slice(0, 7);
  if (u.phase === 'fetching') return `updating to ${to}: fetching it`;
  if (u.phase === 'failed') return `update to ${to} failed: ${u.error ?? 'no reason given'}${u.retryAt ? `; again in ${Math.max(1, Math.ceil((u.retryAt - now) / 60_000))} min` : ''}`;
  const n = u.setups ?? 0;
  return n ? `updating to ${to}: waits for ${n} run${n === 1 ? "'s setup" : "s' setups"}` : `updating to ${to}: restarting`;
}
