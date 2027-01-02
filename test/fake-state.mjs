// A made-up state() for the page's test and its preview (node bin/page-preview.mjs > preview.html).

const now = Date.parse('2026-12-13T14:20:00Z');
const m = 60_000;
// A machine's capabilities as /api/state gives them (#114): every check, its secrets, gh-push.
const caps = (ok, no = {}, never = []) => [...ok.map((name) => (never.includes(name) ? { name, ok: false, why: 'never, by config' } : { name, ok: true, why: '' })), ...Object.entries(no).map(([name, why]) => ({ name, ok: false, why }))];
const job = (o) => ({ by: 'agent', kind: 'spec', priority: 'normal', repo: 'example/app', attempt: 1, est_ms: 20 * m, est_p90: 28 * m, files: false, canCancel: true, ...o });

export const fake = {
  now,
  machines: [
    { name: 'tower', os: 'linux', budget: 30, cores: 18, browsers: 1, browserMax: 2, on: true, online: true, lastBeat: now - 3000, busy: 21.4, loadMax: 30, caps: caps(['browser', 'dotnet', 'gpu', 'gh-push', 'pid-namespaces', 'secrets:site'], { xcode: 'not a mac', 'android-sdk': 'no SDK at ~/Android/Sdk (ANDROID_HOME unset)' }), vitals: { cpuTemp: 86, gpuTemp: 61, gpuLoad: 34, memUsedPct: 58, diskFreeGB: 212, throttled: false } },
    { name: 'pc', os: 'windows', budget: 6, cores: 4, browsers: 0, browserMax: 1, on: false, online: true, lastBeat: now - 4000, busy: 9.8, caps: caps(['browser', 'dotnet', 'gpu'], { xcode: 'not a mac', 'android-sdk': 'no JDK (java -version fails)', 'pid-namespaces': 'not Linux', 'gh-push': 'not logged in to GitHub' }, ['gpu']), vitals: { cpuTemp: 71, gpuTemp: 74, gpuLoad: 97, memUsedPct: 81, diskFreeGB: 340, throttled: false } },
    { name: 'mac', os: 'mac', budget: 8, cores: 0, browsers: 0, browserMax: 1, on: true, online: true, lastBeat: now - 2000, busy: 3.1, caps: caps(['browser', 'xcode', 'gh-push'], { dotnet: 'dotnet --list-sdks lists none', gpu: '', 'android-sdk': 'no JDK (java -version fails)', 'pid-namespaces': 'not Linux' }), vitals: { cpuTemp: 96, gpuTemp: null, memUsedPct: 97, diskFreeGB: 18, throttled: true } },
    { name: 'pad', os: 'linux', budget: 6, cores: 0, browsers: 0, browserMax: 1, on: true, online: false, lastBeat: now - 12 * m, busy: null, caps: caps([], { ...Object.fromEntries(['android-sdk', 'browser', 'dotnet', 'gpu', 'pid-namespaces', 'xcode'].map((n) => [n, 'its worker is older than #114'])), 'gh-push': 'not reported' }), vitals: { cpuTemp: 52, gpuTemp: null, memUsedPct: 40, diskFreeGB: 61, throttled: null } },
  ],
  lanes: [
    { name: 'bugs', paused: false, pausable: true, running: 1, waiting: 7 },
    { name: 'features', paused: false, pausable: true, running: 1, waiting: 1 },
    { name: 'refactor', paused: true, pausable: true, running: 0, waiting: 2 },
    { name: 'docs', paused: false, pausable: true, running: 1, waiting: 0 },
    { name: 'ci', paused: false, pausable: false, running: 0, waiting: 0 },
  ],
  running: [
    job({ id: 812, reserved: 12, lane: 'bugs', machine: 'tower', started: now - 14 * m, cmd: 'npx playwright test e2e/cart.spec.ts e2e/checkout.spec.ts --workers=6 --project=chromium --reporter=line', lastLine: '  ✓  41 [chromium] › e2e/checkout.spec.ts:88:3 › a cart survives a reload (4.1s)' }),
    job({ id: 815, reserved: 6, lane: 'features', kind: 'build', machine: 'tower', started: now - 31 * m, est_ms: 18 * m, est_p90: 24 * m, noCpuSince: now - 14 * m, cmd: 'tools/build.sh && dotnet test App.Net.Tests -c Release', lastLine: 'Passed!  - Failed: 0, Passed: 412, Skipped: 3 <script>alert("from a log")</script>' }),
    job({ id: 817, reserved: 4, lane: 'docs', kind: 'unit', machine: 'pc', started: now - 2 * m, est_ms: 6 * m, est_p90: 9 * m, attempt: 2, cmd: 'npx vp test run src/shop/cart', lastLine: ' RUN  v3.2.4 /Users/dev/queue/slots/app-s1' }),
    // A gate on a machine: the page may not cancel it, and says why (the server's cancelWhy).
    job({ id: 829, reserved: 0, lane: 'features', kind: 'gate', machine: 'tower', started: now - 2 * m, est_ms: 43 * m, est_p90: 50 * m, cmd: 'cd ~/code/app && tools/gate/land.sh 101 102 103', lastLine: 'gate: 2 of 7 checks passed', canCancel: false, cancelWhy: 'a gate on a machine is stopped with a token (jobq cancel), not from the page' }),
  ],
  queued: [
    job({ id: 818, submitted: now - 7 * m, lane: 'bugs', cmd: 'npx playwright test e2e/page-layout.spec.ts -g "phone|tablet"', place: { machine: 'tower', cores: 12, start: now + 4 * m, shownEnd: now + 24 * m, why: [
      { machine: 'tower', cores: 12, kind: 'cores', needs: 12, free: 0, until: now + 4 * m },
      { machine: 'mac', cores: 8, kind: 'planned', what: ['browser'], ids: [821], at: now + 1 * m },
      { machine: 'pc', cores: 6, kind: 'out', state: 'off' },
      { machine: 'pad', kind: 'out', state: 'offline 12 min' },
    ] } }),
    job({ id: 819, submitted: now - 6 * m, lane: 'features', priority: 'high', kind: 'gate', cmd: 'tools/gate/land.sh b311', place: { machine: 'tower', cores: 6, start: now + 9 * m, shownEnd: now + 61 * m, why: [{ machine: 'tower', cores: 6, kind: 'planned', what: ['cores'], ids: [818], at: now + 4 * m }] } }),
    job({ id: 821, submitted: now - 4 * m, lane: 'bugs', kind: 'unit', cmd: 'dotnet test App.Client.Tests --filter CouponLink', place: { machine: 'mac', cores: 4, start: now + 1 * m, shownEnd: now + 8 * m } }),
    ...Array.from({ length: 5 }, (_, i) => job({ id: 823 + i, submitted: now - m, lane: 'bugs', cmd: `npx playwright test e2e/search --shard=${i + 1}/5 --project=chromium --reporter=line`, place: { machine: 'tower', cores: 6, start: now + (24 + i * 20) * m, shownEnd: now + (44 + i * 20) * m } })),
    job({ id: 820, submitted: now - 5 * m, lane: 'refactor', kind: 'unit', cmd: 'npx vp check && npx vp test run src/Kit', place: null, held: 'lane paused' }), // the server's heldWhy (#255)
    job({ id: 822, submitted: now - 3 * m, lane: 'refactor', cmd: 'npx playwright test e2e/home-page.spec.ts', place: null, held: 'lane paused' }),
  ],
  // The history filter's choices: every lane, machine and kind in the history (server.mjs state()).
  filterValues: { lane: ['docs', 'bugs', 'features', 'refactor', 'search'], machine: ['pad', 'tower', 'mac'], kind: ['build', 'gate', 'spec', 'unit'] },
  offNowKeeps: 'gates, CI holds, mobile builds and pinned jobs',
  recent: [
    job({ id: 816, lane: 'bugs', kind: 'unit', machine: 'mac', state: 'done', exit: 0, started: now - 11 * m, ended: now - 4 * m, counts: { passed: 214, skipped: 2 }, vitals: { cpuTemp: 92, throttled: true }, files: true, cmd: 'npx vp test run' }),
    job({ id: 814, lane: 'features', machine: 'tower', state: 'failed', exit: 1, started: now - 52 * m, ended: now - 19 * m, counts: { passed: 302, failed: 3, flaky: 1 }, vitals: { cpuTemp: 88, gpuTemp: 66 }, files: true, reason: null, cmd: 'npx playwright test e2e/search --workers=6' }),
    job({ id: 810, lane: 'bugs', kind: 'unit', machine: null, state: 'cancelled', exit: null, started: null, ended: now - 35 * m, attempt: 0, cmd: 'npx vp test run src/Net', reason: 'cancelled on the page' }),
    job({ id: 813, lane: 'refactor', kind: 'build', machine: 'tower', state: 'cancelled', exit: 143, started: now - 40 * m, ended: now - 33 * m, cmd: 'tools/build.sh', reason: 'cancelled by agents' }),
    job({ id: 811, lane: 'docs', kind: 'unit', machine: 'pad', state: 'done', exit: 0, started: now - 70 * m, ended: now - 61 * m, counts: { passed: 88 }, vitals: { cpuTemp: 61 }, cmd: 'npx vp test run src/shop/cart' }),
    job({ id: 809, lane: 'bugs', kind: 'gate', machine: 'tower', state: 'done', exit: 0, started: now - 190 * m, ended: now - 104 * m, counts: { passed: 1288, skipped: 14 }, vitals: { cpuTemp: 90, gpuTemp: 70 }, cmd: 'tools/gate/land.sh b310' }),
  ],
};


// The same made-up data on an ordinary day, for the README's picture (bin/page-preview.mjs calm).
const day = (id, o) => ({ ...[...fake.running, ...fake.queued, ...fake.recent].find((j) => j.id === id), ...o });
export const calm = {
  ...fake,
  machines: fake.machines.map((x, i) => ({ ...x, on: true, online: true, lastBeat: now - 3000, cores: [18, 4, 4, 0][i], busy: [16.2, 3.4, 3.1, 0.2][i], loadMax: x.budget,
    caps: x.name === 'pad' ? caps(['browser', 'dotnet'], { 'gh-push': 'not logged in to GitHub' }) : x.caps,
    vitals: { ...x.vitals, cpuTemp: [71, 64, 58, 44][i], gpuTemp: [61, 52, null, null][i], gpuLoad: [34, 12, null, null][i], memUsedPct: [58, 49, 61, 22][i], diskFreeGB: [212, 340, 187, 96][i], throttled: false } })),
  lanes: fake.lanes.filter((l) => l.pausable).map((l) => ({ ...l, paused: false, waiting: { bugs: 2, features: 1, refactor: 1 }[l.name] ?? 0 })),
  running: [
    day(812),
    day(815, { started: now - 11 * m, noCpuSince: null, lastLine: 'Passed!  - Failed: 0, Passed: 412, Skipped: 3' }),
    day(817, { attempt: 1, lastLine: '✓ src/shop/cart/total.test.ts (18 tests) 212ms' }),
    day(821, { cmd: 'dotnet test App.Client.Tests --filter Login', machine: 'mac', reserved: 4, started: now - 3 * m, est_ms: 8 * m, est_p90: 11 * m, lastLine: 'Determining projects to restore...' }),
  ],
  queued: [day(818, { cmd: 'npx playwright test e2e/layout.spec.ts -g "phone|tablet"' }), day(819), day(823, { cmd: 'npx playwright test e2e/search --project=chromium' }), day(820, { held: undefined, place: { machine: 'pc', cores: 2, start: now + 5 * m, shownEnd: now + 11 * m } })],
  recent: [
    day(816, { vitals: { cpuTemp: 62 } }),
    day(814, { vitals: { cpuTemp: 73, gpuTemp: 60 }, counts: { passed: 302, failed: 3 } }),
    day(811, { machine: 'mac' }),
    day(809, { vitals: { cpuTemp: 74, gpuTemp: 62 } }),
  ],
};
