import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shapes, titleOf, toolOf, order, makeEstimator, held, portBase, eligible, lacks, plan, pick, runningEnd, PLAN_FIRST } from '../plan.mjs';

const MIN = 60_000;
const NOW = 1_800_000_000_000;
let nextId = 1;
const job = (o = {}) => {
  const j = { id: nextId++, lane: 'bugs', kind: 'unit', os: 'any', needs: [], priority: 'normal', repo: 'example/app', cmd: 'npx vp test', submitted: NOW, cores: 0, minutes: 0, ...o };
  return { ...shapes(j.cmd), ...j };
};
const machine = (o = {}) => ({ name: 'tower', os: 'linux', budget: 30, browserMax: 9, needs: ['browser', 'dotnet'], running: [], ...o });
const run = (o = {}) => ({ id: nextId++, kind: 'unit', lane: 'x', priority: 'normal', cores: 4, browser: false, end: NOW + 10 * MIN, ...o });
// A fixed estimator: the job's own minutes (10 by default) × the machine's speed; its own cores (4).
const fixed = (speed = {}) => ({
  duration: (j, m) => {
    const ms = (j.minutes || 10) * MIN * (speed[m] ?? 1);
    return { ms, p90: ms, source: 'estimate', runs: 0 };
  },
  cores: (j) => j.cores || 4,
});

test('shapes: Playwright by files, -g, --repeat-each and workers; a fallback by file count', () => {
  assert.deepEqual(shapes('npx playwright test -c tests/e2e tests/e2e/b.spec.ts tests/e2e/a.spec.ts:120 --workers=1'), {
    shape: 'playwright tests/e2e/a.spec.ts:120 tests/e2e/b.spec.ts w=1',
    fallback: 'playwright filtered files=2-5 w=1',
  });
  assert.equal(shapes('npx playwright test a.spec.ts -g "promo code" --repeat-each 5').shape, 'playwright a.spec.ts g=promo code r=5');
  assert.equal(shapes('APP_E2E_WORKERS=2 npx playwright test a.spec.ts').shape, 'playwright a.spec.ts w=2');
  assert.equal(shapes('PW_WORKERS=3 npx playwright test a.spec.ts').shape, 'playwright a.spec.ts w=3'); // any tool's *WORKERS (#32)
  assert.equal(shapes('WORKERSX=3 npx playwright test a.spec.ts').shape, 'WORKERSX=3 playwright a.spec.ts'); // not a workers setting: env (#69)
  assert.equal(shapes(`bash -c "APP_E2E_PORT=6800 npx playwright test ${'x.spec.ts '.repeat(7)}"`).fallback, 'playwright files=6+');
  assert.equal(shapes('npx playwright test').fallback, 'playwright files=0');
});

test('shapes: a step after if, elif, while, until or ! is keyed like the plain step (#79)', () => {
  const pw = shapes('npx playwright test a.spec.ts').shape;
  assert.equal(shapes('if npx playwright test a.spec.ts; then echo ok; fi').shape, pw);
  // A tool known by its first word (a Playwright word is found anywhere in its step).
  assert.equal(shapes('if true; then :; elif npx vp test src/a; then :; fi').shape, 'npx vp test src/a');
  assert.equal(shapes('while npx vp test src/a; do :; done').shape, 'npx vp test src/a');
  assert.equal(shapes('until npx vp test src/a; do sleep 1; done').shape, 'npx vp test src/a');
  assert.equal(shapes('! npx vp test src/a').shape, 'npx vp test src/a');
  assert.equal(shapes('! npx playwright test a.spec.ts').shape, pw);
  assert.equal(shapes('T="npx playwright test a.spec.ts"; if ! $T; then rc=1; fi').shape, pw);
});

test('shapes: a step run from a variable an earlier step set is keyed by its text (#76)', () => {
  const inline = shapes('npx vp check && npx vp test; bash tools/build.sh && npx playwright test -c tests/e2e a.spec.ts b.spec.ts');
  assert.deepEqual(shapes('npx vp check && npx vp test; T="npx playwright test -c tests/e2e a.spec.ts b.spec.ts"; bash tools/build.sh && $T || rc=1'), inline);
  assert.deepEqual(shapes("T='npx playwright test -c tests/e2e a.spec.ts b.spec.ts'\nnpx vp check && npx vp test; bash tools/build.sh; ${T}"), inline);
  // After a prefix, its workers kept; another spec set is another family.
  assert.equal(shapes('T="npx playwright test a.spec.ts"; APP_E2E_WORKERS=2 $T').shape, 'playwright a.spec.ts w=2');
  assert.notEqual(shapes('npx vp check; T="npx playwright test c.spec.ts"; $T').shape, shapes('npx vp check; T="npx playwright test a.spec.ts"; $T').shape);
  // One nothing set, or set from a command's output, is a step by its words (#405).
  assert.equal(shapes('npx vp check; $U').shape, 'npx vp check + $U');
  assert.equal(shapes('npx vp test $FILES').shape, 'npx vp test $FILES'); // an argument: as written
  assert.equal(shapes('U=$(npx playwright --version); npx vp check; $U').shape, 'npx vp check + $U');
});

test('steps: work jobq cannot read is never left out of a price or a name (#405)', () => {
  const sh = (cmd) => shapes(cmd).shape;
  assert.equal(sh('bash tools/build.sh; if $P a.spec.ts > out 2>&1; then :; fi'), 'bash tools/build.sh + $P a.spec.ts');
  assert.equal(sh('npx vp check && "$HOME/.dotnet/dotnet" test tests/A'), 'npx vp check + "$HOME/.dotnet/dotnet" test tests/A');
  assert.equal(sh('npx vp check; . ./run.txt'), 'npx vp check + . ./run.txt');
  assert.equal(titleOf('npx vp check; $P a.spec.ts'), 'vp check'); // a title shows none of it
  // Each step has times here, yet the sum would leave out $P, or b's body: the sender's minutes.
  const steps = ['npx vp check', 'b'].flatMap((key) => [1, 2, 3].map((n) => ({ job: n, attempt: 1, cmd: key, kind: 'spec', machine: 'mac', key, ms: 1000, exit: 0, n: 1, start: 0, run: 2000, at: n })));
  const est = makeEstimator([], {}, steps);
  const d = (cmd) => est.duration(job({ cmd, minutes: 25 }), 'mac');
  assert.equal(d('npx vp check; b').source, 'steps, recorded'); // b: a tool of that name
  for (const cmd of ['npx vp check; b; $P a.spec.ts', 'b() { bash tools/build.sh; }; npx vp check; b']) assert.deepEqual(d(cmd), { ms: 25 * MIN, p90: 25 * MIN, source: 'estimate', runs: 0 });
});

// #416: job 4896 stated 50 minutes and was planned as 8: its filters are no *.spec.ts names, so its shape
// had none, and a run of other tests was "the same job".
test('Playwright: every filter is in the shape; filters the shell fills in are never priced as another command (#416)', () => {
  const cmd = (filters) => `set -o pipefail; tools/build.sh > build.log 2>&1 || { tail -40 build.log; exit 1; }; bash tools/gate/own-net.sh --address npx playwright test -c tests/e2e ${filters} --workers=$APP_E2E_WORKERS --reporter=line --global-timeout=4500000 2>&1 | tail -150`;
  const j4896 = cmd('voucher vouchers- go-back-phone share.spec long-names');
  assert.deepEqual(shapes(j4896), {
    shape: 'tools/build.sh + playwright go-back-phone long-names share.spec voucher vouchers- w=$APP_E2E_WORKERS',
    fallback: 'tools/build.sh + playwright files=2-5 w=$APP_E2E_WORKERS',
  });
  const pw = (words) => shapes(`npx playwright test ${words}`).shape;
  assert.equal(pw('b.spec.ts -c tests/e2e a- --project chromium "(x|y)$" > "o/$1.log"'), 'playwright (x|y)$ a- b.spec.ts'); // a pattern's own $; a log's name is no filter
  assert.equal(pw('a- & npx playwright test b- & wait'), 'playwright a- b-');
  const row = (c, ms) => ({ cmd: c, machine: 'mac', ms, recorded: true });
  const source = (c, rows) => makeEstimator(rows).duration(job({ cmd: c, minutes: 50 }), 'mac').source;
  assert.equal(source(j4896, [row(cmd('share.spec'), 8 * MIN), row(cmd(''), 8 * MIN)]), 'estimate');
  // What the shell fills in: its stated minutes, and it says why; only the same words are the same job.
  for (const [set, use] of [['S=', '$S'], ['A=', '"${A[@]}"'], ['', '$(cat list)'], ['G=', 'a.spec.ts -g "$G"']]) {
    const blind = (v) => `${set && set + v + '; '}npx playwright test ${use}${set ? '' : ` # ${v}`}`;
    assert.equal(source(blind('a'), [row(blind('b'), 8 * MIN)]), 'estimate, its Playwright filters unread');
    assert.equal(source(blind('a'), [row(blind('a'), 8 * MIN)]), 'history, recorded');
    assert.equal(toolOf(shapes(`npx vp check; ${blind('a')}`).shape), 'npx vp check + playwright'); // its pace is its tools' still
  }
  // A run traced before this rule has its times under the key without the filters: they count for its step.
  const times = (c, key) => [1, 2, 3].map((n) => ({ job: n, attempt: 1, cmd: c, kind: 'spec', machine: 'mac', key, ms: 4 * MIN, exit: 0, n: 1, start: 0, run: 4 * MIN, at: n }));
  const both = job({ cmd: 'npx playwright test a- && npx playwright test b-', minutes: 50 });
  const stepped = (key) => makeEstimator([], {}, [...times('npx playwright test a-', key), ...times('npx playwright test b-', key).map((x) => ({ ...x, job: x.job + 3 }))]).duration(both, 'mac');
  assert.deepEqual([stepped('playwright').source, stepped('playwright').ms], ['steps, recorded', 8 * MIN]);
});

test('shapes: a command\'s family is each step\'s tool and targets, in order (#69)', () => {
  const sh = (cmd) => shapes(cmd).shape;
  // Steps split on && || ; | and new lines outside quotes; after bash -c, env, VAR= and timeout.
  assert.deepEqual(shapes('npx vp check && npx vp test'), { shape: 'npx vp check + npx vp test', fallback: null });
  assert.equal(sh("env A=1 B=2 bash -lc 'npx vp   check src'"), 'A=1 B=2 npx vp check'); // check: not by its paths; its env (#69)
  assert.equal(sh('timeout 600 npx vp test src/b src/a'), 'npx vp test src/a src/b'); // test: by its paths, sorted
  assert.equal(sh('npx vp test'), 'npx vp test'); // the full suite: its own family, not a targeted one's
  // Noise steps and redirects are dropped: output filters, echo, mkdir, a failure's tail.
  assert.equal(sh('npx vp test 2>&1 | grep -vE "^\\s+✓" | tail -80'), 'npx vp test');
  assert.equal(sh('mkdir -p p; bash tools/build.sh > p/build.log 2>&1 || { tail -30 p/build.log; exit 1; }'), 'bash tools/build.sh');
  assert.equal(sh("npx vp check > c.log 2>&1; a=$?; tail -3 c.log; npx vp test src/x"), 'npx vp check + npx vp test src/x');
  // dotnet: its verb, target, configuration (Debug and Release differ) and filter (#139).
  assert.equal(sh('dotnet test tests/App.Net.Tests --filter FullyQualifiedName~Cart | grep -E "Passed|Failed"'), 'dotnet test tests/App.Net.Tests --filter FullyQualifiedName~Cart');
  assert.equal(sh('dotnet test -c Release tests/App.Net.Tests'), 'dotnet test tests/App.Net.Tests -c Release');
  assert.equal(sh('dotnet build App.slnx'), 'dotnet build App.slnx');
  assert.equal(sh('npm ci && npm run client:build'), 'npm ci + npm run client:build');
  // A script by its path, not its arguments (a gate's PR numbers); a repeated step counts once.
  assert.equal(sh('tools/gate/land.sh 111 112 113'), 'tools/gate/land.sh');
  assert.equal(sh('bash tools/build.sh && bash tools/build.sh'), 'bash tools/build.sh');
  // Anything else: its first three words, per step; a command with no step it knows: the whole of it (#400).
  assert.equal(sh('node tools/bench.mjs --sizes 32 a b'), 'node tools/bench.mjs --sizes');
  assert.equal(sh('echo hi there "you all"'), 'echo hi there you all');
  // #400: two lanes' jobs that only read a file in, behind the words every sender's tool puts in front,
  // were one family: the second was planned at the first one's minute, and took 40.
  const front = "git update-ref refs/remotes/origin/main 7cbd6aa 2>/dev/null || echo 'no main' >&2; ";
  const [quick, long] = ['. ./look.txt', 'WATCH=33 . ./probe.txt'].map((x) => front + x);
  const est = makeEstimator(Array.from({ length: 5 }, () => ({ ...shapes(quick), cmd: quick, recorded: 1, machine: 'mac', ms: MIN })));
  assert.equal(est.duration(job({ cmd: quick, minutes: 38 }), 'mac').ms, MIN);
  assert.equal(est.duration(job({ cmd: long, minutes: 38 }), 'mac').ms, 38 * MIN);
  // A Playwright step keeps its per-file shape, beside the others; its fallback swaps in the count.
  assert.deepEqual(shapes('bash tools/build.sh > build.log 2>&1 || { echo BUILD FAILED; tail -30 build.log; exit 1; }; npx playwright test -c tests/e2e x.spec.ts --workers=3'), {
    shape: 'bash tools/build.sh + playwright x.spec.ts w=3',
    fallback: 'bash tools/build.sh + playwright files=1 w=3',
  });
  // Quotes keep a step whole.
  assert.equal(sh(`bash -c "npx vp check; echo 'a && b'" && npx vp test src/q`), 'npx vp check + npx vp test src/q');
  // What reads a pipe is not the work; nor is plumbing: a comment, an
  // assignment from a command's output, arithmetic.
  assert.equal(sh('npx vp test | tee out.log | some-tool x y'), 'npx vp test');
  assert.equal(sh('dotnet test tests/App.Net.Tests --filter FullyQualifiedName~A|FullyQualifiedName~B'), 'dotnet test tests/App.Net.Tests --filter FullyQualifiedName~A');
  assert.equal(sh('out=$(git status --porcelain); [ -z "$out" ] && npx vp check'), 'npx vp check');
  assert.equal(sh('# the check\nnpx vp check\nrc=$((rc + b))'), 'npx vp check');
  // A here-document's lines are the script's steps; its end marker and the bare shell are not.
  assert.equal(sh("bash <<'EOS'\nset -u\nnpx vp check\nEOS"), 'npx vp check');
  // dotnet: a flag's value is not the target; workers set before bash -c still count.
  assert.equal(sh('dotnet test --filter Category!=Timing tests/App.Net.Tests'), 'dotnet test tests/App.Net.Tests --filter Category!=Timing');
  assert.equal(sh('APP_E2E_WORKERS=2 bash -c "npx playwright test a.spec.ts"'), 'playwright a.spec.ts w=2');
  // The fallback: each step loosened. A targeted vp test by its file count; dotnet without -c.
  assert.deepEqual(shapes('npx vp test src/b src/a'), { shape: 'npx vp test src/a src/b', fallback: 'npx vp test files=2-5' });
  assert.deepEqual(shapes('dotnet test tests/App.Net.Tests -c Release'), { shape: 'dotnet test tests/App.Net.Tests -c Release', fallback: 'dotnet test tests/App.Net.Tests' });
  assert.equal(shapes('npx vp check && npx vp test src/a').fallback, 'npx vp check + npx vp test files=1');
});

test('order: lanes take turns within a priority; priority first', () => {
  const a = [1, 2, 3].map((i) => job({ lane: 'a', submitted: NOW + i }));
  const b = job({ lane: 'b', submitted: NOW + 10 });
  const c = job({ lane: 'c', submitted: NOW + 20 });
  const g = job({ lane: 'release', kind: 'gate', priority: 'top', submitted: NOW + 30 });
  const bg = job({ lane: 'd', priority: 'background', submitted: NOW - 100 });
  assert.deepEqual(order([bg, ...a, b, c, g]).map((j) => j.id), [g.id, a[0].id, b.id, c.id, a[1].id, a[2].id, bg.id]);
});

test('order: a job moved to the front goes first within its priority (the latest move first), never above a higher one', () => {
  const hi = job({ lane: 'z', priority: 'high', submitted: NOW + 50 });
  const a1 = job({ lane: 'a', submitted: NOW });
  const b1 = job({ lane: 'b', submitted: NOW + 1 });
  const a2 = job({ lane: 'a', submitted: NOW + 2, front: NOW + 100 });
  const b2 = job({ lane: 'b', submitted: NOW + 3, front: NOW + 200 });
  assert.deepEqual(order([a1, b1, a2, b2, hi]).map((j) => j.id), [hi.id, b2.id, a2.id, a1.id, b1.id]);
});

test('order: a lane\'s turn counts per priority, and its running jobs are turns taken', () => {
  const hi = job({ lane: 'a', priority: 'high', submitted: NOW });
  const n1 = job({ lane: 'a', submitted: NOW + 1 });
  const n2 = job({ lane: 'b', submitted: NOW + 2 });
  assert.deepEqual(order([n2, n1, hi]).map((j) => j.id), [hi.id, n1.id, n2.id]);
  // Lane a already runs a normal job: b's goes first.
  assert.deepEqual(order([n2, n1], [{ lane: 'a', priority: 'normal' }]).map((j) => j.id), [n2.id, n1.id]);
});

test('order: when a lane\'s job ends, the lane that waited goes before its next one', () => {
  const a2 = job({ lane: 'a', submitted: NOW + 2 });
  const b1 = job({ lane: 'b', submitted: NOW + 3 });
  // a's first job started (and ended) at NOW + 5; b has never started one.
  assert.deepEqual(order([a2, b1], [], { 'normal\0a': NOW + 5 }).map((j) => j.id), [b1.id, a2.id]);
  // b's then started after a's: a goes next.
  assert.deepEqual(order([a2], [], { 'normal\0a': NOW + 5, 'normal\0b': NOW + 6 }).map((j) => j.id), [a2.id]);
  const a3 = job({ lane: 'a', submitted: NOW + 4 });
  const b2 = job({ lane: 'b', submitted: NOW + 9 });
  assert.deepEqual(order([b2, a3], [], { 'normal\0a': NOW + 5, 'normal\0b': NOW + 6 }).map((j) => j.id), [a3.id, b2.id]);
});

test('Playwright: each step counts and a filtered family never prices whole files (#110)', () => {
  const build = 'bash tools/build.sh';
  const pw = (files) => 'npx playwright test ' + files + ' --workers=3';
  const a = pw('a.spec.ts b.spec.ts');
  const b = pw('c.spec.ts d.spec.ts e.spec.ts f.spec.ts');
  const both = job({ cmd: [build, a, b].join(' && '), kind: 'spec', minutes: 15 });
  const history = ['a.spec.ts b.spec.ts -g fast', 'a.spec.ts:9 b.spec.ts:12', 'a.spec.ts b.spec.ts --grep=smoke']
    .map((files, i) => ({ ...shapes(build + ' && ' + pw(files)), machine: 'mac', ms: [253, 111, 126][i] * 1000, recorded: true }));
  const mac = machine({ name: 'mac' });
  const place = at(plan([both], [mac], makeEstimator(history), NOW), both);
  assert.deepEqual([place.source, place.ms, place.runs], ['estimate', 15 * MIN, 0]);
  assert.equal(both.fallback, 'bash tools/build.sh + playwright files=2-5 w=3 + playwright files=2-5 w=3');
  for (const filter of ['-g fast', '--grep fast', '--grep=fast', '-g=fast']) {
    assert.notEqual(shapes(a + ' ' + filter).fallback, shapes(a).fallback);
  }
  assert.notEqual(shapes(pw('a.spec.ts:8:1 b.spec.ts')).fallback, shapes(a).fallback);
  const single = makeEstimator(history).duration(job({ cmd: build + ' && ' + a, minutes: 7 }), 'mac');
  assert.equal(single.source, 'estimate');

  const row = (cmd, ms) => ({ ...shapes(cmd), machine: 'mac', ms, recorded: true });
  const rows = [row(build, MIN), row(a, 3 * MIN), row(b, 7 * MIN), row(build + ' && ' + a, 4 * MIN)];
  const est = makeEstimator(rows);
  // A stated job's steps: from 2 runs of each on its machine (#69, THICK).
  assert.deepEqual(makeEstimator([...rows, ...rows]).duration(both, 'mac'), { ms: 11 * MIN, p90: 11 * MIN, source: 'steps, recorded', runs: 2 });
  const twice = job({ cmd: a + ' && ' + a });
  assert.notEqual(twice.shape, shapes(a).shape);
  assert.deepEqual(est.duration(twice, 'mac'), { ms: 6 * MIN, p90: 6 * MIN, source: 'steps, recorded', runs: 1 });
});

// #150: a repeated Playwright run is its own like-jobs family, by the same buckets as file counts.
test('shapes: a Playwright fallback keeps --repeat-each as a bucket; none or 1 keeps today\'s fallback (#150)', () => {
  const cmd381 = 'bash tools/build.sh && npx playwright test -c tests/e2e cart-total.spec.ts:397 search-list.spec.ts:1333 search-list.spec.ts:1580 --repeat-each=2 --workers=$APP_E2E_WORKERS';
  assert.deepEqual(shapes(cmd381), {
    shape: 'bash tools/build.sh + playwright cart-total.spec.ts:397 search-list.spec.ts:1333 search-list.spec.ts:1580 r=2 w=$APP_E2E_WORKERS',
    fallback: 'bash tools/build.sh + playwright filtered files=2-5 r=2-5 w=$APP_E2E_WORKERS',
  });
  const fb = (flags) => shapes(`npx playwright test a.spec.ts ${flags} --workers=2`).fallback;
  assert.equal(fb(''), 'playwright files=1 w=2');
  assert.equal(fb('--repeat-each=1'), 'playwright files=1 w=2');
  assert.equal(fb('--repeat-each 5'), 'playwright files=1 r=2-5 w=2');
  assert.equal(fb('--repeat-each=12'), 'playwright files=1 r=6+ w=2');
  assert.equal(fb('--repeat-each=$N'), 'playwright files=1 r=$N w=2'); // not a number: as written, like w=
  assert.equal(shapes('npx playwright test a.spec.ts --repeat-each=3').fallback, 'playwright files=1 r=2-5');
});

test('Playwright: a repeated family\'s runs never price a single run, recorded or imported (#150)', () => {
  const rep = 'npx playwright test a.spec.ts --repeat-each=5 --workers=2';
  const recorded = makeEstimator([{ ...shapes(rep), cmd: rep, recorded: 1, machine: 'tower', ms: 30 * MIN }]);
  const single = job({ kind: 'spec', cmd: 'npx playwright test b.spec.ts --workers=2' }); // no estimate: like jobs may price it
  assert.equal(recorded.duration(single, 'tower').source, 'default');
  const twice = job({ kind: 'spec', cmd: 'npx playwright test b.spec.ts --repeat-each=4 --workers=2' });
  assert.equal(recorded.duration(twice, 'tower').source, 'history, like jobs, recorded'); // the same bucket does
  // A row from before #150 with no command: its fallback has no r=, its shape says r=5.
  const imported = makeEstimator([{ shape: 'playwright a.spec.ts r=5 w=2', fallback: 'playwright files=1 w=2', machine: 'tower', ms: 30 * MIN }]);
  assert.equal(imported.duration(single, 'tower').source, 'default');
  assert.equal(imported.duration(twice, 'tower').source, 'history, like jobs, old');
});

test('Playwright: an imported row\'s repeat is its shape\'s own r=, never one inside its -g (#150)', () => {
  // -g "a r=9 w=1" --repeat-each=3: the shape holds r=9 inside g= and its own r=3 at the end.
  const shape = shapes('npx playwright test a.spec.ts -g "a r=9 w=1" --repeat-each=3 --workers=2').shape;
  assert.equal(shape, 'playwright a.spec.ts g=a r=9 w=1 r=3 w=2');
  const imported = makeEstimator([{ shape, fallback: 'playwright filtered files=1 w=2', machine: 'tower', ms: 30 * MIN }]);
  const like = job({ kind: 'spec', cmd: 'npx playwright test b.spec.ts -g c --repeat-each=4 --workers=2' }); // r=2-5, as r=3
  assert.equal(imported.duration(like, 'tower').source, 'history, like jobs, old');
});

test('Playwright: legacy line and grep selections without a command stay out of whole-file history (#110)', () => {
  const rows = ['a.spec.ts:7', 'b.spec.ts g=smoke'].map(target => ({
    machine: 'tower', ms: MIN, shape: 'playwright ' + target, fallback: 'playwright files=1',
  }));
  const est = makeEstimator(rows);
  assert.equal(est.duration(job({ cmd: 'npx playwright test c.spec.ts', minutes: 7 }), 'tower').source, 'estimate');
  assert.equal(est.duration(job({ cmd: 'npx playwright test c.spec.ts:9' }), 'tower').runs, 2);
});

for (const filter of ['', ':9']) {
  test(`Playwright: a folded legacy fallback cannot price one ${filter ? 'filtered' : 'whole-file'} step (#110)`, () => {
    const build = 'bash tools/build.sh && ';
    const pw = (files) => 'npx playwright test ' + files + ' --workers=3';
    const pair = job({ cmd: build + pw('a.spec.ts' + filter + ' b.spec.ts') + ' && ' + pw('c.spec.ts d.spec.ts e.spec.ts f.spec.ts') });
    const est = makeEstimator([{ shape: pair.shape, fallback: 'bash tools/build.sh + playwright files=2-5 w=3', machine: 'tower', ms: 17 * MIN }]);
    assert.equal(est.duration(pair, 'tower').ms, 17 * MIN);
    const single = job({ cmd: build + pw('x.spec.ts' + filter + ' y.spec.ts'), minutes: 3 });
    assert.equal(est.duration(single, 'tower').source, 'estimate');
  });
}

test('Playwright: a vp line target leaves the imported Playwright step whole (#110)', () => {
  const pair = (file) => job({ cmd: `npx vp test x.spec.ts:3 && npx playwright test ${file}.spec.ts` });
  const { shape, fallback } = pair('a');
  const est = makeEstimator([{ shape, fallback, machine: 'tower', ms: 4 * MIN }]);
  assert.equal(est.duration(pair('b'), 'tower').runs, 1);
});

test('Playwright: in a mixed family only the filtered step changes bucket (#110)', () => {
  const pair = (file) => job({ cmd: `npx playwright test ${file}.spec.ts && npx playwright test other.spec.ts:9` });
  const { shape, fallback } = pair('a');
  assert.equal(fallback, 'playwright files=1 + playwright filtered files=1');
  const legacy = makeEstimator([{ shape, fallback: 'playwright files=1 + playwright files=1', machine: 'tower', ms: 4 * MIN }]);
  assert.equal(legacy.duration(pair('b'), 'tower').runs, 1);
  const est = makeEstimator([{ shape, fallback, machine: 'tower', ms: 4 * MIN }]);
  assert.deepEqual(est.duration(pair('b'), 'tower'), { ms: 4 * MIN, p90: 4 * MIN, source: 'history, like jobs, old', runs: 1 });
});

test('estimator: own history, then scaled by the fixed speeds, then the fallback, then the estimate, then default', () => {
  const rows = [];
  const add = (cmd, machine, s, n = 3) => { for (let i = 0; i < n; i++) rows.push({ ...shapes(cmd), kind: 'spec', machine, ms: s * 1000 }); };
  add('npx vp test', 'tower', 60);
  add('npx playwright test a.spec.ts', 'tower', 600);
  const e = makeEstimator(rows, { tower: 1, pad: 3 });
  assert.deepEqual(e.duration(job({ cmd: 'npx vp test' }), 'tower'), { ms: 60_000, p90: 60_000, source: 'history, old', runs: 3 });
  assert.equal(e.duration(job({ cmd: 'npx vp test' }), 'pad').ms, 180_000);
  assert.equal(e.duration(job({ cmd: 'npx vp test' }), 'pad').source, 'scaled, old');
  // Another one-file run, never seen: its fallback (one file, no workers set).
  const d = e.duration(job({ cmd: 'npx playwright test b.spec.ts' }), 'tower');
  assert.deepEqual([d.ms, d.source], [600_000, 'history, like jobs, old']);
  assert.deepEqual(e.duration(job({ cmd: 'new thing', minutes: 4 }), 'pad'), { ms: 12 * MIN, p90: 12 * MIN, source: 'estimate × pad pace 3', runs: 0 });
  assert.equal(e.duration(job({ cmd: 'new thing', kind: 'check' }), 'tower').source, 'default');
});

// #342: live 16 Dec. Gate b358 asked 12 cores; the laptop's gates (cap 12) were scaled by pc's pace,
// learned at like cores, onto pc's 4: 33 min, and a 12-core 120-min spec waited for pc while the laptop sat idle.
test('estimator: a time from elsewhere on fewer granted cores takes longer; own history does not (#342)', () => {
  const rows = [];
  const add = (cmd, machine, min, cap) => { for (let i = 0; i < 3; i++) rows.push({ ...shapes(cmd), kind: 'gate', machine, ms: min * MIN, cap }); };
  add('tools/gate/land.sh 1', 'laptop', 44, 12);
  add('npx vp test', 'pc', 10, 4);
  const e = makeEstimator(rows, { laptop: 1, pc: 0.5 });
  const gate = job({ kind: 'gate', cmd: 'tools/gate/land.sh 1', cores: 12, minutes: 45 });
  assert.equal(e.duration(gate, 'pc').ms, 22 * MIN); // no cores given: as before
  const d = e.duration(gate, 'pc', 4);
  assert.equal(Math.round(d.ms / 1000), Math.round(22 * 60 * Math.sqrt(3)));
  assert.equal(d.source, 'scaled, old, 12→4 cores');
  assert.equal(e.duration(gate, 'laptop', 12).ms, 44 * MIN);
  assert.equal(e.duration(job({ cmd: 'npx vp test', cores: 12 }), 'pc', 4).ms, 10 * MIN); // its own runs, at its own cap
  const spec = job({ kind: 'spec', cmd: 'npx playwright test new.spec.ts', cores: 12, minutes: 120 });
  const s = e.duration(spec, 'pc', 4);
  assert.equal(Math.round(s.ms / 1000), Math.round(60 * 60 * Math.sqrt(3)));
  assert.equal(s.source, 'estimate × pc pace 0.5, 12→4 cores');
  assert.equal(e.duration(spec, 'pc', 12).ms, 60 * MIN); // more cores: never shorter than the pace says
  // The plan prices each machine at its own grant: the idle laptop beats a faster-per-core 4-core pc.
  const est = makeEstimator([], { laptop: 1, pc: 0.71 });
  const { placed } = plan([spec], [machine({ name: 'laptop', budget: 30 }), machine({ name: 'pc', budget: 4 })], est, NOW);
  assert.equal(placed.find((p) => p.id === spec.id).machine, 'laptop');
});

// #350: live 15-17 Dec. Spec jobs sized for 12 cores ran 2-2.6x their estimate on the 4-core pc and
// pad (1409, 1424, 1428, 1490): a spec's work follows its Playwright workers (cap/4), near (c/g)^1,
// where FEWER's 0.5 is a gate's. A kind learns its exponent from its keys run at two caps.
test('estimator: a kind learns its fewer-cores exponent from its keys run at two caps, from 3 keys; else FEWER (#350)', () => {
  const rows = [];
  const add = (cmd, kind, machine, min, cap) => { for (let i = 0; i < 3; i++) rows.push({ ...shapes(cmd), kind, machine, ms: min * MIN, cap }); };
  // Three spec keys, each 10 min at 12 cores on the laptop and 30 at 4 on the pc: e = ln 3 / ln 3 = 1.
  for (const f of ['a', 'b', 'c']) { add(`npx playwright test ${f}.spec.ts`, 'spec', 'laptop', 10, 12); add(`npx playwright test ${f}.spec.ts`, 'spec', 'pc', 30, 4); }
  // A gate key at two caps too, but only one: the gate kind keeps FEWER.
  add('tools/gate/land.sh 1', 'gate', 'laptop', 40, 12); add('tools/gate/land.sh 1', 'gate', 'pc', 80, 4);
  const e = makeEstimator(rows, { laptop: 1, pc: 1 });
  // A new spec key, run only at 12 on the laptop, priced on the pc's 4 cores: 10 × 3^1 = 30 min, said.
  add('npx playwright test new.spec.ts', 'spec', 'laptop', 10, 12);
  const e2 = makeEstimator(rows, { laptop: 1, pc: 1 });
  const d = e2.duration(job({ kind: 'spec', cmd: 'npx playwright test new.spec.ts', cores: 12 }), 'pc', 4);
  assert.equal(Math.round(d.ms / 1000), 30 * 60);
  assert.equal(d.source, "scaled, old, 12→4 cores at spec's 1");
  // A stated minute too: a 12-core 20-min spec on 4 cores, 60 min.
  assert.equal(Math.round(e2.duration(job({ kind: 'spec', cmd: 'npx playwright test other.spec.ts', cores: 12, minutes: 20 }), 'pc', 4).ms / 1000), 60 * 60);
  // A gate (its kind has one such key) still takes √3 longer on a third of its cores.
  const g = e2.duration(job({ kind: 'gate', cmd: 'bash tools/gate/fresh.sh', cores: 12, minutes: 30 }), 'pc', 4);
  assert.equal(Math.round(g.ms / 1000), Math.round(30 * 60 * Math.sqrt(3)));
  assert.deepEqual(e.exponent('spec'), { e: 1, keys: 3 });
  assert.deepEqual(e.exponent('gate'), { e: 0.5, keys: 1 });
  // Never faster on fewer cores: a kind whose keys ran faster at fewer learns 0, not less.
  const odd = [];
  for (const f of ['a', 'b', 'c']) for (const [m, min, cap] of [['laptop', 30, 12], ['pc', 10, 4]]) for (let i = 0; i < 3; i++) odd.push({ ...shapes(`bash tools/check-${f}.sh`), kind: 'check', machine: m, ms: min * MIN, cap });
  assert.deepEqual(makeEstimator(odd, { laptop: 1, pc: 1 }).exponent('check'), { e: 0, keys: 3 });
});

// #369: a kind's exponent read every key's runs for each of its keys (keys × runs): on the live DB
// 3.7 s after each estimator rebuild, the server's stalls. It reads only its own keys' runs.
test('estimator: a kind\'s exponent reads only its keys\' runs: thousands of keys stay quick (#369)', () => {
  const rows = [];
  for (let i = 0; i < 6000; i++) for (const [machine, cap] of [['laptop', 12], ['pc', 4]]) rows.push({ shape: `bash tools/k${i}.sh`, fallback: null, kind: 'unit', machine, ms: (cap === 4 ? 3 : 1) * MIN, cap });
  const e = makeEstimator(rows, { laptop: 1, pc: 1 });
  const t0 = performance.now();
  const x = e.exponent('unit');
  const ms = performance.now() - t0;
  assert.equal(x.keys, 6000);
  assert.ok(ms < 2000, `exponent took ${Math.round(ms)} ms`);
});

test('a step\'s key keeps the env that chooses its work, by name; its fallback, like jobs, does not (#69)', () => {
  const m = (v) => shapes(`bash tools/build.sh && CART_SPEED_MEASURE=${v} OUT=o/m npx playwright test -c tests/e2e cart-speed-measure.spec.ts --workers=1`);
  assert.equal(m('books').shape, 'bash tools/build.sh + CART_SPEED_MEASURE=books OUT=o/m playwright cart-speed-measure.spec.ts w=1');
  assert.notEqual(m('books').shape, m('shoes').shape);
  assert.equal(m('books').fallback, 'bash tools/build.sh + playwright files=1 w=1');
  assert.equal(m('books').fallback, m('shoes').fallback);
  assert.equal(shapes('OUT=o/m A=1 npx vp test x').shape, 'A=1 OUT=o/m npx vp test x'); // by name, however written
  assert.equal(shapes('ONLY=$X npx vp test x').shape, 'ONLY=$ npx vp test x'); // the shell's value: its name only
  assert.equal(shapes('ONLY="a b" npx vp test x').shape, 'ONLY=a_b npx vp test x');
  assert.equal(shapes('APP_E2E_WORKERS=$W npx vp test x').shape, 'npx vp test x'); // a workers setting is never env
  assert.equal(toolOf('A=playwright npx vp test x'), 'npx vp test'); // its env is not its tool
});

// A trace shows no env (xtrace prints each assignment on its own line): its steps' times go to its
// command's steps by order, by their keys without env. Two measures in one job are two steps.
test('estimator: traced times, keyed with no env, count for the step of their command they ran as; another env is another step (#69)', () => {
  const build = 'bash tools/build.sh';
  const m = (v) => `CART_SPEED_MEASURE=${v} npx playwright test cart-speed-measure.spec.ts --workers=1`;
  const bare = 'playwright cart-speed-measure.spec.ts w=1';
  let id = 0;
  const run = (cmd, list) => { id++; return list.map(([key, ms]) => ({ job: id, attempt: 1, cmd, machine: 'tower', key, ms, exit: 0, n: 1 })); };
  const stepRows = [1, 2, 3].flatMap(() => run(`${build} && ${m('a')} && ${m('b')}`, [[build, MIN], [bare, 2 * MIN], [bare, 7 * MIN]]));
  const e = makeEstimator([], {}, stepRows);
  const d = (v) => e.duration(job({ cmd: `${build} && ${m(v)}`, kind: 'measure', minutes: 30 }), 'tower');
  assert.deepEqual(d('a'), { ms: 3 * MIN, p90: 3 * MIN, source: 'steps, recorded', runs: 3 });
  assert.equal(d('b').ms, 8 * MIN);
  assert.equal(d('c').source, 'estimate'); // an env none ran with: no price
});

// #308, job 976 (15 Dec): submitted before #69 went live, so its stored shape had no env; every history
// row is keyed again from its command, so none had that key, and it was planned at its estimate (68 min)
// while its own shape's run priced it at ~6 h.
test('estimator: a job is keyed from its command, not the shape stored at its submit: a key rule change moves queued jobs too (#308)', () => {
  const cmd = 'bash tools/build.sh && CART_SPEED_MEASURE=a npx playwright test cart-speed-measure.spec.ts --workers=1';
  const rows = Array.from({ length: 5 }, () => ({ ...shapes(cmd), cmd, kind: 'measure', machine: 'tower', ms: 50 * MIN, peak: 9, idle_ms: 20 * MIN, recorded: true }));
  const e = makeEstimator(rows);
  const now = job({ cmd, kind: 'measure', minutes: 20, cores: 4 });
  // As an older rule stored it: no env in its shape, and (as before #110) no file count in its fallback.
  const then = { ...now, shape: 'bash tools/build.sh + playwright cart-speed-measure.spec.ts w=1', fallback: 'bash tools/build.sh + playwright w=1' };
  assert.deepEqual(e.duration(then, 'tower'), { ms: 50 * MIN, p90: 50 * MIN, source: 'history, recorded', runs: 5 });
  assert.deepEqual(e.duration(then, 'tower'), e.duration(now, 'tower'));
  assert.deepEqual([e.cores({ ...then, cores: 12 }), e.coresFrom({ ...then, cores: 12 })], [9, 'history, recorded']); // under its ask (#396)
  assert.equal(e.idleWindow(then), 40 * MIN);
  // A job with no command (a hold) keeps the keys it has.
  const hold = { ...then, cmd: null };
  assert.equal(e.duration(hold, 'tower').source, 'estimate');
});

// #963 (15 Dec): stated 45 min, planned 11. Its measure step had no runs of its own key on pc, only 2 old
// runs on the Mac (another selection: its env was not in the key), scaled. 2 runs elsewhere are another
// job's guess, not the job's history: the submitter's minutes stand (14 Dec).
test('estimator: a stated job\'s steps beat its minutes only on real history: 2 runs of each here, or 3 where it is scaled from (#69)', () => {
  const build = 'bash tools/build.sh';
  const pw = 'npx playwright test -c tests/e2e cart-speed-measure.spec.ts --workers=1';
  const row = (cmd, m, ms) => ({ ...shapes(cmd), kind: 'measure', machine: m, ms, recorded: false });
  const runs = (n, m, ms) => Array.from({ length: n }, () => row(pw, m, ms));
  const builds = Array.from({ length: 3 }, () => row(build, 'tower', 5 * MIN));
  const cmd = `${build} > o/b.log 2>&1 || exit 1; ${pw}`;
  const stated = job({ cmd, kind: 'measure', minutes: 45, cores: 4 });
  const est = (...more) => makeEstimator([...builds, ...more.flat()]).duration(stated, 'tower');
  const thin = { ms: 45 * MIN, p90: 45 * MIN, source: 'estimate, steps too thin', runs: 0 };
  assert.deepEqual(est(runs(2, 'mac', 4 * MIN)), thin); // 963's
  assert.deepEqual(est(runs(1, 'tower', 4 * MIN)), thin);
  assert.deepEqual(est(runs(1, 'tower', MIN), runs(2, 'mac', 4 * MIN)), thin); // here and elsewhere never add up
  assert.deepEqual(est(runs(2, 'tower', 4 * MIN)), { ms: 9 * MIN, p90: 9 * MIN, source: 'steps, old', runs: 2 });
  assert.deepEqual(est(runs(3, 'mac', 4 * MIN)), { ms: 9 * MIN, p90: 9 * MIN, source: 'steps, old', runs: 3 });
  assert.deepEqual(est(runs(1, 'tower', MIN), runs(3, 'mac', 4 * MIN)), { ms: 9 * MIN, p90: 9 * MIN, source: 'steps, old', runs: 3 }); // the 3, scaled
  assert.equal(makeEstimator(builds).duration(stated, 'tower').source, 'estimate'); // no price at all: no "thin"
  // A job with no estimate keeps any price: one run is better than the kind's default.
  const unstated = job({ cmd, kind: 'measure' });
  assert.deepEqual(makeEstimator([...builds, ...runs(1, 'mac', 4 * MIN)]).duration(unstated, 'tower'), { ms: 9 * MIN, p90: 9 * MIN, source: 'steps, old', runs: 1 });
});

// #148, job 381 (14 Dec): stated 40 min; its own shape had no runs, but its family's fallback had one
// of 126399 ms, and that was planned (it showed "26 min of ~2 min"). Like jobs are not the job's own
// history: only its shape's runs, or the sum of its steps' own runs, beat the submitter's estimate
// (#66). Like jobs (the family's fallback, a step's fallback) stand in only for a job with no estimate.
const W148 = ' --workers=$APP_E2E_WORKERS';
// A like job of 381's: since #150 a repeated run's like jobs are repeated runs too (r=2-5).
const seen148 = 'bash tools/build.sh && npx playwright test a.spec.ts:3 b.spec.ts --repeat-each=3' + W148;
const j381 = 'bash tools/build.sh && npx playwright test -c tests/e2e cart-total.spec.ts:397 search-list.spec.ts:1333 search-list.spec.ts:1580 --repeat-each=2' + W148;
const like381 = Array.from({ length: 5 }, () => ({ ...shapes(seen148), kind: 'spec', machine: 'mac', ms: 126_399, peak: 8, recorded: true }));
const stated381 = () => job({ cmd: j381, kind: 'spec', minutes: 40, cores: 4 });
test('estimator: a fallback family\'s history never overrides the submitter\'s minutes (#148)', () => {
  assert.equal(shapes(seen148).fallback, shapes(j381).fallback);
  assert.deepEqual(makeEstimator(like381).duration(stated381(), 'mac'), { ms: 40 * MIN, p90: 40 * MIN, source: 'estimate', runs: 0 });
});
test('estimator: a fallback family\'s peaks never override the submitter\'s cores (#148)', () => {
  const e = makeEstimator(like381);
  assert.deepEqual([e.cores(stated381()), e.coresFrom(stated381())], [4, 'estimate']);
});
// A step priced only by its fallback is like jobs too. Its runs are repeated (#150), so 381's step
// shares their fallback, as without the stated() guard they would price it.
test('estimator: steps priced by a step\'s fallback never override the submitter\'s minutes (#148)', () => {
  const runs = (cmd, kind) => Array.from({ length: 3 }, () => ({ ...shapes(cmd), kind, machine: 'mac', ms: MIN, recorded: true }));
  const step = 'npx playwright test x.spec.ts:1 y.spec.ts --repeat-each=3' + W148;
  assert.equal(shapes(step).fallback, shapes(j381).fallback.split(' + ')[1]);
  const e = makeEstimator([...like381, ...runs('bash tools/build.sh', 'build'), ...runs(step, 'spec')]);
  assert.equal(e.duration(stated381(), 'mac').source, 'estimate');
});
// With no estimate (a job from before #66), like jobs still stand in.
test('estimator: a job with no estimate is still priced like jobs (#148)', () => {
  const e = makeEstimator(like381);
  const none = job({ cmd: j381, kind: 'spec' });
  assert.deepEqual([e.duration(none, 'mac').ms, e.duration(none, 'mac').source], [126_399, 'history, like jobs, recorded']);
  assert.deepEqual([e.cores(none), e.coresFrom(none)], [8, 'history, like jobs, recorded']);
});

// #154 item 2: one rule says whether the submitter estimated (either value), for time and cores alike.
// A job that gave one value only (from before #66) is priced like an estimated one: the value it lacks
// comes from its kind's default, never from like jobs.
test('estimator: a job with minutes only takes its cores from its kind, not from like jobs (#154)', () => {
  const e = makeEstimator(like381);
  const j = job({ cmd: j381, kind: 'check', minutes: 40 });
  assert.notEqual(e.kindCost('check'), 8); // like jobs' peaks would give 8
  assert.deepEqual([e.cores(j), e.coresFrom(j)], [e.kindCost('check'), 'kind']);
});
test('estimator: a job with cores only takes its time from its kind\'s default, not from like jobs (#154)', () => {
  const e = makeEstimator(like381);
  const d = e.duration(job({ cmd: j381, kind: 'spec', cores: 4 }), 'mac');
  assert.equal(d.source, 'default', JSON.stringify(d));
});

test('estimator: median shown, p90 planned, the last 15 runs only; history beats the estimate however wide its spread (#66)', () => {
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push({ shape: 'npx vp test', machine: 'tower', ms: 1000 * MIN });
  for (const m of [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2]) rows.push({ shape: 'npx vp test', machine: 'tower', ms: m * MIN });
  const e = makeEstimator(rows);
  const d = e.duration(job(), 'tower');
  assert.deepEqual([d.ms, d.p90], [MIN, 2 * MIN]);
  const wide = makeEstimator([1, 1, 1, 10, 10].map((m) => ({ shape: 'npx vp test', machine: 'tower', ms: m * MIN })));
  assert.equal(wide.duration(job(), 'tower').source, 'history, old');
  assert.deepEqual(wide.duration(job({ minutes: 3 }), 'tower'), { ms: MIN, p90: 10 * MIN, source: 'history, old', runs: 5 });
});

test('estimator: the planned end is one at least 90 % of the runs were done by, with few runs too', () => {
  const p90 = (...mins) => makeEstimator(mins.map((m) => ({ shape: 'npx vp test', machine: 'tower', ms: m * MIN }))).duration(job(), 'tower').p90 / MIN;
  assert.equal(p90(5), 5);
  assert.equal(p90(2, 9), 9); // not the shorter of two
  assert.equal(p90(2, 3, 9), 9); // not the middle of three
  assert.equal(p90(1, 2, 3, 4, 5, 6, 7, 8, 9, 60), 9); // one of ten may be later
  assert.equal(p90(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 60), 14); // 13 of 15 is only 87 %
});

test('estimator: a key with 3 fully recorded runs on a machine is priced from those alone; with fewer, from all; the source says which (#69)', () => {
  const old = Array.from({ length: 10 }, () => ({ shape: 'npx vp test', machine: 'tower', ms: 10 * MIN, peak: 8 }));
  const rec = (n, ms, peak) => Array.from({ length: n }, () => ({ shape: 'npx vp test', machine: 'tower', ms, peak, recorded: true }));
  let e = makeEstimator([...old, ...rec(2, 2 * MIN, 2)]);
  assert.deepEqual(e.duration(job(), 'tower'), { ms: 10 * MIN, p90: 10 * MIN, source: 'history, old', runs: 12 });
  e = makeEstimator([...old, ...rec(3, 2 * MIN, 2)]);
  assert.deepEqual(e.duration(job(), 'tower'), { ms: 2 * MIN, p90: 2 * MIN, source: 'history, recorded', runs: 3 });
  assert.equal(e.duration(job(), 'pad').source, 'scaled, recorded'); // the other machine's set, the same rule
  // Only recorded rows, but fewer than 3: all of them, and all recorded.
  assert.equal(makeEstimator(rec(1, 2 * MIN, 2)).duration(job(), 'tower').source, 'history, recorded');
  // Cores: from 5 recorded peaks alone; with fewer, from all. Peaks of 5, over the kind's seed of 4,
  // so the shape's own figure shows (#268: a history size is at least its kind's cost).
  e = makeEstimator([...old, ...rec(4, 2 * MIN, 5)]);
  assert.deepEqual([e.cores(job()), e.coresFrom(job())], [8, 'history, old']);
  e = makeEstimator([...old, ...rec(5, 2 * MIN, 5)]);
  assert.deepEqual([e.cores(job()), e.coresFrom(job())], [5, 'history, recorded']);
});

test('estimator: a family with no history of its own is the sum of its steps\' when each step has some (#69)', () => {
  const rows = [];
  const add = (cmd, ...ss) => { for (const s of ss) rows.push({ ...shapes(cmd), kind: 'unit', machine: 'tower', ms: s * 1000, recorded: true }); };
  add('npx vp check', 10, 20, 30, 40, 100); // median 30 s, p90 100 s: 4 of 5 is only 80 %
  add('npx vp test src/a', 90, 90, 90);
  const e = makeEstimator(rows, { tower: 1, pad: 2 });
  // The medians add up, and so do the p90s.
  assert.deepEqual(e.duration(job({ cmd: 'npx vp check && npx vp test src/a' }), 'tower'), { ms: 120_000, p90: 190_000, source: 'steps, recorded', runs: 3 });
  assert.equal(e.duration(job({ cmd: 'npx vp check && npx vp test src/a' }), 'pad').ms, 240_000); // each step scaled
  // A step by its fallback: src/b has no runs, but one-file runs do.
  assert.equal(e.duration(job({ cmd: 'npx vp check && npx vp test src/b' }), 'tower').ms, 120_000);
  // A step with no history at all: the estimate.
  assert.equal(e.duration(job({ cmd: 'npx vp check && npm run build', minutes: 7 }), 'tower').source, 'estimate');
});

test('estimator: a key run only elsewhere is scaled by its tool\'s learned speed on the two machines, else all keys\', else the config (#69)', () => {
  const rows = [];
  const add = (cmd, machine, s) => { for (let i = 0; i < 3; i++) rows.push({ ...shapes(cmd), kind: 'unit', machine, ms: s * 1000, recorded: true }); };
  // Three vp test keys on both: the pad takes 2x (the config says 3x).
  for (const p of ['src/a', 'src/b', 'src/c']) { add(`npx vp test ${p}`, 'tower', 60); add(`npx vp test ${p}`, 'pad', 120); }
  add('npx vp test src/d', 'tower', 60);
  // Two dotnet keys on both, the pad 5x: too few for dotnet's own speed.
  for (const p of ['tests/A', 'tests/B']) { add(`dotnet test ${p}`, 'tower', 100); add(`dotnet test ${p}`, 'pad', 500); }
  add('dotnet test tests/C', 'tower', 100);
  // Three npm run keys on both, the pad 4x: they tip the median of every key both ran to 4.
  for (const s of ['x', 'y', 'z']) { add(`npm run ${s}`, 'tower', 10); add(`npm run ${s}`, 'pad', 40); }
  const e = makeEstimator(rows, { tower: 1, pad: 3, mac: 2 });
  assert.equal(e.duration(job({ cmd: 'npx vp test src/d' }), 'pad').ms, 120_000); // vp test's own 2x
  // dotnet: the pad's speed from every key both ran (2, 2, 2, 4, 4, 4, 5, 5: the median 4).
  assert.equal(e.duration(job({ cmd: 'dotnet test tests/C' }), 'pad').ms, 400_000);
  // The other way round, the inverse: tower = pad / 2.
  rows.push(...Array.from({ length: 3 }, () => ({ ...shapes('npx vp test src/e'), kind: 'unit', machine: 'pad', ms: 120_000, recorded: true })));
  assert.equal(makeEstimator(rows, { tower: 1, pad: 3 }).duration(job({ cmd: 'npx vp test src/e' }), 'tower').ms, 60_000);
  // A machine that shares no key: the config's speeds (mac 2 against tower 1).
  assert.equal(e.duration(job({ cmd: 'npx vp test src/d' }), 'mac').ms, 120_000);
  assert.equal(toolOf('npx vp test src/a + bash tools/x.sh + dotnet build x.slnx -c Release + npx playwright test a.spec.ts'), 'npx vp test + bash tools/x.sh + dotnet build + playwright');
});

test('cores: p90 of the shape\'s peaks from 5 runs, else the estimate, else (a hold) the kind\'s cost; 1..12; CI 6', () => {
  const peak = (cmd, ps, kind = 'unit') => ps.map((p) => ({ ...shapes(cmd), kind, machine: 'tower', ms: 1, peak: p }));
  const e = makeEstimator([...peak('npx vp test', [3, 4, 5, 6, 7, 8, 9, 10, 11, 2]), ...peak('x b c', [9, 9, 9], 'build')]);
  assert.equal(e.cores(job()), 10); // sorted 2..11, index floor(0.9 × 9) = 8
  assert.equal(e.cores(job({ cmd: 'y y y', cores: 2 })), 2);
  assert.equal(e.cores(job({ cmd: 'y y y', kind: 'build' })), 9); // the kind's learned cost
  assert.equal(e.cores(job({ cmd: 'y y y', kind: 'mobile' })), 8); // the kind's seed
  assert.equal(e.cores(job({ cmd: 'y y y', cores: 40 })), 12);
  assert.equal(e.cores(job({ kind: 'ci', cores: 20 })), 6);
  // A CI hold is never learned.
  assert.equal(makeEstimator(peak('ci-job-hold a b', [1, 1, 1, 1, 1], 'ci')).kindCost('ci'), 6);
});

test('held: the 5-minute rule, never for a CI hold or an exclusive job', () => {
  const s = (ago, cores) => ({ at: NOW - ago * MIN, cores });
  const j = (o = {}) => ({ kind: 'spec', started: NOW - 20 * MIN, ...o });
  assert.equal(held(j({ started: NOW - 4 * MIN }), 12, [s(1, 1)], NOW), 12);
  assert.equal(held(j(), 12, [s(10, 11), s(4, 1.2), s(1, 2.5)], NOW), 5);
  assert.equal(held(j(), 4, [s(1, 9)], NOW), 4);
  assert.equal(held(j(), 12, [], NOW), 12);
  assert.equal(held(j({ kind: 'ci' }), 6, [s(1, 0)], NOW), 6);
  assert.equal(held(j({ exclusive: true }), 30, [s(1, 0)], NOW), 30);
});

test('port blocks and running ends', () => {
  assert.equal(portBase([]), 20000);
  assert.equal(portBase([20000, 20200]), 20100);
  assert.equal(runningEnd(NOW - 5 * MIN, 10 * MIN, NOW), NOW + 5 * MIN);
  assert.equal(runningEnd(NOW - 10 * MIN - 20_000, 10 * MIN, NOW), NOW + MIN);
  // Past its estimate, a job is expected to need as long again as it has overrun so far (#105).
  assert.equal(runningEnd(NOW - 30 * MIN, 10 * MIN, NOW), NOW + 20 * MIN);
});

test('a job far past its estimate is not planned to end now: a high job goes to the free machine before normal jobs fill it (#105)', () => {
  // #250: estimated 2 min from history, running 44 min on the mac, which it fills.
  const mac = machine({ name: 'mac', budget: 8, running: [run({ cores: 8, browser: true, end: runningEnd(NOW - 44 * MIN, 2 * MIN, NOW) })] });
  const laptop = machine({ name: 'laptop', budget: 30 });
  const normals = [1, 2, 3, 4].map(() => job({ kind: 'spec', needs: ['browser'], cores: 8, minutes: 10, submitted: NOW - 30 * MIN }));
  const gate = job({ kind: 'gate', priority: 'high', needs: ['browser', 'dotnet'], cores: 8, minutes: 10 });
  // The gate runs a little faster on the mac, so only a believed end of "in 1 min" sends it there.
  const { placed } = plan([...normals, gate], [mac, laptop], fixed({ laptop: 1.2 }), NOW);
  const g = placed.find((p) => p.id === gate.id);
  assert.equal(g.machine, 'laptop');
  assert.equal(g.start, NOW);
});

test('eligible: pin, os, needs; a job with no repo (a CI hold) too', () => {
  const mac = machine({ name: 'mac', os: 'mac', needs: ['browser', 'xcode'] });
  assert.ok(eligible(job(), mac));
  assert.ok(!eligible(job({ pin: 'tower' }), mac));
  assert.ok(!eligible(job({ os: 'linux' }), mac));
  assert.ok(!eligible(job({ needs: ['gh-push'] }), mac));
  assert.ok(eligible(job({ os: 'mac', needs: ['xcode'] }), mac));
  assert.ok(eligible(job({ repo: null, pin: 'mac' }), mac));
});

test('finish first: a slower free machine takes it only when it still ends sooner', () => {
  const lap = machine({ budget: 8, running: [run({ cores: 8, end: NOW + 30 * MIN })] });
  const idea = machine({ name: 'pad', budget: 4 });
  const est = fixed({ pad: 3 });
  let p = plan([job({ minutes: 10 })], [lap, idea], est, NOW).placed[0];
  assert.deepEqual([p.machine, p.start], ['pad', NOW]); // 30 there now against 40 on the tower
  p = plan([job({ minutes: 15 })], [lap, idea], est, NOW).placed[0];
  assert.deepEqual([p.machine, p.start], ['pad', NOW]); // 45 against 45: the earlier start
  p = plan([job({ minutes: 20 })], [lap, idea], est, NOW).placed[0];
  assert.deepEqual([p.machine, p.start], ['tower', NOW + 30 * MIN]); // 60 against 50: it waits
});

test('a job with one possible machine is not pushed back by one that can run elsewhere (#72)', () => {
  // Both busy: the Mac frees in 1 min, the tower in 8. A (any OS, 90 min) ends first on the Mac
  // (91 against 98), but there it would hold B (Mac only, 10 min) back 90 min: A takes the tower.
  const tower = machine({ budget: 8, running: [run({ cores: 8, end: NOW + 8 * MIN })] });
  const mac = machine({ name: 'mac', os: 'mac', budget: 8, running: [run({ cores: 8, end: NOW + MIN })] });
  const a = job({ minutes: 90, cores: 8 });
  const b = job({ minutes: 10, cores: 8, os: 'mac', submitted: NOW + 1 });
  const { placed } = plan([a, b], [tower, mac], fixed(), NOW);
  const [pa, pb] = [a, b].map((j) => placed.find((p) => p.id === j.id));
  assert.deepEqual([pa.machine, pa.start, pa.end], ['tower', NOW + 8 * MIN, NOW + 98 * MIN]);
  assert.deepEqual([pb.machine, pb.start, pb.end], ['mac', NOW + MIN, NOW + 11 * MIN]);
  // Alone, A still goes where it ends first; and a delay smaller than what A would lose elsewhere
  // does not move it: a 10-min B behind a 2-min A stays behind it.
  assert.equal(plan([a], [tower, mac], fixed(), NOW).placed[0].machine, 'mac');
  const short = job({ minutes: 2, cores: 8 });
  const p2 = plan([short, b], [tower, mac], fixed(), NOW).placed;
  assert.deepEqual(p2.map((p) => [p.id, p.machine, p.start]), [[short.id, 'mac', NOW + MIN], [b.id, 'mac', NOW + 3 * MIN]]);
  // Only jobs with one possible machine count: a later C that can run anywhere does not move A.
  const roomy = machine({ budget: 16, running: [run({ cores: 16, end: NOW + 8 * MIN })] });
  const c = job({ minutes: 10, cores: 8, submitted: NOW + 2 });
  const p3 = plan([a, c], [mac, roomy], fixed(), NOW).placed;
  assert.deepEqual(p3.map((p) => [p.id, p.machine, p.start]), [[a.id, 'mac', NOW + MIN], [c.id, 'tower', NOW + 8 * MIN]]);
  // Nor does a follower of A: it waits for A wherever A runs.
  const f = job({ minutes: 10, cores: 8, os: 'mac', after: a.id, submitted: NOW + 3 });
  const p4 = plan([a, f], [tower, mac], fixed(), NOW).placed;
  assert.deepEqual(p4.map((p) => [p.id, p.machine, p.start]), [[a.id, 'mac', NOW + MIN], [f.id, 'mac', NOW + 91 * MIN]]);
});

test('a job is not kept off a machine for a later one of a lower priority (#451)', () => {
  // The Mac frees in 1 min, the tower in 8. A (any OS, 10 min) ends first on the Mac, but there it holds B
  // (Mac only, 10 min) back 10 min. Of one priority: A takes the tower (#72). A is high, B normal: A takes the Mac.
  const tower = machine({ budget: 8, running: [run({ cores: 8, end: NOW + 8 * MIN })] });
  const mac = machine({ name: 'mac', os: 'mac', budget: 8, running: [run({ cores: 8, end: NOW + MIN })] });
  const on = (a, b) => {
    const [ja, jb] = [job({ minutes: 10, cores: 8, priority: a }), job({ minutes: 10, cores: 8, os: 'mac', priority: b, submitted: NOW + 1 })];
    return plan([ja, jb], [tower, mac], fixed(), NOW).placed.find((p) => p.id === ja.id).machine;
  };
  assert.equal(on('normal', 'normal'), 'tower');
  assert.equal(on('high', 'high'), 'tower');
  assert.equal(on('high', 'normal'), 'mac');
  assert.equal(on('top', 'high'), 'mac');
  assert.equal(on('normal', 'background'), 'mac');
});

test('the plan uses p90 for its places and shows the median', () => {
  const est = { duration: () => ({ ms: 5 * MIN, p90: 9 * MIN, source: 'history', runs: 15 }), cores: () => 4 };
  const p = plan([job()], [machine()], est, NOW).placed[0];
  assert.deepEqual([p.end, p.shownEnd], [NOW + 9 * MIN, NOW + 5 * MIN]);
});

test('bigger takes smaller: a small job goes to the fast machine', () => {
  const p = plan([job({ minutes: 2, cores: 1 })], [machine({ name: 'pad', budget: 4 }), machine()], fixed({ pad: 3 }), NOW).placed[0];
  assert.equal(p.machine, 'tower');
});

test('conservative backfill: small jobs fill the gap, a big one is never pushed back', () => {
  const lap = machine({ running: [run({ cores: 26, end: NOW + 20 * MIN })] });
  const big = job({ cores: 12, minutes: 10, submitted: NOW });
  const small = [1, 2, 3].map((i) => job({ lane: 'l' + i, cores: 2, minutes: 5, submitted: NOW + i }));
  const { placed } = plan([big, ...small], [lap], fixed(), NOW);
  const at = Object.fromEntries(placed.map((p) => [p.id, p.start]));
  assert.equal(at[big.id], NOW + 20 * MIN);
  assert.equal(at[small[0].id], NOW);
  assert.equal(at[small[1].id], NOW);
  assert.ok(at[small[2].id] >= NOW + 5 * MIN);
  const all = [{ start: NOW, end: NOW + 20 * MIN, cores: 26 }, ...placed];
  for (const t of all.map((r) => r.start)) assert.ok(all.filter((r) => r.start <= t && r.end > t).reduce((s, r) => s + r.cores, 0) <= 30);
});

test('nobody starves: a stream of small jobs never moves the big one', () => {
  const lap = machine({ budget: 8, running: [run({ cores: 4, end: NOW + 5 * MIN })] });
  const big = job({ cores: 8, minutes: 10, submitted: NOW });
  const smalls = Array.from({ length: 20 }, (_, i) => job({ lane: 's' + i, cores: 4, minutes: 5, submitted: NOW + 1 + i }));
  assert.equal(plan([big, ...smalls], [lap], fixed(), NOW).placed.find((p) => p.id === big.id).start, NOW + 5 * MIN);
});

test('only the first 50 are planned; the rest wait and say so', () => {
  const many = Array.from({ length: PLAN_FIRST + 3 }, (_, i) => job({ lane: 'm' + i }));
  const { placed, unplaced } = plan(many, [machine()], fixed(), NOW);
  assert.equal(placed.length, PLAN_FIRST);
  assert.equal(unplaced.length, 3);
  assert.match(unplaced[0].reason, /first 50/);
});

test('the real load gate decides only a start now', () => {
  const p = plan([job({ cores: 4 })], [machine({ loadMax: 30, busy: 28 })], fixed(), NOW).placed[0];
  assert.equal(p.start, NOW + MIN);
  const two = plan([job({ cores: 6, lane: 'a' }), job({ cores: 6, lane: 'b' })], [machine({ loadMax: 30, busy: 20 })], fixed(), NOW).placed;
  assert.equal(two.filter((x) => x.start === NOW).length, 1);
});

test('exclusive: the whole budget, only on a nearly idle machine with nothing else', () => {
  const ex = job({ kind: 'measure', exclusive: true, pin: 'tower' });
  let p = plan([ex], [machine({ busy: 3, loadMax: 30 })], fixed(), NOW).placed[0];
  assert.deepEqual([p.start, p.cores], [NOW, 30]);
  assert.ok(plan([ex], [machine({ busy: 6, loadMax: 30 })], fixed(), NOW).placed[0].start > NOW);
  p = plan([ex], [machine({ running: [run({ cores: 1, end: NOW + 3 * MIN })] })], fixed(), NOW).placed[0];
  assert.equal(p.start, NOW + 3 * MIN);
});

// #46: a whole machine, placed by its needs; the machine drains for it, and then nothing else starts
// there until it ends: not a backfill that would delay it (#385: one that would not may), not an overbook beside it, not a CI hold.
test('exclusive: placed by its needs, no pin; its machine takes nothing that would delay it from the moment it is placed there', () => {
  const lap = machine({ running: [run({ cores: 4, end: NOW + 10 * MIN })] });
  const mac = machine({ name: 'mac', budget: 8, needs: ['xcode'] });
  const ex = job({ kind: 'measure', exclusive: true, needs: ['dotnet'], minutes: 20 });
  const small = job({ lane: 'x', minutes: 11, cores: 2 }); // would fit beside the running job, now, but end after it
  const { placed } = plan([ex, small], [lap], fixed(), NOW);
  const at = Object.fromEntries(placed.map((p) => [p.id, p]));
  assert.deepEqual([at[ex.id].machine, at[ex.id].start, at[ex.id].cores], ['tower', NOW + 10 * MIN, 30]);
  assert.equal(at[small.id].start, at[ex.id].end); // no backfill in front of it
  // With a second machine the small one goes there now; the exclusive one still goes where its needs are.
  const two = Object.fromEntries(plan([ex, small], [lap, mac], fixed(), NOW).placed.map((p) => [p.id, p]));
  assert.deepEqual([two[ex.id].machine, two[small.id].machine, two[small.id].start], ['tower', 'mac', NOW]);
});

// #385: a drain is filled by jobs planned to end in it, up to a bound fixed when it began.
test('exclusive: while its machine drains, a job planned to end before it starts there; its start does not move (#385)', () => {
  const old = run({ cores: 4, end: NOW + 10 * MIN });
  const ex = job({ kind: 'measure', exclusive: true, minutes: 20 });
  const fits = job({ lane: 'x', minutes: 10, cores: 2, submitted: NOW + 1 });
  const late = job({ lane: 'y', minutes: 11, cores: 2, submitted: NOW + 2 });
  const { placed } = plan([ex, fits, late], [machine({ running: [old] })], fixed(), NOW);
  const at = Object.fromEntries(placed.map((p) => [p.id, p]));
  assert.deepEqual([at[ex.id].start, at[fits.id].start, at[late.id].start], [NOW + 10 * MIN, NOW, NOW + 30 * MIN]);
  // Both rows say it.
  assert.deepEqual(at[fits.id].fills, { id: ex.id, by: NOW + 10 * MIN, end: NOW + 10 * MIN });
  assert.deepEqual(at[ex.id].drain, { since: NOW, until: NOW + 10 * MIN });
  assert.deepEqual(at[ex.id].why.at(-1), { machine: 'tower', kind: 'drain', by: NOW + 10 * MIN, ids: [] });
  const again = plan([ex], [machine({ running: [old, run({ fills: { id: ex.id } })] })], fixed(), NOW).placed[0];
  assert.equal(again.why.at(-1).ids.length, 1);
  // Another exclusive job is no filler, and a machine with no drain fills nothing.
  const ex2 = job({ lane: 'z', kind: 'measure', exclusive: true, minutes: 1, submitted: NOW + 1 });
  assert.equal(plan([ex, ex2], [machine({ running: [old] })], fixed(), NOW).placed[1].start, NOW + 30 * MIN);
  assert.equal(plan([fits], [machine({ running: [old] })], fixed(), NOW).placed[0].fills, undefined);
  assert.equal(plan([ex, ex2], [machine({ running: [old] })], fixed(), NOW).placed[1].drain, undefined); // behind the first: no bound yet
});

test('exclusive: fillers never push its start on: the bound is the one its drain began with (#385)', () => {
  // The drain began with a run to +20. Minute by minute: a stream of 6-min fillers, one of them (#over) stuck.
  const t0 = NOW;
  const ex = job({ kind: 'measure', exclusive: true, minutes: 20, submitted: t0 });
  const real = new Map(); // id -> when it really ends
  let running = [run({ cores: 4, end: t0 + 20 * MIN })];
  real.set(running[0].id, t0 + 20 * MIN);
  const over = job({ lane: 'x', minutes: 6, cores: 2, submitted: t0 });
  let waiting = [ex, over];
  const starts = new Map();
  for (let t = t0; !starts.has(ex.id) && t < t0 + 90 * MIN; t += MIN) {
    waiting.push(job({ lane: 'y', minutes: 6, cores: 2, submitted: t })); // one more every minute
    running = running.filter((r) => real.get(r.id) > t).map((r) => (r.p90 ? { ...r, end: runningEnd(r.started, r.p90, t) } : r));
    const { placed } = plan(waiting, [machine({ running })], fixed(), t);
    const d = placed.find((p) => p.id === ex.id);
    if (d?.drain && !ex.drains) ex.drains = { tower: d.drain }; // what the server keeps
    if (d?.drain) assert.equal(!!d.why.find((w) => w.kind === 'drain').past, t >= t0 + 20 * MIN); // it says when its bound is past
    for (const p of placed.filter((x) => x.start === t)) {
      starts.set(p.id, t);
      waiting = waiting.filter((j) => j.id !== p.id);
      running.push(run({ id: p.id, cores: p.cores, started: t, p90: 6 * MIN, end: p.end, exclusive: p.id === ex.id }));
      real.set(p.id, t + (p.id === over.id ? 33 : 6) * MIN);
    }
  }
  assert.equal((starts.get(ex.id) - t0) / MIN, 33); // the one overrun's end, not a filler's after it
  const fillers = [...starts].filter(([id]) => id !== ex.id).map(([, t]) => (t - t0) / MIN);
  assert.ok(fillers.length > 10, 'the drain was filled');
  assert.equal(Math.max(...fillers), 14); // +14 and 6 min end at +20; none after, though the overrun ran on to +33
});

test('exclusive: while one runs, nothing else starts on its machine: no CI hold, no overbook', () => {
  const end = NOW + 30 * MIN;
  const lap = machine({ budget: 30, loadMax: 30, threads: 32, busy: 1, overbook: { after: 180, cores: 6 }, running: [run({ cores: 30, exclusive: true, end })] });
  const ci = job({ lane: 'ci', kind: 'ci', priority: 'top', pin: 'tower', cores: 6 });
  assert.equal(plan([ci], [lap], fixed(), NOW).placed[0].start, end);
  const head = job({ cores: 6, minutes: 10, submitted: NOW - 400_000 }); // overbook would start it now
  assert.equal(plan([head], [lap], fixed(), NOW).placed[0].start, end);
});

test('browser limit per machine', () => {
  const mac = machine({ name: 'mac', budget: 8, browserMax: 1 });
  const specs = [job({ kind: 'spec', needs: ['browser'], cores: 2 }), job({ lane: 'x', kind: 'spec', needs: ['browser'], cores: 2 })];
  const { placed } = plan([...specs, job({ lane: 'y', cores: 2 })], [mac], fixed(), NOW);
  assert.deepEqual(placed.map((p) => p.start), [NOW, NOW + 10 * MIN, NOW]);
});

// #125 (no hidden rules): a gate shares its machine like any job, within its
// cores and the browser limit; nothing is held back because of a job's kind.
test('a gate running on a machine with free cores: a waiting spec that fits is planned there now', () => {
  const lap = machine({ name: 'laptop', budget: 30, browserMax: 1, running: [run({ kind: 'gate', cores: 12, end: NOW + 15 * MIN })] });
  const spec = job({ kind: 'spec', needs: ['browser'], cores: 6, minutes: 5 });
  const measure = job({ lane: 'm', kind: 'measure', cores: 6, minutes: 5 });
  const { placed } = plan([spec, measure], [lap], fixed(), NOW);
  assert.deepEqual(placed.map((p) => [p.machine, p.start]), [['laptop', NOW], ['laptop', NOW]]);
  // A gate placed first does not push a spec behind it.
  const gate = job({ lane: 'release', kind: 'gate', priority: 'top', cores: 12, minutes: 15, needs: ['gh-push'] });
  const at = Object.fromEntries(plan([gate, spec], [machine({ needs: ['browser', 'gh-push'] })], fixed(), NOW).placed.map((p) => [p.id, p.start]));
  assert.deepEqual([at[gate.id], at[spec.id]], [NOW, NOW]);
});

// #13 rev 3.1 (S1): a gate starts once its cores fit, beside the running specs.
test('a gate does not wait for the running specs', () => {
  const lap = machine({ needs: ['browser', 'gh-push'], running: [run({ kind: 'spec', browser: true, end: NOW + 8 * MIN })] });
  const gate = job({ lane: 'release', kind: 'gate', priority: 'top', cores: 12, minutes: 15, needs: ['gh-push'] });
  assert.equal(plan([gate], [lap], fixed(), NOW).placed[0].start, NOW);
});

// #125: no rule keyed on a job's kind. Two gates in one repo never overlap because the submitter
// starts a batch only after the last one's exit (and land.sh refuses if main moved): not the planner.
test('two gates that fit on one machine\'s cores are both planned now', () => {
  const g = job({ lane: 'release', kind: 'gate', priority: 'top', cores: 12, minutes: 15, needs: ['gh-push'] });
  const g2 = job({ lane: 'release2', kind: 'gate', priority: 'top', cores: 12, minutes: 15, needs: ['gh-push'] });
  const { placed } = plan([g, g2], [machine({ needs: ['gh-push'] })], fixed(), NOW);
  assert.deepEqual(placed.map((p) => p.start), [NOW, NOW]);
  const lap = machine({ needs: ['gh-push'], running: [run({ kind: 'gate', cores: 12, end: NOW + 10 * MIN })] });
  assert.equal(plan([g], [lap], fixed(), NOW).placed[0].start, NOW);
  // Cores still decide: 12 + 12 + 12 > 30.
  assert.equal(plan([g, g2], [lap], fixed(), NOW).placed[1].start, NOW + 10 * MIN);
});

test('unplaced: no machine on can run it, and it blocks nothing', () => {
  const mac = job({ os: 'mac', submitted: NOW - 1 });
  const other = job({ lane: 'z' });
  const { placed, unplaced } = plan([mac, other], [machine()], fixed(), NOW);
  assert.equal(unplaced[0].reason, 'no machine that is on can run it (tower: is not mac)');
  assert.equal(placed[0].start, NOW);
});

test('cores are capped at the machine\'s budget', () => {
  const p = plan([job({ cores: 12 })], [machine({ name: 'pad', budget: 4 })], fixed(), NOW).placed[0];
  assert.deepEqual([p.cores, p.start], [4, NOW]);
});

test('pick: the first job the plan starts now on that machine; nothing for a machine that should wait', () => {
  const lap = machine({ budget: 8, running: [run({ cores: 8, end: NOW + 30 * MIN })] });
  const idea = machine({ name: 'pad', budget: 4 });
  const est = fixed({ pad: 3 });
  const long = job({ minutes: 20 });
  const short = job({ lane: 'z', minutes: 5 });
  assert.equal(pick([long, short], [lap, idea], est, NOW, 'pad').job.id, short.id);
  assert.equal(pick([long], [lap, idea], est, NOW, 'pad').job, null);
  assert.equal(pick([long], [lap, idea], est, NOW, 'tower').job, null);
});

test('real load never starves a big job: one blocked only by the load holds the later starts now', () => {
  // 10 threads busy outside the queue, plus 4-core jobs the queue runs: a 12-core job first in line.
  const busyOutside = 10;
  const big = job({ cores: 12, minutes: 10, submitted: NOW });
  // Their ends are staggered, so one ends every round and the load stays at 26 if one starts each round.
  let running = [1, 2, 3, 4].map((left) => ({ ...run({ cores: 4 }), left }));
  let queue = [big, ...Array.from({ length: 40 }, (_, i) => job({ lane: 's' + i, cores: 4, minutes: 5, submitted: NOW + 1 + i }))];
  let startedBig = -1;
  for (let round = 0; round < 20 && startedBig < 0; round++) {
    const m = machine({ loadMax: 30, busy: busyOutside + running.reduce((s, r) => s + r.cores, 0), running });
    const starting = plan(queue, [m], fixed(), NOW).placed.filter((p) => p.start === NOW).map((p) => p.id);
    if (starting.includes(big.id)) startedBig = round;
    queue = queue.filter((j) => !starting.includes(j.id));
    running = [...running.filter((r) => --r.left > 0), ...starting.map((id) => ({ ...run({ id, cores: 4 }), left: 4 }))];
  }
  assert.ok(startedBig >= 0, 'the 12-core job never started in 20 rounds');
});

test('the first-50 cap counts only jobs some machine that is on can run', () => {
  const macOnly = Array.from({ length: PLAN_FIRST + 5 }, (_, i) => job({ lane: 'mac' + i, os: 'mac', submitted: NOW - 100 + i }));
  const mine = job({ lane: 'z' });
  const { placed, unplaced } = plan([...macOnly, mine], [machine()], fixed(), NOW);
  assert.deepEqual(placed.map((p) => p.id), [mine.id]);
  assert.ok(unplaced.every((u) => u.reason === 'no machine that is on can run it (tower: is not mac)'));
});

test('a machine with no browserMax takes one browser job at a time', () => {
  const m = machine({ budget: 8 });
  delete m.browserMax;
  const specs = [job({ kind: 'spec', needs: ['browser'], cores: 2 }), job({ lane: 'x', kind: 'spec', needs: ['browser'], cores: 2 })];
  assert.deepEqual(plan(specs, [m], fixed(), NOW).placed.map((p) => p.start), [NOW, NOW + 10 * MIN]);
});

test('plan: gives the order it walked (the page shows that list, not one of its own)', () => {
  const a = job({ lane: 'a', submitted: NOW });
  const b = job({ lane: 'b', submitted: NOW + 1 });
  const m = machine({ running: [run({ lane: 'a' })] });
  const r = plan([a, b], [m], fixed(), NOW);
  assert.deepEqual(r.ordered.map((j) => j.id), [b.id, a.id]); // lane a's running job is a turn taken
});

// #13 R1: lane's long-wait rule (lane:200-226), from day one on the tower.
test('overbook: the first waiting job, after 180 s, starts now on the free cores, up to 6 over the budget', () => {
  const ob = (o = {}) => machine({ budget: 30, loadMax: 30, threads: 32, busy: 10, overbook: { after: 180, cores: 6 }, running: [run({ cores: 26, end: NOW + 30 * MIN })], ...o });
  const head = job({ cores: 12, minutes: 10, submitted: NOW - 181_000 });
  const next = job({ lane: 'x', cores: 12, minutes: 10, submitted: NOW - 300_000 + 1 });
  // 30 + 6 - 26 = 10 free: the head starts now on 10, capped there; the next one waits.
  let { placed } = plan([head, next], [ob()], fixed(), NOW);
  const at = Object.fromEntries(placed.map((p) => [p.id, p]));
  assert.deepEqual([at[head.id].start, at[head.id].cores, at[head.id].overbooked], [NOW, 10, true]);
  assert.ok(at[next.id].start > NOW);
  // Not before 180 s; not under 6 free; not with the machine half busy or more; never an exclusive job.
  const young = job({ cores: 12, submitted: NOW - 179_000 });
  assert.ok(plan([young], [ob()], fixed(), NOW).placed[0].start > NOW);
  assert.ok(plan([head], [ob({ running: [run({ cores: 31, end: NOW + 30 * MIN })] })], fixed(), NOW).placed[0].start > NOW);
  assert.ok(plan([head], [ob({ busy: 16 })], fixed(), NOW).placed[0].start > NOW);
  assert.ok(plan([job({ exclusive: true, cores: 12, submitted: NOW - 400_000 })], [ob()], fixed(), NOW).placed[0].start > NOW);
  // Never more than the idle threads (loadMax - busy): 15 idle at busy 15 leaves 10; loadMax 18 leaves 8.
  assert.equal(plan([head], [ob({ busy: 15 })], fixed(), NOW).placed[0].cores, 10);
  assert.equal(plan([head], [ob({ loadMax: 18 })], fixed(), NOW).placed[0].cores, 8);
  assert.equal(plan([head], [ob({ loadMax: 18, busy: 10.5 })], fixed(), NOW).placed[0].cores, 7); // 7.5 idle: whole cores (#22)
  // A machine with no overbook waits as before.
  assert.ok(plan([head], [ob({ overbook: null })], fixed(), NOW).placed[0].start > NOW);
  // A gate running there holds nothing back (#125): a spec overbooks beside it as beside any job.
  const spec = job({ kind: 'spec', cores: 6, submitted: NOW - 400_000 });
  assert.equal(plan([spec], [ob({ running: [run({ kind: 'gate', cores: 26, end: NOW + 30 * MIN })] })], fixed(), NOW).placed[0].start, NOW);
  // A gate too, beside a running gate: no kind-based rule in the overbook either.
  const gate = job({ lane: 'release', kind: 'gate', cores: 6, submitted: NOW - 400_000 });
  assert.equal(plan([gate], [ob({ running: [run({ kind: 'gate', cores: 26, end: NOW + 30 * MIN })] })], fixed(), NOW).placed[0].start, NOW);
});


// ---- job pairs (#47): --after <id> and --same-machine <id>
const at = (r, j) => r.placed.find((p) => p.id === j.id) ?? r.unplaced.find((p) => p.id === j.id);

test('pairs: a follower never starts before its first ends: placed after it, running, or not yet done', () => {
  const a = job();
  const f = job({ after: a.id, submitted: NOW + 1 });
  const r = plan([a, f], [machine()], fixed(), NOW);
  assert.equal(at(r, a).start, NOW);
  assert.equal(at(r, f).start, at(r, a).end); // room for both now, but it waits for its first
  const running = run({ end: NOW + 20 * MIN });
  const g = job({ after: running.id });
  assert.equal(at(plan([g], [machine({ running: [running] })], fixed(), NOW), g).start, NOW + 20 * MIN);
  assert.equal(at(plan([{ ...g, afterDone: true }], [machine({ running: [running] })], fixed(), NOW), g).start, NOW); // its first is done
  // Its first is nowhere: still waiting for room, or running on a machine that is not here.
  assert.equal(at(plan([job({ after: 9999 })], [machine()], fixed(), NOW), { id: nextId - 1 }).reason, 'waits for #9999');
});

test('pairs: a same-machine follower goes only to its first\'s machine; that machine away, it waits, saying for which', () => {
  const lap = machine();
  const pad = machine({ name: 'pad', budget: 4 });
  const f = job({ same: 9998, sameOn: 'pad' });
  assert.equal(at(plan([f], [lap, pad], fixed({ pad: 3 }), NOW), f).machine, 'pad'); // the tower would end first
  assert.deepEqual(at(plan([f], [lap], fixed(), NOW), f), { id: f.id, reason: 'waits for the pad', waitsFor: 'pad', why: [{ machine: 'pad', kind: 'away' }] });
  assert.deepEqual(at(plan([f], [lap, { ...pad, off: true }], fixed(), NOW), f), { id: f.id, reason: 'waits for the pad', waitsFor: 'pad', why: [{ machine: 'pad', kind: 'away' }] });
  // Its first still waits: the follower goes where this plan puts the first.
  const a = job();
  const g = job({ same: a.id, submitted: NOW + 1 });
  const r = plan([a, g], [lap, pad], fixed(), NOW);
  assert.deepEqual([at(r, a).machine, at(r, g).machine], ['tower', 'tower']);
});

test('pairs: a waiting first goes only where its same-machine followers can follow, down a chain', () => {
  const lap = machine();
  const mac = machine({ name: 'mac', os: 'mac', budget: 8, needs: ['browser', 'xcode'] });
  const a = job();
  const b = job({ same: a.id, submitted: NOW + 1 });
  const c = job({ same: b.id, needs: ['xcode'], submitted: NOW + 2 });
  const r = plan([a, b, c], [lap, mac], fixed({ mac: 3 }), NOW);
  assert.deepEqual([at(r, a).machine, at(r, b).machine, at(r, c).machine], ['mac', 'mac', 'mac']);
  const plain = job(); // no followers: the faster tower
  assert.equal(at(plan([plain], [lap, mac], fixed({ mac: 3 }), NOW), plain).machine, 'tower');
});

test('pairs: a follower is walked right after its first, so an earlier job of the same priority cannot take its place', () => {
  const first = run({ cores: 8, end: NOW + 10 * MIN });
  const lap = machine({ budget: 8, running: [first] });
  const x = job({ lane: 'z', cores: 8, submitted: NOW - 10 * MIN });
  const f = job({ cores: 8, after: first.id, same: first.id, sameOn: 'tower' });
  const r = plan([x, f], [lap], fixed(), NOW);
  assert.equal(at(r, f).start, NOW + 10 * MIN);
  assert.equal(at(r, x).start, NOW + 20 * MIN);
  assert.deepEqual(r.ordered.map((j) => j.id), [f.id, x.id]);
  // A waiting first: its follower comes next, before the other lanes' turns.
  const a = job({ lane: 'a', submitted: NOW });
  const y = job({ lane: 'b', submitted: NOW + 1 });
  const g = job({ lane: 'a', after: a.id, submitted: NOW + 2 });
  assert.deepEqual(plan([a, y, g], [machine()], fixed(), NOW).ordered.map((j) => j.id), [a.id, g.id, y.id]);
});

test('pairs: two exclusive jobs hold the machine across the pair, with no gap between them', () => {
  const a = job({ exclusive: true, max: 30 });
  const y = job({ lane: 'z', cores: 2, submitted: NOW + 1 });
  const f = job({ exclusive: true, max: 30, after: a.id, same: a.id, submitted: NOW + 2 });
  const r = plan([a, y, f], [machine()], fixed(), NOW);
  assert.equal(at(r, f).start, at(r, a).end);
  assert.ok(at(r, y).start >= at(r, f).end, JSON.stringify(r.placed));
});

test('pairs: a follower whose first has not ended is never overbooked to start now', () => {
  const first = run({ cores: 30, end: NOW + 10 * MIN });
  const lap = machine({ running: [first], overbook: { after: 180, cores: 6 }, threads: 32, busy: 0 });
  const f = job({ cores: 6, after: first.id, submitted: NOW - 10 * MIN });
  assert.equal(at(plan([f], [lap], fixed(), NOW), f).start, NOW + 10 * MIN);
});

test('pairs: a same-machine follower of a first that still waits never starts before it (review B1)', () => {
  const busy = run({ cores: 26, end: NOW + 30 * MIN });
  const lap = machine({ running: [busy] });
  const a = job({ cores: 8 });
  const f = job({ cores: 2, same: a.id, submitted: NOW + 1 });
  const r = plan([a, f], [lap], fixed(), NOW);
  assert.equal(at(r, a).start, NOW + 30 * MIN);
  assert.ok(at(r, f).start >= at(r, a).start, JSON.stringify(r.placed)); // room for it now, but its first is not there yet
  // After a job that ends sooner: still not before the one whose machine it shares.
  const soon = run({ cores: 2, end: NOW + 5 * MIN });
  const g = job({ cores: 2, same: a.id, after: soon.id, submitted: NOW + 2 });
  const r2 = plan([a, g], [machine({ running: [busy, soon] })], fixed(), NOW);
  assert.ok(at(r2, g).start >= at(r2, a).start, JSON.stringify(r2.placed));
  // Both still wait: it is walked after the later of the two, so neither is missing from the plan.
  const p = job({ submitted: NOW });
  const q = job({ submitted: NOW + 1 });
  const h = job({ same: p.id, after: q.id, submitted: NOW + 2 });
  const r3 = plan([p, q, h], [machine()], fixed(), NOW);
  assert.equal(at(r3, h).start, at(r3, q).end, JSON.stringify(r3));
  const h2 = job({ same: q.id, after: p.id, submitted: NOW + 3 });
  const r4 = plan([p, q, h2], [machine()], fixed(), NOW);
  assert.deepEqual([at(r4, h2).machine, at(r4, h2).start >= at(r4, q).start], ['tower', true], JSON.stringify(r4));
});

test('pairs: a follower of a job that no longer waits goes first only within its own priority (review S1)', () => {
  const first = run({ cores: 30, end: NOW + 10 * MIN });
  const lap = machine({ running: [first] });
  const x = job({ lane: 'z', cores: 30, priority: 'top', submitted: NOW });
  const f = job({ cores: 30, priority: 'background', after: first.id, same: first.id, sameOn: 'tower', submitted: NOW - 10 * MIN });
  const r = plan([x, f], [lap], fixed(), NOW);
  assert.deepEqual(r.ordered.map((j) => j.id), [x.id, f.id]);
  assert.equal(at(r, x).start, NOW + 10 * MIN);
  // Within its priority it still goes first.
  const y = job({ lane: 'z', cores: 30, priority: 'background', submitted: NOW - 20 * MIN });
  assert.deepEqual(plan([y, f], [lap], fixed(), NOW).ordered.map((j) => j.id), [f.id, y.id]);
});

test('pairs: a first that waits because of its follower says which follower (review S2)', () => {
  const a = job();
  const b = job({ same: a.id, submitted: NOW + 1 });
  const c = job({ same: b.id, needs: ['xcode'], submitted: NOW + 2 });
  const r = plan([a, b, c], [machine()], fixed(), NOW);
  assert.equal(at(r, a).reason, `no machine that is on can run it with its follower #${c.id}`);
  const alone = job({ needs: ['xcode'] });
  assert.equal(at(plan([alone], [machine()], fixed(), NOW), alone).reason, 'no machine that is on can run it (tower: has no xcode)');
});

test('lacks: what keeps a machine from a job, the one rule eligible() and the submit refusal share (review S3)', () => {
  const m = machine();
  assert.equal(lacks(job({ repo: 'any/repo' }), m), null); // any repo runs anywhere (#87)
  assert.equal(lacks(job({ os: 'mac' }), m), 'is not mac');
  assert.equal(lacks(job({ needs: ['browser', 'xcode'] }), m), 'has no xcode');
  assert.ok(!eligible(job({ needs: ['xcode'] }), m));
});

test('placement: a gpu job goes only to a machine with gpu, and waits, saying so, when none has it (#68)', () => {
  const e = makeEstimator([]);
  const gpu = job({ id: 1, needs: ['browser', 'gpu'], gpuPages: 1 }); // #339: with its pages, on a GPU with pages
  const ms = [machine({ name: 'tower' }), machine({ name: 'mac', needs: ['browser', 'dotnet', 'gpu'], gpuPages: 2 })];
  assert.deepEqual(plan([gpu], ms, e, 0).placed.map((x) => x.machine), ['mac']);
  const none = plan([gpu], [ms[0]], e, 0);
  assert.deepEqual(none.placed, []);
  assert.equal(none.unplaced[0].reason, 'no machine that is on can run it (tower: has no gpu)');
  const probe = job({ id: 2, pin: 'mac' }); // a setup proof whose machine is off: every other one says why not
  assert.equal(plan([probe], [ms[0], machine({ name: 'mac', off: true })], e, 0).unplaced[0].reason, 'no machine that is on can run it (tower: not its machine; mac: off)');
});

// #123: why a waiting job does not start now, per machine that could run it, from the same test
// that places it (blockers()); [] for a job that starts now. Times are exact.
const whyOf = (r, j) => (r.placed.find((p) => p.id === j.id) ?? r.unplaced.find((p) => p.id === j.id)).why;

// #175: each machine's reasons carry the cores the job would take there (its "why not elsewhere" row).
test('why: [] when it starts now; the cores it needs and the machine has free, until the first running job ends', () => {
  const lap = machine({ budget: 8, running: [run({ cores: 4, end: NOW + 3 * MIN }), run({ cores: 2, end: NOW + 9 * MIN })] });
  const big = job({ cores: 6 });
  const r = plan([big], [lap], fixed(), NOW);
  assert.equal(r.placed[0].start, NOW + 3 * MIN);
  assert.deepEqual(whyOf(r, big), [{ machine: 'tower', cores: 6, kind: 'cores', needs: 6, free: 2, until: NOW + 3 * MIN }]);
  const small = job({ cores: 2 });
  assert.deepEqual(whyOf(plan([small], [lap], fixed(), NOW), small), []);
});

test('why: a machine\'s browser limit, with how many run and until the first of them ends', () => {
  // A unit ends sooner, but only the browser job's end frees a browser place.
  const mac = machine({ name: 'mac', budget: 8, browserMax: 1, running: [run({ kind: 'spec', browser: true, cores: 2, end: NOW + 7 * MIN }), run({ cores: 1, end: NOW + 2 * MIN })] });
  const spec = job({ kind: 'spec', needs: ['browser'], cores: 2 });
  assert.deepEqual(whyOf(plan([spec], [mac], fixed(), NOW), spec), [{ machine: 'mac', cores: 2, kind: 'browser', running: 1, max: 1, until: NOW + 7 * MIN }]);
});

// #401: a landing's browser tests were red beside four browser jobs of others, on a machine with cores to spare.
test('gateBrowsers: that many browser jobs beside a landing, running or planned; nothing else waits for it, nor the landing for them (#401)', () => {
  const gate = run({ kind: 'gate', browser: true, cores: 12, end: NOW + 25 * MIN });
  const specs = [5, 40].map((n) => run({ kind: 'spec', browser: true, cores: 4, end: NOW + n * MIN }));
  const spec = job({ kind: 'spec', needs: ['browser'], cores: 4 });
  const on = (o) => machine({ gateBrowsers: 2, ...o });
  const lap = on({ running: [gate, ...specs] });
  let r = plan([spec], [lap], fixed(), NOW);
  assert.equal(r.placed[0].start, NOW + 5 * MIN);
  assert.deepEqual(whyOf(r, spec), [{ machine: 'tower', cores: 4, kind: 'beside', id: gate.id, running: 2, max: 2, until: NOW + 5 * MIN }]);
  const starts = (j, m) => plan([j], [m], fixed(), NOW).placed[0].start - NOW;
  assert.equal(starts(spec, on({ running: [gate, specs[0]] })), 0, 'one beside it: a second may start');
  assert.equal(starts(spec, on({ running: specs })), 0, 'no landing');
  assert.equal(starts(spec, machine({ running: [gate, ...specs] })), 0, 'a machine with no gateBrowsers');
  assert.equal(starts(job({ cores: 4 }), lap), 0, 'no browser in it');
  const gate2 = job({ kind: 'gate', needs: ['browser'], cores: 12 });
  assert.equal(starts(gate2, on({ running: [...specs, run({ kind: 'spec', browser: true, cores: 4, end: NOW + 40 * MIN })] })), 0, 'the landing itself');
  // Three ran when it began: a new one waits until two of them have ended, or the landing has.
  assert.equal(starts(spec, on({ running: [gate, ...specs, run({ kind: 'spec', browser: true, cores: 2, end: NOW + 9 * MIN })] })), 9 * MIN);
  // Planned before it: a spec that would still run then, as a third, waits; its row names the landing.
  const busy = on({ budget: 30, running: [run({ cores: 20, end: NOW + 3 * MIN }), run({ kind: 'spec', browser: true, cores: 2, end: NOW + 40 * MIN }), run({ kind: 'spec', browser: true, cores: 2, end: NOW + 40 * MIN })] });
  const later = job({ kind: 'spec', needs: ['browser'], cores: 4, submitted: NOW + 1 });
  r = plan([gate2, later], [busy], fixed(), NOW);
  assert.equal(r.placed[0].start, NOW + 3 * MIN);
  assert.deepEqual(whyOf(r, later), [{ machine: 'tower', cores: 4, kind: 'beside', id: gate2.id, running: 2, max: 2, until: r.placed[0].end, at: NOW + 3 * MIN }]);
});

// #428: eight landings of 119 waited only for a browser place, which they need at their end.
test('a landing does not wait for a browser place where gateBrowsers holds what may start beside it; it still takes one (#428)', () => {
  const specs = [5, 9, 40].map((n) => run({ kind: 'spec', browser: true, cores: 4, end: NOW + n * MIN }));
  const lap = (o) => machine({ browserMax: 3, gateBrowsers: 2, running: specs, ...o });
  const gate = job({ kind: 'gate', needs: ['browser'], cores: 12 });
  const spec = job({ kind: 'spec', needs: ['browser'], cores: 4, submitted: NOW + 1 });
  const starts = (j, m) => plan([j], [m], fixed(), NOW).placed[0].start - NOW;
  assert.equal(starts(gate, lap()), 0, 'all three places taken');
  assert.equal(starts(gate, lap({ budget: 20 })), 5 * MIN, 'its cores are still waited for');
  assert.equal(starts(gate, lap({ gateBrowsers: undefined })), 5 * MIN, 'a machine with no gateBrowsers: its browser limit holds a landing too');
  assert.equal(starts(spec, lap()), 5 * MIN, 'any other browser job waits for a place');
  // Beside the landing a new one waits until fewer than two others run.
  const r = plan([gate, spec], [lap()], fixed(), NOW);
  assert.equal(r.placed.find((p) => p.id === spec.id).start, NOW + 9 * MIN);
  // Over the budget after a long wait (the overbook) it is not held either.
  const old = job({ kind: 'gate', needs: ['browser'], cores: 12, submitted: NOW - 10 * MIN });
  assert.equal(starts(old, lap({ budget: 20, threads: 32, busy: 4, overbook: { after: 180, cores: 6 } })), 0);
});

test('why: it fits now, but a job planned before it takes the cores during its run (no backfill in its way)', () => {
  const lap = machine({ budget: 10, running: [run({ cores: 6, end: NOW + 5 * MIN })] });
  const a = job({ cores: 10 });
  const b = job({ cores: 4, submitted: NOW + 1 });
  const r = plan([a, b], [lap], fixed(), NOW);
  assert.deepEqual(whyOf(r, b), [{ machine: 'tower', cores: 4, kind: 'planned', what: ['cores'], ids: [a.id], at: NOW + 5 * MIN }]);
  // Its browser place, not its cores: a spec that starts once a running job ends takes the only one.
  const r0 = run({ cores: 2, end: NOW + 5 * MIN });
  const mac = machine({ name: 'mac', budget: 16, browserMax: 1, running: [r0] });
  const first = job({ kind: 'spec', needs: ['browser'], cores: 8, after: r0.id });
  const next = job({ kind: 'spec', needs: ['browser'], cores: 2, submitted: NOW + 1 });
  assert.deepEqual(whyOf(plan([first, next], [mac], fixed(), NOW), next), [{ machine: 'mac', cores: 2, kind: 'planned', what: ['browser'], ids: [first.id], at: NOW + 5 * MIN }]);
});

// #446: a machine short of memory (short: when it may take jobs again) starts nothing new until then.
test('a machine short of memory gets no new job: it goes elsewhere, or waits for it and says until when; CI holds go on (#446)', () => {
  const until = NOW + 4 * MIN;
  const full = machine({ short: until, overbook: { after: 0, cores: 6 }, budget: 8 });
  const at = (r, j) => { const p = r.placed.find((x) => x.id === j.id); return [p.machine, p.start - NOW]; };
  for (const o of [{}, { kind: 'gate', cores: 8 }, { exclusive: true }, { kind: 'spec', needs: ['browser'], priority: 'top', submitted: NOW - 60 * MIN }]) {
    const j = job(o);
    const r = plan([j], [full], fixed(), NOW);
    assert.deepEqual(at(r, j), ['tower', 4 * MIN]);
    assert.deepEqual(whyOf(r, j)[0], { machine: 'tower', cores: j.exclusive || j.kind === 'gate' ? 8 : 4, kind: 'memory', until });
    assert.equal(pick([j], [full], fixed(), NOW, 'tower').job ?? null, null);
    assert.deepEqual(at(plan([j], [full, machine({ name: 'mac', budget: 8 })], fixed(), NOW), j), ['mac', 0]);
  }
  const ci = job({ kind: 'ci' });
  assert.deepEqual(at(plan([ci], [full], fixed(), NOW), ci), ['tower', 0]);
  const again = job();
  assert.deepEqual(at(plan([again], [machine({ short: NOW })], fixed(), NOW), again), ['tower', 0]); // its time has come
});

test('why: a machine held whole by an exclusive job, or held for one placed there; the real load with it, now; an exclusive job wants it nearly idle', () => {
  const ex = run({ cores: 4, exclusive: true, end: NOW + 20 * MIN }); // its cores leave room: only the whole hold keeps j off
  const j = job({ cores: 2 });
  assert.deepEqual(whyOf(plan([j], [machine({ running: [ex] })], fixed(), NOW), j), [{ machine: 'tower', cores: 2, kind: 'whole', id: ex.id, until: NOW + 20 * MIN }]);
  assert.deepEqual(whyOf(plan([j], [machine({ loadMax: 30, busy: 29 })], fixed(), NOW), j), [{ machine: 'tower', cores: 2, kind: 'load', busy: 29, adds: 2, max: 30 }]); // 29 busy + its 2
  const placedEx = job({ kind: 'measure', exclusive: true, minutes: 20 });
  const small = job({ lane: 'x', cores: 2, minutes: 11 }); // would end after its start (#385)
  const lap = machine({ running: [run({ cores: 4, end: NOW + 10 * MIN })] });
  assert.deepEqual(whyOf(plan([placedEx, small], [lap], fixed(), NOW), small)[0], { machine: 'tower', cores: 2, kind: 'whole', id: placedEx.id, until: NOW + 30 * MIN, placed: true, by: NOW + 10 * MIN });
  placedEx.drains = { tower: { since: NOW - 20 * MIN, until: NOW - 5 * MIN } }; // its drain's bound is gone by
  assert.equal(whyOf(plan([placedEx, small], [lap], fixed(), NOW), small)[0].past, true);
  const ex2 = job({ kind: 'measure', exclusive: true, pin: 'tower' });
  assert.deepEqual(whyOf(plan([ex2], [machine({ busy: 6, loadMax: 30 })], fixed(), NOW), ex2), [{ machine: 'tower', cores: 30, kind: 'idle', busy: 6, max: 4 }, { machine: 'tower', kind: 'drain', by: NOW + MIN, ids: [] }]); // looked at again in a minute; its drain has begun (#385)
});

test('why: a follower waits for its first: its planned end (after) or start (same machine), or a first not placed', () => {
  const r0 = run({ end: NOW + 10 * MIN });
  const after = job({ after: r0.id });
  assert.deepEqual(whyOf(plan([after], [machine({ running: [r0] })], fixed(), NOW), after), [{ machine: null, kind: 'first', id: r0.id, after: true, ends: NOW + 10 * MIN }]);
  const first = job({ cores: 30 });
  const same = job({ same: first.id, submitted: NOW + 1 });
  const busy = machine({ running: [run({ cores: 30, end: NOW + 10 * MIN })] });
  assert.deepEqual(whyOf(plan([first, same], [busy], fixed(), NOW), same), [{ machine: null, kind: 'first', id: first.id, starts: NOW + 10 * MIN },
    { machine: 'tower', kind: 'cores', needs: 4, free: 0, until: NOW + 20 * MIN }]); // its first starts, then holds every core
  const nowhere = job({ needs: ['xcode'] });
  const kid = job({ same: nowhere.id, submitted: NOW + 1 });
  assert.deepEqual(whyOf(plan([nowhere, kid], [machine()], fixed(), NOW), kid), [{ machine: null, kind: 'first', id: nowhere.id }]);
});

test('why: after the first ends, only the browser still blocks the follower on its planned machine (#131)', () => {
  const first = run({ cores: 26, end: NOW + 5 * MIN });
  const browser = run({ cores: 4, browser: true, end: NOW + 8 * MIN });
  const tower = machine({ browserMax: 1, running: [first, browser] });
  const follower = job({ after: first.id, needs: ['browser'] });
  const slow = machine({ name: 'pad' });
  const r = plan([follower], [slow, tower], fixed({ pad: 3 }), NOW);
  assert.equal(at(r, follower).start, browser.end);
  assert.deepEqual(whyOf(r, follower), [
    { machine: null, kind: 'first', id: first.id, after: true, ends: first.end },
    { machine: 'tower', kind: 'browser', running: 1, max: 1, until: browser.end },
  ]);
});

test('why: what each machine lacks when none can run it; a machine that could start it now but is not the one the plan prefers', () => {
  const x = job({ needs: ['xcode'] });
  const r = plan([x], [machine(), machine({ name: 'pad', off: true })], fixed(), NOW);
  // Off or not, a machine lacking it says so; that it is off, the server says (out of the plan).
  assert.deepEqual(whyOf(r, x), [{ machine: 'tower', kind: 'lacks', what: 'has no xcode' }, { machine: 'pad', kind: 'lacks', what: 'has no xcode' }]);
  const pinned = job({ pin: 'pad' });
  assert.deepEqual(whyOf(plan([pinned], [machine(), machine({ name: 'pad', off: true })], fixed(), NOW), pinned), []); // not its machine: no entry
  // The mac is free now but three times slower; the tower frees in a minute and ends far sooner.
  const tower = machine({ running: [run({ cores: 30, end: NOW + MIN })] });
  const mac = machine({ name: 'mac', budget: 8 });
  const j = job({ minutes: 10 });
  const p = plan([j], [tower, mac], fixed({ mac: 3 }), NOW).placed[0];
  assert.deepEqual([p.machine, p.start], ['tower', NOW + MIN]);
  // #331: no hidden rule: each one's forecast end, the one the plan compared (its p90 end).
  assert.deepEqual(p.why, [{ machine: 'tower', cores: 4, kind: 'cores', needs: 4, free: 0, until: NOW + MIN }, { machine: 'mac', cores: 4, kind: 'prefers', on: 'tower', ends: NOW + 30 * MIN, onEnds: NOW + 11 * MIN }]);
  // One that would end sooner but is not chosen: what it would hold back decided (#72), and says so.
  const soon = job({ minutes: 10 });
  const only = job({ needs: ['xcode'], minutes: 60 }); // after it, and only the mac can run it
  const macX = machine({ name: 'mac', budget: 4, needs: ['xcode'] });
  const q = plan([soon, only], [machine({ running: [run({ cores: 30, end: NOW + MIN })] }), macX], fixed(), NOW).placed.find((x) => x.id === soon.id);
  assert.equal(q.machine, 'tower');
  assert.deepEqual(q.why.find((w) => w.machine === 'mac'), { machine: 'mac', cores: 4, kind: 'prefers', on: 'tower', ends: NOW + 10 * MIN, onEnds: NOW + 11 * MIN, holdsBack: true });
});

// #366 (gates #1787, #1808): every machine waits; the one not chosen says when it would start and end
// there, against the chosen one's end: the comparison that decided is on the page too.
test('why: a machine that waits too, not chosen, gives its start and end against the chosen one (#366)', () => {
  const laptop = machine({ name: 'laptop', running: [run({ cores: 24, end: NOW + 23 * MIN })] }); // 6 of 30 free until then
  const pc = machine({ name: 'pc', budget: 4, running: [run({ cores: 4, end: NOW + 5 * MIN })] });
  const gate = job({ cores: 12, minutes: 45 });
  const p = plan([gate], [laptop, pc], fixed({ pc: 1.3 }), NOW).placed[0];
  assert.deepEqual([p.machine, p.start, p.end], ['pc', NOW + 5 * MIN, NOW + 5 * MIN + 58.5 * MIN]);
  assert.deepEqual(p.why.filter((w) => w.machine === 'laptop'), [
    { machine: 'laptop', cores: 12, kind: 'cores', needs: 12, free: 6, until: NOW + 23 * MIN },
    { machine: 'laptop', cores: 12, kind: 'later', starts: NOW + 23 * MIN, ends: NOW + 68 * MIN, on: 'pc', onEnds: p.end },
  ]);
  assert.ok(!p.why.some((w) => w.machine === 'pc' && w.kind === 'later')); // the chosen one: its blockers only
});

// #370 (gate #1913): a job that starts now keeps the machine it beat, with that one's start and end; one
// that would end sooner says what decided (here a GPU it prefers).
test('a job that starts now keeps the machine it beat, with its start and end (#370)', () => {
  const laptop = machine({ name: 'laptop', running: [run({ cores: 24, end: NOW + 26 * MIN })] });
  const pc = machine({ name: 'pc', budget: 4 });
  const gate = job({ cores: 12, minutes: 45 });
  const p = plan([gate], [laptop, pc], fixed({ pc: 1.3 }), NOW).placed[0];
  assert.deepEqual([p.machine, p.start], ['pc', NOW]);
  assert.deepEqual(p.beat, { machine: 'laptop', start: NOW + 26 * MIN, end: NOW + 71 * MIN, onEnds: NOW + 58.5 * MIN });
  assert.equal(plan([gate], [pc], fixed({ pc: 1.3 }), NOW).placed[0].beat, undefined); // no other machine: none
  const g = job({ minutes: 10, prefers: ['gpu'], gpuPages: 4 });
  const q = plan([g], [machine({ name: 'fast' }), machine({ name: 'slow', gpuPages: 8 })], fixed({ slow: 2 }), NOW).placed[0];
  assert.deepEqual([q.machine, q.beat], ['slow', { machine: 'fast', start: NOW, end: NOW + 10 * MIN, onEnds: NOW + 20 * MIN, sooner: 'gpu', slack: 2 }]);
});

// #128 re-check (B1'): the server hands the planner the machines out of the plan (offline, pushes
// failing, off), each with why. The planner names one only where it could run the job by its one
// host rule: the job and every same-machine follower down its chain.
test('why: a machine out of the plan is named where it could run the job and its same-machine followers', () => {
  const full = machine({ needs: ['browser', 'gh-push'], running: [run({ cores: 30, end: NOW + 10 * MIN })] });
  const m2 = { name: 'm2', os: 'linux', needs: ['browser'], state: 'offline 5 min' };
  const a = job();
  const k = job({ same: a.id, needs: ['gh-push'], submitted: NOW + 1 });
  const solo = job({ lane: 'solo', submitted: NOW + 2 });
  const r = plan([a, k, solo], [full], fixed(), NOW, {}, [m2]);
  const cores = { machine: 'tower', cores: 4, kind: 'cores', needs: 4, free: 0, until: NOW + 10 * MIN };
  assert.deepEqual(whyOf(r, a), [cores]); // the m2 has no gh-push for its follower: it could never take a
  assert.deepEqual(whyOf(r, solo), [cores, { machine: 'm2', kind: 'out', state: 'offline 5 min' }]);
  assert.deepEqual(whyOf(r, k), [{ machine: null, kind: 'first', id: a.id, starts: NOW + 10 * MIN }]); // its first's machine, not the m2's business
});

test('why: an off machine runs CI holds: for a CI hold it is in the plan, not named as out', () => {
  const ci = job({ kind: 'ci', repo: null, cores: 4 });
  const off = machine({ off: true, running: [run({ cores: 30, end: NOW + 10 * MIN })] });
  const r = plan([ci], [off], fixed(), NOW, {}, [{ name: 'tower', os: 'linux', needs: ['browser', 'dotnet'], state: 'off' }]);
  assert.deepEqual(whyOf(r, ci).map((x) => [x.machine, x.kind]), [['tower', 'cores']]);
});

test('why: when no machine can run it, one out of the plan says what it lacks, and why it is out', () => {
  const x = job({ needs: ['xcode'] });
  const r = plan([x], [machine()], fixed(), NOW, {}, [{ name: 'pad', os: 'linux', needs: [], state: 'off' }]);
  assert.deepEqual(whyOf(r, x), [{ machine: 'tower', kind: 'lacks', what: 'has no xcode' }, { machine: 'pad', kind: 'lacks', what: 'has no xcode', state: 'off' }]);
});

test('why: of overlapping whole holds, the one whose end is the until is named', () => {
  const ex = run({ cores: 4, exclusive: true, end: NOW + 10 * MIN });
  const placedEx = job({ kind: 'measure', exclusive: true, minutes: 20 }); // placed after it: +10 to +30
  const small = job({ lane: 'x', cores: 2, minutes: 11 });
  const r = plan([placedEx, small], [machine({ running: [ex] })], fixed(), NOW);
  assert.deepEqual(whyOf(r, small)[0], { machine: 'tower', cores: 2, kind: 'whole', id: placedEx.id, until: NOW + 30 * MIN, placed: true, by: NOW + 10 * MIN });
});

test('why: waiting behind the first jobs the plan places', () => {
  const jobs = Array.from({ length: PLAN_FIRST + 1 }, (_, i) => job({ submitted: NOW + i }));
  const last = jobs.at(-1);
  assert.deepEqual(whyOf(plan(jobs, [machine()], fixed(), NOW), last), [{ machine: null, kind: 'behind', n: PLAN_FIRST }]);
});

// blockers() refactor (#123): a job held now by more than the load does not hold its cores against
// the load now (only one that fits but for the load does, so the load drains for it).
test('the real load: a job that waits for cores now holds none against the load', () => {
  const lap = machine({ budget: 8, loadMax: 8, busy: 6, running: [run({ cores: 6, end: NOW + 5 * MIN })] });
  const a = job({ cores: 4 }); // no room now (cores and load): from NOW + 5
  const b = job({ cores: 2, submitted: NOW + 1 }); // fits now, and the load has room for it
  const at = Object.fromEntries(plan([a, b], [lap], fixed(), NOW).placed.map((p) => [p.id, p.start]));
  assert.deepEqual([at[a.id], at[b.id]], [NOW + 5 * MIN, NOW]);
});

// #175: a row leads with what the job does, not its raw shell: its Playwright steps (files or folder,
// how many more, -g, shard, repeats), else its first step that is not plumbing, by name (a gate's PRs).
test('titleOf: a short name for each command shape; plumbing alone gives no words of it', () => {
  const cases = [
    ['npx playwright test e2e/cart.spec.ts e2e/checkout.spec.ts --workers=6 --project=chromium', 'cart.spec + 1'],
    ['mkdir -p o; bash tools/build.sh > o/build.log 2>&1; npx playwright test e2e/cart-total.spec.ts:397 e2e/x.spec.ts e2e/y.spec.ts --repeat-each=2', 'cart-total.spec:397 + 2 · ×2'],
    ['npx playwright test e2e/page-layout.spec.ts -g "phone|tablet"', 'page-layout.spec "phone|tablet"'],
    ['npx playwright test e2e/search --shard=1/5 --project=chromium', 'search shard 1/5'],
    ['cd ~/code/app && APP_LANE_KEY=a tools/gate/land.sh 101 102 103 104', 'land 101 102 103 104'],
    ['bash tools/gate/land.sh b311 --fast', 'land b311'],
    ['dotnet test App.Client.Tests --filter CouponLink', 'dotnet test App.Client.Tests · CouponLink'],
    ['npx vp test run src/shop/cart', 'vp test src/shop/cart'],
    ['bash -c "npx playwright test e2e/a.spec.ts"', 'a.spec'],
  ];
  assert.deepEqual(cases.map(([c]) => titleOf(c)), cases.map(([, t]) => t));
});

// #191's review ran titleOf over the live queue: these are its shapes. A flag's value or a wrapper's
// word is no target; a function's call is its body; a here-document is text; a step said twice is one;
// a `$` word is not shown; the build before the work is not the work; the others are counted.
test('titleOf on the live queue\'s shapes: functions, here-documents, flag values, repeats, $ words, the main step (#175)', () => {
  const pwFn = 'pw() { npx playwright test -c tests/e2e "$@" --retries=0 --reporter=line > $LOG 2>&1; r=$?; grep -aE "^\\s+[0-9]+ (passed|failed)" $LOG | tr -s " "; echo; return $r; }';
  const bld = 'bld() { bash tools/build.sh > b.log 2>&1 || { tail -20 b.log; exit 1; }; }';
  const cases = [
    // A flag's value and a wrapper's words are not folders: no false "+ 1".
    ['npx playwright test -c tests/e2e tests/e2e/page-edges.spec.ts -g "PROBE 12" --workers=1 --retries=0 --reporter=line > p.log 2>&1', 'page-edges.spec "PROBE 12"'],
    ['pnpm exec playwright test --config tests/e2e/pw.config.ts --project chromium --reporter line tests/e2e/a.spec.ts', 'a.spec'],
    ['xvfb-run -a npx playwright test --output out tests/e2e/a.spec.ts', 'a.spec'],
    ['npx playwright test -c tests/e2e tests/e2e/price-list.spec.ts tests/e2e/settings-view.spec.ts --workers=$W', 'price-list.spec + 1'],
    ['for s in 1 2 3; do APP_E2E_PORT=$(( APP_E2E_PORT + 3 * w * (s - 1) )) npx playwright test -c tests/e2e tests/e2e/account.spec.ts --shard=$s/3 --workers=$w & done; wait', 'account.spec'],
    // A function's calls are its body with their words; its return is plumbing.
    [`NEW="a"\n${pwFn}\n${bld}\ngit checkout -q -f abc && bld && LOG=f.log && { pw tests/e2e/side-panel.spec.ts -g "$NEW" || echo red; }\nLOG=n.log; pw tests/e2e/side-panel.spec.ts -g "$NEW|$OLD" --repeat-each=3 || fail=1`, 'side-panel.spec · 1 more step'],
    [`${pwFn}\nLOG=a.log; pw tests/e2e/page-edges.spec.ts -g "x"\nLOG=b.log; pw tests/e2e/side-panel.spec.ts`, 'page-edges.spec "x" · 1 more step'],
    ['ut() { dotnet test $T -warnaserror "$@" > u.log 2>&1; r=$?; return $r; }\nut || fail=1\nut --filter "$F" && echo SURVIVED', 'dotnet test'],
    // A function over several lines, called twice: one step.
    ['G="back"\nmutant() { name=$1; file=$2\n  perl -0pi -e \'s/\\Q$ENV{FROM}\\E/x/\' "$file" || { echo "$name: NO MATCH"; return; }\n  npx playwright test -c tests/e2e tests/e2e/settings-view.spec.ts -g "$G" --workers=1 > mp.log 2>&1\n  git checkout -q -- "$file"; }\nmutant d1 src/a.cs \'x\' \'y\'\nmutant d2 src/b.ts \'x\' \'y\'', 'settings-view.spec'],
    // A here-document's lines are its text, not steps.
    ['cat > /tmp/sl.py <<PY\nimport time\nprint(1)\nPY\ndotnet test Server.Tests --filter "M~X"', 'dotnet test Server.Tests · M~X'],
    ['python3 - <<\'EOF\'\nimport json\nEOF\nnpx vp test', 'python3 · 1 more step'],
    // A step said twice is one.
    ['bash tools/build.sh\nnpx playwright test e2e/b.spec.ts\nnpx playwright test e2e/b.spec.ts', 'b.spec'],
    // A gate's PRs: every one of them, a flag's value not one (#175 review 2).
    ['tools/gate/land.sh --base main 101 102 103 104 105 106', 'land 101 102 103 104 105 106'],
    ['tools/gate/land.sh 107 108 109 110', 'land 107 108 109 110'],
    // The build is not the work; other steps are counted; never "npx".
    ['tools/build.sh && dotnet test App.Net.Tests -c Release', 'dotnet test App.Net.Tests'],
    ['bash tools/build.sh > b.log', 'build'],
    ['npx vp check && npx vp test run src/Kit', 'vp check · 1 more step'],
    ['npx vp check > c.log; npx vp check --fix; npx vp test > t.log; bash tools/gate/land.test.sh', 'vp check · 2 more steps'],
    ['npx tsc --noEmit', 'tsc'],
    ['dotnet test $T --filter "$F"', 'dotnet test'],
    ['python3 $F --fast', 'python3'],
    ['for f in cart-speed smoke; do npx playwright test -c tests/e2e $f.spec.ts --list > o/$f.list; done', 'playwright'],
    ['status ', 'status'],
    ['cd .jobq && node --version && uname -a && node --test test/caps.test.mjs', 'node test/caps.test.mjs'],
    // Nothing that names the work: "–".
    ['echo c2V0ICtlCmVjaG8gaGk= | base64 -d > run.sh', '–'],
    ['', '–'],
    [undefined, '–'],
  ];
  assert.deepEqual(cases.map(([c]) => titleOf(c)), cases.map(([, t]) => t));
});

// The title reads functions and here-documents for the page only: a command's shape, its history's
// key, is what it was (#69).
test('titleOf leaves shapes as they were: a function or a here-document changes no key (#175)', () => {
  const cmd = 'pw() { npx playwright test "$@"; return $r; }\ncat > a.py <<PY\nimport time\nPY\npw e2e/a.spec.ts';
  assert.deepEqual(shapes(cmd), { shape: 'return $r + import time + pw e2e/a.spec.ts', fallback: null });
});

// #191's second review ran titleOf over the live queue again: 53 of 58 right. The rest: a function
// defined mid-line, a shell built-in or a version print as the title, a flag or a -t value read as a
// target. The fallback is the tool and its first real argument. A command's shape is what it was.
test('titleOf, the live queue again: mid-line functions, built-ins and version prints, flags and their values (#175 review 2)', () => {
  const cases = [
    // A function defined mid-line is read where it is called.
    ['mkdir -p o; bash tools/build.sh > o/b.log 2>&1 || { tail -20 o/b.log; exit 2; }; rc=0; m() { A=x B=o/$1 npx playwright test -c tests/e2e cart-speed-measure.spec.ts --workers=$W --reporter=line > o/$1.log 2>&1 || rc=1; }; m side0 0; m side1 0', 'cart-speed-measure.spec'],
    ['mkdir -p p; run() { npx playwright test -c tests/e2e cart-speed-measure.spec.ts --workers=1 > p/$1.log 2>&1; echo "$1 exit $?"; }; for x in a b; do run $x; done', 'cart-speed-measure.spec'],
    ['set +e; G="x|y"; pw() { npx playwright test -c tests/e2e tests/e2e/account.spec.ts -g "$G" --repeat-each 3 --reporter=list; }; tools/build.sh > /tmp/b.log 2>&1 || exit 1; pw', 'account.spec · ×3'],
    // Built-ins that steer and version prints are plumbing.
    ["set -e\ntrap 'kill $p' EXIT\nnode --test test/a.test.mjs", 'node test/a.test.mjs'],
    ["trap 'rm -rf $T' EXIT; npx vp check", 'vp check'],
    ['for i in 1 2; do [ -f x ] || continue; npx vp test src/Kit; done', 'vp test src/Kit'],
    ['set -u; shift; break', '–'],
    ['dotnet --info; java -version; ffmpeg -version | head -1; xcodebuild -version; node --version; npx vp test tools/m.test.ts', 'vp test tools/m.test.ts'],
    // A flag is no argument, nor the value of -t or -g.
    ['npx vp test tools/rules/rules.test.ts -t "counts main"', 'vp test tools/rules/rules.test.ts'],
    ['npx vp test src/a -g "x y" src/b', 'vp test src/a src/b'],
    ['cd .jobq && node --test --test-reporter=tap test/caps.test.mjs 2>&1 | grep x', 'node test/caps.test.mjs'],
    ['node --test --test-reporter=spec', 'node'],
    ['/usr/local/bin/ci-job-hold site check', 'ci-job-hold site'],
    ['python3 -', 'python3'],
    // #207 review: a tool run by npx is read after npx, then its first real argument; -p and
    // --test-reporter take a value; a script whose name starts with a built-in's is a real step.
    ['npx eslint src/Kit', 'eslint src/Kit'],
    ['npx tsc -p tsconfig.json', 'tsc'],
    ['node --test --test-reporter tap test/caps.test.mjs', 'node test/caps.test.mjs'],
    ['./shift.sh a', 'shift a'],
    ['trap-x.sh', 'trap-x'],
    ['set -e; break-glass.sh now', 'break-glass now'],
  ];
  assert.deepEqual(cases.map(([c]) => titleOf(c)), cases.map(([, t]) => t));
  // The title's rules never change a command's shape: its history's key.
  assert.equal(shapes('npx vp test tools/rules/rules.test.ts -t "counts main"').shape, 'npx vp test counts main tools/rules/rules.test.ts');
  assert.equal(shapes("shift; java -version").shape, 'shift + java -version');
  assert.equal(shapes('node --test --test-reporter=tap test/caps.test.mjs').shape, 'node --test --test-reporter=tap');
});

// #206: a step run from an unquoted variable (SPEC=tests/e2e/x.spec.ts, then pw $SPEC) is read with its
// value, for titles only: a shape keeps `$SPEC`, so its history key does not move. An unquoted
// `bash -c a b c` runs only `a` (the rest are $0, $1…): "–" when `a` is no work, as bash runs it.
test('titleOf reads an unquoted variable\'s value; shapes keep it; an unquoted bash -c is what bash runs (#206)', () => {
  const pw = 'SPEC=tests/e2e/auto-save.spec.ts\npw() { npx playwright test -c tests/e2e "$@" --reporter=line; }\npw $SPEC -g "Ben pays twice" --workers=1\npw $SPEC --workers=4\nnpx vp check';
  assert.equal(titleOf(pw), 'auto-save.spec "Ben pays twice" · 2 more steps');
  assert.equal(shapes(pw).shape, 'pw $SPEC -g + pw $SPEC --workers=4 + npx vp check');
  assert.equal(titleOf('F=src/Kit; npx vp test $F'), 'vp test src/Kit');
  assert.equal(shapes('F=src/Kit; npx vp test $F').shape, 'npx vp test $F');
  // A value with a $ in it, or a command substitution, is not read.
  assert.equal(titleOf('F=$HOME/x; npx vp test $F'), 'vp test');
  assert.equal(titleOf('F=`ls`; npx vp test $F'), 'vp test');
  // bash -c takes one word as its command: the rest are its $0, $1….
  assert.equal(titleOf('bash -c HOME=/tmp/x GH_CONFIG_DIR=/tmp/x/gh timeout 120 node --test test/worker.test.mjs'), '–');
  assert.equal(titleOf('bash -c "HOME=/tmp/x node --test test/worker.test.mjs"'), 'node test/worker.test.mjs');
});

// #214: which flag takes the next word as its value is one rule, per tool: a tool's own list where it
// has one (ssh's -t and gzip's -c take none), a script's long flags (--base main; a number is an
// argument), else the common list (-c, -t, -g, -p…). Titles only: shapes do not move.
test('titleOf: a flag takes a value by its tool\'s rule; scripts and tools walk their words one way (#214)', () => {
  const cases = [
    ['ssh -t host uptime', 'ssh host'],
    ['ssh -p 2222 -i ~/.ssh/k host uptime', 'ssh host'],
    ['gzip -c f.log', 'gzip f.log'],
    ['gzip -S .z -9 f.log', 'gzip f.log'],
    ['tools/gate/land.sh --base main 101 102', 'land 101 102'],
    ['tools/x.sh --runs 3 a', 'x 3 a'],
    ['tools/x.sh --dry --base main a', 'x a'], // a flag is never a flag's value
    ['bash tools/x.sh -c cfg a', 'x cfg a'],
    ['node --test test/a.test.mjs', 'node test/a.test.mjs'],
    ['npx tsc -p tsconfig.json', 'tsc'],
  ];
  assert.deepEqual(cases.map(([c]) => titleOf(c)), cases.map(([, t]) => t));
  assert.deepEqual(['ssh -t host uptime', 'gzip -c f.log'].map((c) => shapes(c).shape), ['ssh -t host', 'gzip -c f.log']);
});

test('shapes: a retry right after || with the same key counts once; a step written again still counts (#139)', () => {
  const sh = (cmd) => shapes(cmd).shape;
  const pw = 'npx playwright test -c tests/e2e a.spec.ts --workers=3';
  const p = sh(pw);
  assert.equal(sh(`${pw} && ${pw}`), `${p} + ${p}`); // Playwright: each time (#110)
  assert.equal(sh(`${pw} || ${pw}`), p); // a retry
  assert.equal(sh(`${pw} || { ${pw}; }`), p); // a retry in a group
  assert.equal(sh(`bash tools/build.sh && ${pw} || ${pw}`), `bash tools/build.sh + ${p}`);
  assert.equal(shapes(`${pw} || ${pw}`).fallback, 'playwright files=1 w=3');
  // The || is the first one's: the second is written again, not a retry.
  assert.equal(sh(`${pw} || rc=1\necho done; tail -3 o.log\n${pw} || rc=1`), `${p} + ${p}`);
  // A different step after || is kept.
  assert.equal(sh(`${pw} || npx vp test src/b`), `${p} + npx vp test src/b`);
  assert.equal(sh('npx vp test src/a || npx vp test src/b'), 'npx vp test src/a + npx vp test src/b');
  // Another tool's repeat counts once, retried or written again (#69; its start-up, docs/planner.md).
  for (const a of ['npx vp test src/a', 'dotnet test tests/App.Net.Tests']) {
    assert.equal(sh(`${a} || ${a}`), sh(a));
    assert.equal(sh(`${a} && ${a}`), sh(a));
  }
});

test('shapes: a dotnet filter is in the exact key, not in the fallback (#139)', () => {
  const a = shapes('dotnet test tests/App.Net.Tests -c Release --filter FullyQualifiedName~Cart');
  const b = shapes('dotnet test tests/App.Net.Tests -c Release --filter FullyQualifiedName~Search');
  assert.equal(a.shape, 'dotnet test tests/App.Net.Tests -c Release --filter FullyQualifiedName~Cart');
  assert.notEqual(a.shape, b.shape);
  assert.equal(a.fallback, 'dotnet test tests/App.Net.Tests');
  assert.equal(a.fallback, b.fallback);
});

test('estimator: a recorded row of any tool is keyed again from its command (#139)', () => {
  const cmd = 'dotnet test tests/App.Net.Tests --filter FullyQualifiedName~Cart';
  // Its stored key is the one from before #139 (no filter).
  const rows = [1, 2, 3].map(() => ({ shape: 'dotnet test tests/App.Net.Tests', fallback: null, kind: 'unit', machine: 'tower', ms: 4 * MIN, cmd, recorded: true }));
  const e = makeEstimator(rows);
  assert.equal(e.duration(job({ cmd }), 'tower').source, 'history, recorded');
  // Another filter is another family: with an estimate of its own, it takes none of these runs.
  assert.equal(e.duration(job({ cmd: 'dotnet test tests/App.Net.Tests --filter FullyQualifiedName~Search', minutes: 3 }), 'tower').source, 'estimate');
  // A row with no command (an import) keeps its stored keys.
  const old = makeEstimator([{ shape: 'dotnet test tests/App.Net.Tests', fallback: null, kind: 'unit', machine: 'tower', ms: 2 * MIN }]);
  assert.equal(old.duration(job({ cmd: 'dotnet test tests/App.Net.Tests' }), 'tower').source, 'history, old');
});

test('estimator: a steps sum prices each step by its observed step times and adds a retry by its failure share (#139)', () => {
  const a = 'npx vp test src/a';
  const b = 'npx vp check';
  // Whole runs of each step alone: 10 min. Its steps inside other jobs: far less; those win.
  const rows = [a, b].flatMap((cmd) => [1, 2, 3].map(() => ({ ...shapes(cmd), cmd, kind: 'unit', machine: 'tower', ms: 10 * MIN, recorded: true })));
  let id = 0;
  const run = (cmd, list, machine = 'tower') => { id++; return list.map(([key, ms, exit = 0, n = 1]) => ({ job: id, attempt: 1, cmd, machine, key, ms, exit, n })); };
  const stepRows = [
    ...run(`${a} && ${b}`, [[a, 2 * MIN], [b, 1 * MIN]]),
    ...run(`${a} && ${a} && ${b}`, [[a, 4 * MIN, 0, 2], [b, 1 * MIN]]), // a repeat folds: 2 min each
    ...run(`${a} && ${a} && ${b}`, [[a, 4 * MIN, 0, 2], [b, 3 * MIN]]),
  ];
  const e = makeEstimator(rows, {}, stepRows);
  const d = e.duration(job({ cmd: `npx vp fmt && ${a} && ${b}`, minutes: 30 }), 'tower');
  assert.equal(d.source, 'estimate'); // fmt has no price: no sum
  const sum = e.duration(job({ cmd: `${b} && ${a}`, minutes: 30 }), 'tower');
  assert.deepEqual([sum.ms, sum.source, sum.runs], [3 * MIN, 'steps, recorded', 3]);
  // On another machine with no runs of either: scaled as whole runs are.
  assert.equal(makeEstimator(rows, { tower: 1, pad: 2 }, stepRows).duration(job({ cmd: `${b} && ${a}` }), 'pad').ms, 6 * MIN);
  // This machine's whole runs beat another machine's step times, scaled.
  const padRows = [...rows, ...[a, b].flatMap((cmd) => [1, 2, 3].map(() => ({ ...shapes(cmd), cmd, kind: 'unit', machine: 'pad', ms: 5 * MIN, recorded: true })))];
  assert.equal(makeEstimator(padRows, { tower: 1, pad: 2 }, stepRows).duration(job({ cmd: `${b} && ${a}` }), 'pad').ms, 10 * MIN);
  // Two times of a step are not enough: its whole runs price it (a cached build and a cold one).
  assert.equal(makeEstimator(rows, {}, stepRows.slice(0, 4)).duration(job({ cmd: `${b} && ${a}` }), 'tower').ms, 20 * MIN);
  // A loop written once: its row is all its runs.
  const loop = `for i in 1 2 3; do ${a}; done`;
  const loops = [1, 2, 3].flatMap(() => run(`${loop} && ${b}`, [[a, 6 * MIN, 0, 3], [b, 1 * MIN]]));
  const l = makeEstimator(rows, {}, loops).duration(job({ cmd: `${loop} && ${b}`, minutes: 30 }), 'tower');
  assert.deepEqual([l.ms, l.source], [7 * MIN, 'steps, recorded']);

  // A retry: its first attempt failed in 1 of 4 runs (the trace folds the two: n 2), so it adds a quarter of its price.
  const retry = `${a} || ${a}`;
  const ok = () => run(`${retry} && ${b}`, [[a, 2 * MIN], [b, 1 * MIN]]);
  const rs = [...run(`${retry} && ${b}`, [[a, 4 * MIN, 0, 2], [b, 1 * MIN]]), ...ok(), ...ok(), ...ok()];
  const r = makeEstimator(rows, {}, rs).duration(job({ cmd: `${retry} && ${b}`, minutes: 30 }), 'tower');
  assert.deepEqual([r.ms, r.source], [3.5 * MIN, 'steps, recorded']);
  // A failed step's time is not a price; its failure still counts: half of the runs failed here.
  const failed = () => run(`${retry} && ${b}`, [[a, 9 * MIN, 1], [b, 1 * MIN]]);
  const f = makeEstimator(rows, {}, [...ok(), ...ok(), ...ok(), ...failed(), ...failed(), ...failed()]).duration(job({ cmd: `${retry} && ${b}`, minutes: 30 }), 'tower');
  assert.deepEqual([f.ms, f.source], [4 * MIN, 'steps, recorded']);
  // A retry with no runs that say how often it runs adds nothing.
  assert.equal(makeEstimator(rows, {}, stepRows).duration(job({ cmd: `${retry} && ${b}`, minutes: 30 }), 'tower').ms, 3 * MIN);
});

// #251: a run's start-up (the slot's setup, a container's start) is no step's work. It is learned per
// machine from the steps table (a run's time outside its steps), left out of every step's price and of
// the machine ratios, and added once per job.
test('estimator: each machine\'s start-up is learned from its runs\' steps, kept out of step prices and ratios, and added once (#251)', () => {
  const a = 'npx vp test src/a';
  const b = 'npx vp test src/b';
  const rows = [];
  const add = (cmd, machine, ms, n = 3) => { for (let i = 0; i < n; i++) rows.push({ ...shapes(cmd), cmd, kind: 'unit', machine, ms, recorded: true }); };
  // Whole runs of each step alone on the tower: 5 and 4 min, each with the tower's 2-min start-up.
  add(a, 'tower', 5 * MIN);
  add(b, 'tower', 4 * MIN);
  // The tower's start-up, from three traced runs of another family: the run's time outside its steps
  // (here from 30 s in: 1 min, a 30 s gap, then 30 s: a 2-min span in a 4-min run).
  let id = 0;
  const traced = (machine, run, list) => { id++; return list.map(([key, start, ms]) => ({ job: id, attempt: 1, cmd: 'npx vp fmt && npx vp lint', machine, key, start, ms, exit: 0, n: 1, run })); };
  const tower = () => traced('tower', 4 * MIN, [['npx vp fmt', 0.5 * MIN, MIN], ['npx vp lint', 2 * MIN, 0.5 * MIN]]);
  const stepRows = [...tower(), ...tower(), ...tower()];
  const e = makeEstimator(rows, {}, stepRows);
  // A steps sum: 3 + 2 min of work, and the start-up once. (Each job here states an estimate, so like
  // jobs never stand in.)
  assert.deepEqual([e.duration(job({ cmd: `${a} && ${b}`, minutes: 30 }), 'tower').ms, e.duration(job({ cmd: `${a} && ${b}`, minutes: 30 }), 'tower').source], [7 * MIN, 'steps, recorded']);
  // A family's own runs here are as they ran.
  assert.equal(e.duration(job({ cmd: a, minutes: 30 }), 'tower').ms, 5 * MIN);
  // Under three traced runs a machine has no start-up yet: whole runs as they are.
  assert.equal(makeEstimator(rows, {}, stepRows.slice(0, 4)).duration(job({ cmd: `${a} && ${b}`, minutes: 30 }), 'tower').ms, 9 * MIN);
  // A traced run without its run time (a row from before #251) says nothing.
  assert.equal(makeEstimator(rows, {}, stepRows.map((r) => ({ ...r, run: null }))).duration(job({ cmd: `${a} && ${b}`, minutes: 30 }), 'tower').ms, 9 * MIN);

  // The ratios leave it out: three keys on the tower at 3 min (1 min of work) and on the pad at 2 min,
  // which traces no start-up: the pad is 2x the tower, not 2/3.
  for (const p of ['src/x', 'src/y', 'src/z']) { add(`npx vp test ${p}`, 'tower', 3 * MIN); add(`npx vp test ${p}`, 'pad', 2 * MIN); }
  add('npx vp test src/t', 'tower', 4 * MIN); // the tower only: 2 min of work
  add('npx vp test src/p', 'pad', 3 * MIN); // the pad only
  const r = makeEstimator(rows, {}, stepRows);
  // On the pad: the tower's work, scaled 2x, and the pad's start-up (none).
  assert.deepEqual([r.duration(job({ cmd: 'npx vp test src/t', minutes: 30 }), 'pad').ms, r.duration(job({ cmd: 'npx vp test src/t', minutes: 30 }), 'pad').source], [4 * MIN, 'scaled, recorded']);
  // On the tower: the pad's work, halved, and the tower's start-up.
  assert.equal(r.duration(job({ cmd: 'npx vp test src/p', minutes: 30 }), 'tower').ms, 3.5 * MIN);
  // A step's own times are work already: a step timed only on the pad, scaled to the tower, plus the
  // tower's start-up once.
  const pad = (key, ms) => { id++; return [{ job: id, attempt: 1, cmd: `${key} && npx vp check`, machine: 'pad', key, start: 0, ms, exit: 0, n: 1, run: ms + 10_000 }, { job: id, attempt: 1, cmd: `${key} && npx vp check`, machine: 'pad', key: 'npx vp check', start: ms, ms: 0, exit: 0, n: 1, run: ms + 10_000 }]; };
  const q = makeEstimator(rows, {}, [...stepRows, ...pad('npx vp test src/q', 2 * MIN), ...pad('npx vp test src/q', 2 * MIN), ...pad('npx vp test src/q', 2 * MIN)]);
  // The pad's start-up (10 s) leaves its ratio: (3 min - 10 s) work against 1 min on the tower.
  const qs = q.duration(job({ cmd: `npx vp test src/q && ${a}`, minutes: 30 }), 'tower');
  assert.equal(qs.source, 'steps, recorded');
  assert.equal(Math.round(qs.ms), Math.round(2 * MIN / ((2 * MIN - 10_000) / MIN) + 3 * MIN + 2 * MIN));
});

// #438: a run whose trace misses a step (one in a subshell) read that step's work as start-up: the
// laptop's went from 6 s to 15 min in four hours, and the paces of the others with it.
test('estimator: a run teaches its machine\'s start-up only when every step it writes was timed; a trap is no step (#438)', () => {
  const a = 'npx vp test src/a';
  const rows = Array.from({ length: 3 }, () => ({ ...shapes(a), cmd: a, kind: 'unit', machine: 'tower', ms: 5 * MIN, recorded: true }));
  // Three runs of 20 min each, of which the trace saw `key`, in no time.
  const seen = (cmd, key) => [1, 2, 3].map((id) => ({ job: id, attempt: 1, cmd, machine: 'tower', key, start: 0, ms: 0, exit: 0, n: 1, run: 20 * MIN }));
  const cost = (stepRows) => makeEstimator(rows, {}, stepRows).duration(job({ cmd: `${a} && npx vp fmt`, minutes: 30 }), 'tower').ms;
  const fmt = [4, 5, 6].map((id) => ({ job: id, attempt: 1, cmd: 'npx vp fmt', machine: 'tower', key: 'npx vp fmt', start: 0, ms: MIN, exit: 0, n: 1, run: MIN }));
  // Its tests in a subshell: 5 + 1 min, no start-up.
  assert.equal(cost([...seen('npx vp check; ( npx vp test )', 'npx vp check'), ...fmt]), 6 * MIN);
  // The same, all of it seen: 20 min of start-up, taken out of the whole runs and added once.
  assert.equal(cost([...seen('npx vp check', 'npx vp check'), ...fmt.map((r) => ({ ...r, run: 21 * MIN }))]), 21 * MIN);
  // A trap steers the script: no step of a command, nor in a row stored while it was one.
  const trap = "trap 'rm -rf obj' EXIT";
  assert.equal(shapes(`${trap}; ${a}`).shape, shapes(a).shape);
  assert.equal(cost([...seen(`${trap}; ( ${a} )`, 'trap rm -rf obj EXIT'), ...fmt]), 6 * MIN);
});

// #299: how long a run waited for a CPU sizes nothing, by any measure: none tells a squeezed run from a
// healthy one (173 landings).
test('cores: a run\'s CPU wait never grows an estimate, whatever its measures say (#299)', () => {
  const runs = Array.from({ length: 5 }, (_, i) => ({ ...shapes('npx vp test'), kind: 'unit', machine: 'tower', ms: 1, peak: 4, cap: 4, recorded: true, job: 900 + i, shared: 0, stall: 0.9, stall_full: 0.9, cpu_throttled: 0.9 }));
  const e = makeEstimator(runs);
  assert.deepEqual([e.cores(job()), e.coresFrom(job()), e.kindCost('unit')], [4, 'history, recorded', 4]);
});

// #282: an overbooked run was capped at the cores the overbook gave it, not at its need: its peak says
// nothing of its size. Its shape's peaks and its kind's cost take none of it;
// its length still prices its time.
test('cores: an overbooked run\'s peak feeds no estimate; its time still counts (#282)', () => {
  const runs = (o) => Array.from({ length: 5 }, (_, i) => ({ ...shapes('npx vp test'), kind: 'spec', machine: 'tower', ms: 60_000, peak: 4, cap: 4, recorded: true, job: 820 + i, ...o }));
  const j = job({ kind: 'spec', cores: 10, minutes: 5 });
  const ob = makeEstimator(runs({ overbooked: 1 }));
  assert.deepEqual([ob.cores(j), ob.coresFrom(j)], [10, 'estimate']);
  assert.equal(ob.kindCost('spec'), makeEstimator([]).kindCost('spec')); // its seed, 6
  assert.deepEqual([ob.duration(j, 'tower').ms, ob.duration(j, 'tower').source], [60_000, 'history, recorded']);
  // The same runs not overbooked: their peaks.
  assert.deepEqual([makeEstimator(runs({})).cores(j), makeEstimator(runs({})).kindCost('spec')], [4, 4]);
});

// #268: no run shares a CPU. On a machine whose runs have CPU sets (cpus: what the worker reports), a
// start must also fit the free CPUs (a set takes exactly its cores' CPUs): what the live sets hold, plus
// what this plan placed. The overbook (lane's long-wait rule) and the 5-minute rule's shrunk holds fill
// only CPUs that are free. A laptop on 15 Dec: 4 + 10 + 6 + 8 cores in sets, 4 CPUs free, and the
// overbook started #796 on 8 (it took 0-3 from #792).
test('CPU sets: a start fits the free CPUs too; the overbook never takes CPUs that other sets hold (#268)', () => {
  const lap = (o = {}) => machine({ budget: 30, loadMax: 30, threads: 32, busy: 10, cpus: 32, overbook: { after: 180, cores: 6 }, running: [4, 10, 6, 8].map((c) => run({ cores: c, cpus: c, end: NOW + 30 * MIN })), ...o });
  const head = job({ cores: 8, minutes: 10, submitted: NOW - 400_000 });
  const r = plan([head], [lap()], fixed(), NOW);
  assert.ok(r.placed[0].start > NOW, 'waits: 4 CPUs free');
  assert.deepEqual(whyOf(r, head).find((b) => b.kind === 'cpus'), { machine: 'tower', cores: 8, kind: 'cpus', needs: 8, free: 4, until: NOW + 30 * MIN });
  // A machine with no sets (no cpus) keeps the overbook as it was: 30 + 6 - 28 = 8.
  assert.equal(plan([head], [lap({ cpus: null })], fixed(), NOW).placed[0].start, NOW);
  // The 5-minute rule's shrunk holds: 10 cores held, but their sets keep 26 CPUs: an 8 waits.
  const shrunk = lap({ overbook: null, running: [run({ cores: 10, cpus: 26, end: NOW + 30 * MIN })] });
  assert.ok(plan([job({ cores: 8 })], [shrunk], fixed(), NOW).placed[0].start > NOW);
  assert.equal(plan([job({ cores: 6 })], [shrunk], fixed(), NOW).placed[0].start, NOW);
  // A 5 takes 5 CPUs, one thread of a pair among them: with 28 held, 4 free, it waits; with 27 it starts.
  const odd = (held) => lap({ overbook: null, running: [run({ cores: 20, cpus: held, end: NOW + 30 * MIN })] });
  assert.ok(plan([job({ cores: 5 })], [odd(28)], fixed(), NOW).placed[0].start > NOW);
  assert.equal(plan([job({ cores: 5 })], [odd(27)], fixed(), NOW).placed[0].start, NOW);
  // What this plan placed holds its CPUs too: two 6s on 10 free CPUs (a shrunk hold: the cores fit), the second waits.
  const two = [job({ cores: 6 }), job({ lane: 'y', cores: 6 })];
  const p = plan(two, [lap({ overbook: null, running: [run({ cores: 10, cpus: 22, end: NOW + 30 * MIN })] })], fixed(), NOW).placed;
  assert.deepEqual(p.map((x) => x.start === NOW), [true, false]);
  // A CI hold has no set (its CI job runs outside jobq's processes): no CPUs. 2 free, both start.
  const full = lap({ overbook: null, running: [run({ cores: 10, cpus: 30, end: NOW + 30 * MIN })] });
  assert.equal(plan([job({ kind: 'ci', cores: 6 })], [full], fixed(), NOW).placed[0].start, NOW);
  // One this plan placed takes none either: the 2 free CPUs stay for the job after it.
  assert.deepEqual(plan([job({ kind: 'ci', cores: 2 }), job({ lane: 'y', cores: 2 })], [full], fixed(), NOW).placed.map((x) => x.start === NOW), [true, true]);
  // A set is never more than the machine's CPUs (the worker's is then every CPU): an 8 on 4 starts.
  assert.equal(plan([job({ cores: 8 })], [lap({ budget: 8, loadMax: 8, busy: 0, cpus: 4, overbook: null, running: [] })], fixed(), NOW).placed[0].start, NOW);
  // The overbook takes no CPU a set holds, and under sets it never cuts a job's cores (#282): 7 free (a
  // set of 25 from before), under the 8 the budget's room and its cost would give: it waits.
  assert.ok(plan([head], [lap({ running: [run({ cores: 28, cpus: 25, end: NOW + 30 * MIN })] })], fixed(), NOW).placed[0].start > NOW);
});

// #282: under a CPU set a run never passes its cap (#268), so an overbook that cut a job's cores would
// hold it there its whole run (a laptop's gates on 15 Dec: 6 of 12, 64 % starved). With sets a job
// starts at its full cost or waits, and its row says why; the overbook still takes it past the budget
// onto CPUs no set holds. A machine with no sets keeps lane's rule (the test above).
test('CPU sets: the overbook starts a job at its full cost or not at all (#282)', () => {
  const lap = (held, o = {}) => machine({ budget: 30, loadMax: 30, threads: 32, busy: 10, cpus: 32, overbook: { after: 180, cores: 6 }, running: [run({ cores: held, cpus: held, end: NOW + 30 * MIN })], ...o });
  const gate = job({ lane: 'release', kind: 'gate', cores: 12, minutes: 40, submitted: NOW - 400_000 });
  // 26 held, 6 CPUs free: it waits for 12, and says so.
  const r = plan([gate], [lap(26)], fixed(), NOW);
  assert.ok(r.placed[0].start > NOW, 'waits for its full set');
  assert.deepEqual(whyOf(r, gate).find((b) => b.kind === 'cpus'), { machine: 'tower', cores: 12, kind: 'cpus', needs: 12, free: 6, until: NOW + 30 * MIN });
  // 20 held, 12 free, 2 of them past the budget (30 - 20 = 10): the overbook starts it now on all 12.
  const p = plan([gate], [lap(20)], fixed(), NOW).placed[0];
  assert.deepEqual([p.start, p.cores, p.overbooked], [NOW, 12, true]);
  // Its room past the budget short of its cost (overbook 1: 30 + 1 - 20 = 11): it waits.
  assert.ok(plan([gate], [lap(20, { overbook: { after: 180, cores: 1 } })], fixed(), NOW).placed[0].start > NOW);
  // With no sets, lane's rule as before: 30 + 6 - 26 = 10 of its 12.
  const q = plan([gate], [lap(26, { cpus: null })], fixed(), NOW).placed[0];
  assert.deepEqual([q.start, q.cores, q.overbooked], [NOW, 10, true]);
});

test('sizes: a job with no ask reserves at least its kind\'s cost, and its source says so (#268); one with an ask never does (#396)', () => {
  const runs = Array.from({ length: 5 }, (_, i) => ({ ...shapes('npx vp test a'), kind: 'unit', machine: 'tower', ms: 60_000, peak: 2, recorded: true, job: 900 + i }));
  const kind = Array.from({ length: 3 }, (_, i) => ({ ...shapes(`npx vp test k${i}`), kind: 'unit', machine: 'tower', ms: 60_000, peak: 7, recorded: true, job: 950 + i }));
  const est = makeEstimator([...kind, ...runs]);
  const j = job({ cmd: 'npx vp test a', kind: 'unit' }); // a job's keys are its command's (#308)
  assert.equal(est.kindCost('unit'), 7);
  assert.deepEqual([est.cores(j), est.coresFrom(j)], [7, 'history, recorded, at its kind\'s 7']);
  assert.deepEqual([est.cores({ ...j, cores: 3 }), est.coresFrom({ ...j, cores: 3 })], [2, 'history, recorded']);
  // An estimate stays the submitter's own (#66).
  const e = job({ cmd: 'npx vp test new', kind: 'unit', cores: 3 });
  assert.deepEqual([est.cores(e), est.coresFrom(e)], [3, 'estimate']);
});

// #396: a build fills every core it gets, so one that ran on 8 peaked at 8, was sized 8 again whatever it
// asked, and never came down (trial run #4015: asked 4, got 8 from five runs, three of them on 8).
test('sizes: what a job asks for is the most it holds: history lowers an ask, never raises it, and says when its runs used it all (#396)', () => {
  const runs = (caps, peak = (c) => c - 0.1) => caps.map((cap, i) => ({ ...shapes('tools/build.sh'), kind: 'build', machine: 'tower', ms: 60_000, peak: peak(cap), cap, recorded: true, job: 960 + i }));
  const size = (rows, cores) => { const e = makeEstimator(rows); const j = job({ cmd: 'tools/build.sh', kind: 'build', cores, minutes: 5 }); return [e.cores(j), e.coresFrom(j)]; };
  assert.deepEqual(size(runs([8, 8, 8, 8, 8]), 4), [4, 'estimate, asked 4, used all 4 in 5 of 5 runs']);
  assert.deepEqual(size(runs([8, 4, 4, 8, 8]), 4), [4, 'estimate, asked 4, used all 4 in 5 of 5 runs']);
  assert.deepEqual(size(runs([4, 4, 4, 4, 4]), 4), [4, 'history, recorded, asked 4, used all 4 in 5 of 5 runs']);
  // Peaks under the ask lower it, and nothing is said; two high ones of five keep the ask, unsaid too.
  assert.deepEqual(size(runs([8, 8, 8, 8, 8], () => 2.6), 4), [3, 'history, recorded']);
  assert.deepEqual(size([...runs([8, 8, 8], () => 2.6), ...runs([8, 8])], 4), [4, 'estimate']);
});

// #316 item 3: a learned pace per machine (and per tool), in place of the hand-set speed. Work done on
// two machines, like for like: a step key (or a whole shape of an untraced run) both ran, at like
// granted cores (within 25 %), each side's last 5 runs, 10 s or more of work a side; a machine's pace
// is the median over its 8 most recently run such keys against the reference, from 3; per tool from
// 3 of that tool's. The config's speed is only a seed for a machine with too little shared work.
const paceWorld = () => {
  let id = 50_000;
  let at = 0;
  const stepRows = [];
  const rows = [];
  // One traced run of one step: its command, machine, work, granted cores and when it ended.
  const step = (cmd, machine, ms, cap = 4, t = ++at, setup = null, kind = null) => stepRows.push({ job: ++id, attempt: 1, cmd, kind, machine, key: shapes(cmd).shape, ms, exit: 0, n: 1, start: 0, run: ms, cap, at: t, setup });
  // A key run on the tower and on another machine, 3 times each, the other `x` times as long.
  const pair = (key, machine, x, o = {}) => {
    for (let i = 0; i < 3; i++) step(key, 'tower', o.towerMs ?? 60_000, o.towerCap ?? 4, ++at, null, o.towerKind ?? o.kind ?? null);
    for (let i = 0; i < 3; i++) step(key, machine, (o.towerMs ?? 60_000) * x, o.cap ?? 4, ++at, o.setup ?? null, o.kind ?? null);
  };
  return { stepRows, rows, step, pair, id: () => id, at: () => ++at };
};
const est10 = (e, machine, cmd = 'brand new thing') => e.duration(job({ cmd, kind: 'unit', minutes: 10 }), machine);

test('pace (#316): a machine\'s pace is the median of its 8 most recently run keys shared with the reference, and scales a stated estimate', () => {
  const w = paceWorld();
  for (let i = 0; i < 15; i++) w.pair(`npx vp test src/old${i}`, 'pad', 4); // before the pad changed
  for (let i = 0; i < 15; i++) w.pair(`npx vp test src/new${i}`, 'pad', 2);
  const e = makeEstimator(w.rows, { tower: 1, pad: 3 }, w.stepRows);
  assert.deepEqual(est10(e, 'pad'), { ms: 20 * MIN, p90: 20 * MIN, source: 'estimate × pad pace 2', runs: 0 });
  assert.deepEqual(est10(e, 'tower'), { ms: 10 * MIN, p90: 10 * MIN, source: 'estimate', runs: 0 }); // the reference: as stated
  // A job with no estimate: its kind's default, paced the same way.
  assert.equal(e.duration(job({ cmd: 'brand new thing', kind: 'unit' }), 'pad').source, 'default × pad pace 2');
});

// #324: a PC moved from Docker on Windows to WSL; its Docker-era keys held its pace back for days.
test('pace (#324): a setup change drops the old setup\'s keys; its old pace seeds until 3 keys under the new', () => {
  const w = paceWorld();
  for (let i = 0; i < 15; i++) w.pair(`npx vp test src/old${i}`, 'pad', 4, { setup: 'win32 docker 32c 64G' });
  for (let i = 0; i < 2; i++) w.pair(`npx vp test src/new${i}`, 'pad', 2, { setup: 'linux systemd wsl 32c 16G' });
  const two = makeEstimator(w.rows, { tower: 1, pad: 3 }, w.stepRows);
  assert.equal(est10(two, 'pad').ms, 40 * MIN);
  assert.deepEqual(two.paces().machines.pad, { pace: 4, from: 'old setup', keys: 8, now: 2 });
  w.pair('npx vp test src/new2', 'pad', 2, { setup: 'linux systemd wsl 32c 16G' });
  const three = makeEstimator(w.rows, { tower: 1, pad: 3 }, w.stepRows);
  assert.equal(est10(three, 'pad').ms, 20 * MIN); // its 3 new keys alone (main: 5 old of its 8 most recent, 4)
  assert.equal(three.paces().machines.pad.from, 'learned');
});

test('pace (#316): only like cores (within 25 %), 10 s of work a side, and a traced run never again as a whole shape', () => {
  const base = () => {
    const w = paceWorld();
    for (let i = 0; i < 15; i++) w.pair(`npx vp test src/k${i}`, 'pad', 2);
    return w;
  };
  // Granted 12 on the tower, 4 on the pad: core count, not the machine. 5 against 4 is like (25 %).
  const cores = base();
  for (let i = 0; i < 8; i++) cores.pair(`npx vp test src/d${i}`, 'pad', 2, { towerCap: 5, cap: 4 });
  for (let i = 0; i < 8; i++) cores.pair(`npx vp test src/c${i}`, 'pad', 10, { towerCap: 12, cap: 4 });
  assert.equal(est10(makeEstimator(cores.rows, { tower: 1, pad: 3 }, cores.stepRows), 'pad').ms, 20 * MIN);
  // The pad ran a key at 4 cores and at 12, the tower at 4 only: its 12-core runs have no like pair.
  for (let i = 0; i < 8; i++) {
    const key = `npx vp test src/g${i}`;
    for (let k = 0; k < 8; k++) cores.step(key, 'tower', MIN, 4); // (the tower still runs most: the reference)
    for (let k = 0; k < 2; k++) cores.step(key, 'pad', 2 * MIN, 4);
    for (let k = 0; k < 4; k++) cores.step(key, 'pad', 10 * MIN, 12);
  }
  assert.equal(est10(makeEstimator(cores.rows, { tower: 1, pad: 3 }, cores.stepRows), 'pad').ms, 20 * MIN);
  // Under 10 s of work on the tower: a second's noise, not a pace.
  const short = base();
  for (let i = 0; i < 8; i++) short.pair(`npx vp test src/s${i}`, 'pad', 5, { towerMs: 2_000 });
  assert.equal(est10(makeEstimator(short.rows, { tower: 1, pad: 3 }, short.stepRows), 'pad').ms, 20 * MIN);
  // A traced job's whole run is its steps again: its shape is no second key.
  const whole = base();
  const traced = whole.id();
  for (let i = 0; i < 8; i++) {
    const shape = `npx vp test src/w${i}`;
    for (const [machine, ms] of [['tower', 60_000], ['pad', 600_000]]) for (let k = 0; k < 3; k++) whole.rows.push({ ...shapes(shape), cmd: shape, kind: 'unit', machine, ms, cap: 4, job: traced, at: whole.at(), recorded: true });
  }
  assert.equal(est10(makeEstimator(whole.rows, { tower: 1, pad: 3 }, whole.stepRows), 'pad').ms, 20 * MIN);
  // An untraced run's whole shape is a key like any (its work: less the machine's start-up, none here).
  const untraced = base();
  for (let i = 0; i < 16; i++) {
    const shape = `npx vp test src/u${i}`;
    for (const [machine, ms] of [['tower', 60_000], ['pad', 600_000]]) for (let k = 0; k < 3; k++) untraced.rows.push({ ...shapes(shape), cmd: shape, kind: 'unit', machine, ms, cap: 4, at: untraced.at(), recorded: true });
  }
  assert.equal(est10(makeEstimator(untraced.rows, { tower: 1, pad: 3 }, untraced.stepRows), 'pad').ms, 100 * MIN);
});

test('pace (#316): per tool from 3 of its keys, else all keys; under 3 shared keys, through one learned machine, else the seed', () => {
  const w = paceWorld();
  for (let i = 0; i < 3; i++) w.pair(`dotnet test tests/T${i}`, 'pad', 3);
  for (let i = 0; i < 2; i++) w.pair(`npx playwright test p${i}.spec.ts`, 'pad', 5);
  for (let i = 0; i < 12; i++) w.pair(`npx vp test src/k${i}`, 'pad', 2);
  // The mac shares 3 keys with the pad (1.5x its time) and none with the tower.
  for (let i = 0; i < 3; i++) for (const [m, ms] of [['pad', 60_000], ['mac', 90_000]]) for (let k = 0; k < 3; k++) w.step(`npx vp test m${i}`, m, ms);
  // The box shares 2 keys with the tower: too few.
  for (let i = 0; i < 2; i++) w.pair(`npx vp test b${i}`, 'box', 7);
  for (let k = 0; k < 10; k++) w.step('npx vp test solo', 'tower', MIN); // the tower runs most: the reference
  const e = makeEstimator(w.rows, { tower: 1, pad: 3, mac: 4, box: 5 }, w.stepRows);
  assert.equal(est10(e, 'pad', 'dotnet test tests/New').ms, 30 * MIN); // dotnet's own 3, from 3 keys
  assert.equal(est10(e, 'pad', 'npx playwright test new.spec.ts').ms, 20 * MIN); // 2 playwright keys: all keys' 2
  assert.equal(est10(e, 'mac').ms, 30 * MIN); // the pad's 2 × the mac's 1.5 on the pad
  assert.deepEqual(est10(e, 'box'), { ms: 50 * MIN, p90: 50 * MIN, source: 'estimate × box pace 5', runs: 0 }); // its seed
  // History run only on the pad, priced on the mac: by the two paces (1.5x).
  for (let k = 0; k < 3; k++) w.rows.push({ ...shapes('npx vp check'), cmd: 'npx vp check', kind: 'unit', machine: 'pad', ms: 4 * MIN, cap: 4, at: w.at(), recorded: true });
  const h = makeEstimator(w.rows, { tower: 1, pad: 3, mac: 4, box: 5 }, w.stepRows);
  assert.equal(h.duration(job({ cmd: 'npx vp check', kind: 'unit' }), 'mac').ms, 6 * MIN);
  // What the page shows: each machine's pace, where it came from, and from how many keys.
  assert.deepEqual(h.paces(), {
    ref: 'tower',
    scale: 1,
    machines: {
      tower: { pace: 1, from: 'reference' },
      pad: { pace: 2, from: 'learned', keys: 8, tools: { 'npx vp test': { pace: 2, keys: 8 }, 'dotnet test': { pace: 3, keys: 3 } } },
      mac: { pace: 3, from: 'through pad', keys: 3 },
      box: { pace: 5, from: 'seed', keys: 2 },
    },
  });
});

test('pace (#316): the reference and its scale are given (the server keeps them): --minutes means the scale × the reference\'s time', () => {
  const w = paceWorld();
  for (let i = 0; i < 15; i++) w.pair(`npx vp test src/k${i}`, 'pad', 2);
  // Before any is given: the machine with the most runs, at its seed.
  assert.equal(makeEstimator(w.rows, { tower: 1, pad: 3 }, w.stepRows).paces().ref, 'tower');
  // The pad is the reference now, with the scale it took over: a stated job means what it meant.
  const e = makeEstimator(w.rows, { tower: 1, pad: 3 }, w.stepRows, { machine: 'pad', scale: 2 });
  assert.deepEqual(est10(e, 'pad'), { ms: 20 * MIN, p90: 20 * MIN, source: 'estimate × pad pace 2', runs: 0 });
  assert.equal(est10(e, 'tower').ms, 10 * MIN);
  assert.deepEqual(e.paces().machines.tower, { pace: 1, from: 'learned', keys: 8, tools: { 'npx vp test': { pace: 1, keys: 8 } } });
});

// #357 (#355, job 1671): a stated estimate is priced at the machine's pace for its kind before its
// overall pace: like for like, from the keys both machines ran in jobs of that kind (PACE.min of
// them), never from the kind's mix of jobs (the pad's heavy checks against the laptop's quick ones).
test('pace (#357): a kind\'s own shared keys price a stated estimate before the overall pace; never an unlike mix', () => {
  const w = paceWorld();
  for (let i = 0; i < 8; i++) w.pair(`npx vp test src/k${i}`, 'mac', 0.5); // the mac's overall pace: 0.5
  const est = () => makeEstimator(w.rows, { tower: 1, mac: 1 }, w.stepRows, { machine: 'tower', scale: 1 });
  const m = job({ cmd: 'echo x | base64 -d > /tmp/r6c-$$.sh && bash /tmp/r6c-$$.sh', kind: 'measure', needs: ['browser'], exclusive: true, cores: 6, minutes: 45 });
  const check = job({ cmd: 'bash /tmp/c.sh', kind: 'check', minutes: 10 });
  // An unlike mix: each machine's checks and measures are its own (no key both ran), the mac's at
  // four times the tower's time; and a key both ran, but as a measure on one and a check on the other.
  // Each stated 40 min: the mac's took all of it, the tower's a quarter (#358 read that as pace 4).
  for (let i = 0; i < 20; i++) {
    const [kind, cmd] = i < 10 ? ['measure', `bash /tmp/m${i}.sh`] : ['check', `node --test heavy${i}.test.mjs`];
    w.rows.push({ ...shapes(cmd), cmd, kind, machine: i % 2 ? 'mac' : 'tower', ms: (i % 2 ? 40 : 10) * MIN, minutes: 40, asked: 4, cap: 4, job: 90_000 + i, at: w.at(), recorded: true });
  }
  for (let i = 0; i < 3; i++) w.pair(`bash tools/build${i}.sh`, 'mac', 4, { kind: 'measure', towerKind: 'check' });
  // (the later keys move the overall pace too: only where it comes from is asserted)
  const from = (j) => est().duration(j, 'mac', 8).source;
  assert.equal(from(m), 'estimate × mac pace 0.5');
  assert.equal(from(check), 'estimate × mac pace 0.5');
  // Two keys of measures both ran, at the tower's time: too few; the third prices it.
  for (let i = 0; i < 2; i++) w.pair(`npx playwright test perf${i}.spec.ts`, 'mac', 1, { kind: 'measure' });
  assert.doesNotMatch(from(m), /measure/);
  w.pair('npx playwright test perf2.spec.ts', 'mac', 1, { kind: 'measure' });
  const e = est();
  assert.deepEqual(e.duration(m, 'mac', 8), { ms: 45 * MIN, p90: 45 * MIN, source: 'estimate × mac pace 1 (measure, 3 keys)', runs: 0 });
  assert.doesNotMatch(e.duration(check, 'mac').source, /check/); // checks: still no like pair
  // The 1671 shape: an exclusive measure, a busy mac, an idle tower; at the mac's measure pace it goes to the tower.
  const busyMac = machine({ name: 'mac', budget: 8, running: [run({ cores: 8, browser: true, end: NOW + 8 * MIN })] });
  const p = plan([m], [machine(), busyMac], e, NOW).placed[0];
  assert.deepEqual([p.machine, p.start], ['tower', NOW]);
});

// #339: GPU pages. A machine's GPU draws gpuPages browser pages at once; a job states its own
// (gpuPages). --prefers gpu is a wish: among the machines that can start it now, one with its pages
// free wins; else it starts at once without, and says why. --needs gpu waits for its pages.
const gpuBox = (o = {}) => machine({ needs: ['browser', 'gpu'], gpuPages: 8, ...o });
const wantsGpu = (o = {}) => job({ needs: ['browser'], prefers: ['gpu'], gpuPages: 5, ...o });
const placeOf = (r, j) => r.placed.find((p) => p.id === j.id);

test('#339 --prefers gpu: the machine that can start it now with its pages free wins, even one that would end later; the pages count for the next job', () => {
  const pc = gpuBox({ name: 'pc' });
  const lap = machine({ name: 'laptop' });
  const a = wantsGpu();
  const b = wantsGpu();
  const r = plan([a, b], [pc, lap], fixed({ pc: 2 }), NOW); // the pc is slower: without the GPU the laptop wins
  const [pa, pb] = [placeOf(r, a), placeOf(r, b)];
  assert.deepEqual([pa.machine, pa.start, pa.gpu, pa.noGpu], ['pc', NOW, 5, undefined]);
  assert.deepEqual([pb.machine, pb.start, pb.gpu], ['laptop', NOW, 0]);
  assert.deepEqual(pb.noGpu, { kind: 'full', needs: 5, full: [{ machine: 'pc', taken: 5, max: 8 }] });
  // A job that wants no GPU is placed as before, with no GPU words.
  const c = job();
  const pc2 = placeOf(plan([c], [pc, lap], fixed({ pc: 2 }), NOW), c);
  assert.deepEqual([pc2.machine, pc2.gpu, pc2.noGpu], ['laptop', undefined, undefined]);
});

test('#339 --prefers gpu never waits for a GPU: pages taken by a running job, or a GPU machine with no cores now, start it without; too many pages for any', () => {
  const lap = machine({ name: 'laptop' });
  // The pc's GPU: 6 of 8 pages held by a running job.
  const busy = gpuBox({ name: 'pc', running: [run({ browser: true, gpu: 6, end: NOW + 20 * MIN })] });
  const a = wantsGpu({ gpuPages: 4 });
  const pa = placeOf(plan([a], [busy, lap], fixed(), NOW), a);
  assert.deepEqual([pa.start, pa.gpu, pa.noGpu], [NOW, 0, { kind: 'full', needs: 4, full: [{ machine: 'pc', taken: 6, max: 8 }] }]);
  // Its pages free, but not its cores: it starts now on the laptop, without.
  const full = gpuBox({ name: 'pc', budget: 8, running: [run({ cores: 8, end: NOW + 20 * MIN })] });
  const b = wantsGpu();
  const pb = placeOf(plan([b], [full, lap], fixed(), NOW), b);
  assert.deepEqual([pb.machine, pb.start, pb.gpu, pb.noGpu], ['laptop', NOW, 0, { kind: 'none' }]);
  // More pages than any machine's GPU draws.
  const c = wantsGpu({ gpuPages: 9 });
  const pc = placeOf(plan([c], [gpuBox({ name: 'pc' }), lap], fixed(), NOW), c);
  assert.deepEqual([pc.start, pc.gpu, pc.noGpu], [NOW, 0, { kind: 'big', needs: 9, most: 8 }]);
  // No GPU anywhere is none, never "the most a machine has is 0".
  const d = wantsGpu({ gpuPages: 9 });
  assert.deepEqual(placeOf(plan([d], [lap], fixed(), NOW), d).noGpu, { kind: 'none' });
});

test('#339 --needs gpu waits for its pages, and says whose and until when; a machine whose GPU has too few pages, or none set, lacks it', () => {
  const pc = gpuBox({ name: 'pc', running: [run({ browser: true, gpu: 6, end: NOW + 10 * MIN })] });
  const a = job({ needs: ['browser', 'gpu'], gpuPages: 4 });
  const r = plan([a], [pc], fixed(), NOW);
  const pa = placeOf(r, a);
  assert.deepEqual([pa.start, pa.gpu], [NOW + 10 * MIN, 4]);
  assert.deepEqual(pa.why, [{ machine: 'pc', cores: 4, kind: 'gpu', taken: 6, max: 8, needs: 4, until: NOW + 10 * MIN }]);
  // Pages are counted where runs overlap: two of 4 fit 8 now, the third waits.
  const [x, y, z] = [1, 2, 3].map(() => job({ needs: ['browser', 'gpu'], gpuPages: 4 }));
  const r2 = plan([x, y, z], [gpuBox({ name: 'pc' })], fixed(), NOW);
  assert.deepEqual([x, y, z].map((j) => placeOf(r2, j).start), [NOW, NOW, NOW + 10 * MIN]);
  assert.equal(lacks(job({ needs: ['gpu'], gpuPages: 9 }), gpuBox()), 'has 8 GPU pages (it needs 9)');
  assert.equal(lacks(job({ needs: ['gpu'], gpuPages: 1 }), gpuBox({ gpuPages: 0 })), 'has no GPU pages (GPU pages not set)');
  assert.equal(lacks(job({ needs: ['gpu'], gpuPages: 8 }), gpuBox()), null);
  // A wish lacks nothing.
  assert.equal(lacks(wantsGpu({ gpuPages: 9 }), gpuBox()), null);
});

// The live laptop, 16 Dec: 1397, 1407 and 1447 (--needs gpu, 6 and 4 pages) each waited past the
// overbook's 180 s and were started by it beside 1372's 6 pages: 10 to 12 of 8.
test('#339 the overbook starts a --needs gpu job only when its pages are free there', () => {
  const lap = (gpu) => gpuBox({ name: 'laptop', budget: 30, loadMax: 30, threads: 32, busy: 10, browserMax: 6, overbook: { after: 180, cores: 6 }, running: [run({ browser: true, cores: 26, gpu, end: NOW + 30 * MIN })] });
  const a = job({ needs: ['browser', 'gpu'], gpuPages: 4, cores: 6, submitted: NOW - 400_000 });
  const full = placeOf(plan([a], [lap(6)], fixed(), NOW), a);
  assert.deepEqual([full.start, full.gpu, !!full.overbooked], [NOW + 30 * MIN, 4, false]);
  const free = placeOf(plan([a], [lap(4)], fixed(), NOW), a);
  assert.deepEqual([free.start, free.gpu, free.overbooked], [NOW, 4, true]);
});

// #377: a free GPU now wins only within GPU_SLACK (2) times the best option's time
// from now. The pad, free now with its pages but 3× slower, took a shard the mac (busy 26 min) would
// have ended ~2 h 54 min sooner.
test('#377 --prefers gpu: a start-now GPU wins only within 2× the best time; past it the usual choice, saying why', () => {
  const mac = () => gpuBox({ name: 'mac', budget: 12, running: [run({ cores: 12, end: NOW + 26 * MIN })] });
  const pad = gpuBox({ name: 'pad', budget: 12 });
  const shard = () => wantsGpu({ kind: 'spec', cores: 12, minutes: 60, gpuPages: 4 });
  // 3×: 180 min there against the mac's 26 + 60. The mac, with the GPU at its start.
  const a = shard();
  const pa = placeOf(plan([a], [mac(), pad], fixed({ pad: 3 }), NOW), a);
  assert.deepEqual([pa.machine, pa.start, pa.end, pa.gpu], ['mac', NOW + 26 * MIN, NOW + 86 * MIN, 4]);
  // 2× (120 ≤ 2 × 86): the free GPU now still wins, and its row says the bound.
  const b = shard();
  const pb = placeOf(plan([b], [mac(), pad], fixed({ pad: 2 }), NOW), b);
  assert.deepEqual([pb.machine, pb.start, pb.gpu], ['pad', NOW, 4]);
  assert.deepEqual(pb.beat, { machine: 'mac', start: NOW + 26 * MIN, end: NOW + 86 * MIN, onEnds: NOW + 120 * MIN, sooner: 'gpu', slack: 2 });
  // A machine with no GPU free now ends first; the free GPU, 3× slower, is passed over and named.
  const c = shard();
  const pc = placeOf(plan([c], [machine({ name: 'laptop', budget: 12 }), pad], fixed({ pad: 3 }), NOW), c);
  assert.deepEqual([pc.machine, pc.start, pc.gpu, pc.noGpu], ['laptop', NOW, 0, { kind: 'slow', machine: 'pad', slack: 2 }]);
});

// 21-23 Dec: 9 gates went to the pc for its free GPU while the plan had the laptop ending them 4-26 min
// sooner; gates done there took 52 min (median), 23 on the laptop. A job someone put first does not pay time for a GPU it only prefers.
test('--prefers gpu: a high or top priority job never ends later for a free GPU, and its row says so', () => {
  const place = (o, pace = 1.4) => {
    const j = wantsGpu({ kind: 'gate', cores: 12, minutes: 28, gpuPages: 4, ...o });
    return placeOf(plan([j], [machine({ name: 'laptop', budget: 12, running: [run({ cores: 12, end: NOW + 5 * MIN })] }), gpuBox({ name: 'pc', budget: 12 })], fixed({ pc: pace }), NOW), j);
  };
  // Free now on the pc with its GPU until ~39 min; the laptop, free in 5 min, ends it in 33.
  for (const priority of ['high', 'top']) {
    const p = place({ priority });
    assert.deepEqual([p.machine, p.start, p.gpu, p.noGpu], ['laptop', NOW + 5 * MIN, 0, { kind: 'slow', machine: 'pc', slack: 1, priority }]);
  }
  for (const priority of ['normal', 'background']) {
    const p = place({ priority });
    assert.deepEqual([p.machine, p.start, p.gpu, p.beat.sooner, p.beat.slack], ['pc', NOW, 4, 'gpu', 2]);
  }
  // Where it ends no later there, the GPU still wins.
  assert.deepEqual([place({ priority: 'high' }, 1.1).machine, place({ priority: 'high' }, 1.1).gpu], ['pc', 4]);
});

// #379 (#2227 behind #2235, 18 Dec): a job that waits past what blocks it now because a job planned
// first took its machine names that job and the order's reason: blockers() names only the first conflict.
test('#379 a waiting job names the job planned first on its machine, and why it goes first', () => {
  const mac = () => machine({ name: 'mac', budget: 8, browserMax: 1, running: [run({ lane: 'bugs', cores: 8, browser: true, end: NOW + MIN })] });
  const build = job({ lane: 'shop', kind: 'build', needs: ['browser'], cores: 8, minutes: 20, submitted: NOW - MIN });
  const measure = job({ lane: 'bugs', kind: 'measure', needs: ['dotnet'], cores: 8, minutes: 40, submitted: NOW - 32 * MIN });
  const r = plan([measure, build], [mac()], fixed(), NOW);
  assert.deepEqual(r.ordered.map((j) => j.id), [build.id, measure.id]); // lanes take turns: bugs has #2195 running
  const p = placeOf(r, measure);
  assert.equal(p.start, NOW + 21 * MIN);
  assert.deepEqual(p.why, [
    { machine: 'mac', cores: 8, kind: 'cores', needs: 8, free: 0, until: NOW + MIN },
    { machine: 'mac', kind: 'ahead', ids: [build.id], from: NOW + MIN, to: NOW + 21 * MIN, by: 'turn', lane: 'bugs', n: 1, other: 'shop', otherN: 0 },
  ]);
  // A higher priority goes first, and says so; alone, nothing is ahead of it.
  const urgent = job({ lane: 'bugs', priority: 'high', cores: 8, submitted: NOW });
  const later = job({ lane: 'bugs', cores: 8, submitted: NOW - 5 * MIN });
  const q = placeOf(plan([later, urgent], [mac()], fixed(), NOW), later);
  assert.deepEqual(q.why.find((w) => w.kind === 'ahead'), { machine: 'mac', kind: 'ahead', ids: [urgent.id], from: NOW + MIN, to: NOW + 11 * MIN, by: 'priority', priority: 'high' });
  const alone = job({ lane: 'bugs', cores: 8 });
  assert.equal(placeOf(plan([alone], [mac()], fixed(), NOW), alone).why.some((w) => w.kind === 'ahead'), false);
});
