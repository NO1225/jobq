// The planner: pure functions, no I/O. The server feeds it the queue, the machines and the history;
// it says where and when each waiting job is expected to run.
// Times are milliseconds since the epoch; durations are milliseconds.

export const PRIORITIES = ['top', 'high', 'normal', 'background'];
export const KINDS = ['check', 'unit', 'spec', 'build', 'measure', 'gate', 'mobile', 'ci'];
export const MAX_COST = 12; // no job reserves more cores than this (lane's LANE_MAX_COST)
export const CI_CORES = 6; // a CI hold: fixed, never trimmed, never learned
const SEED_CORES = { check: 3, unit: 4, spec: 6, build: 8, measure: 6, gate: 12, mobile: 8, ci: CI_CORES };
const SEED_MINUTES = { check: 2, unit: 5, spec: 10, build: 10, measure: 20, gate: 20, mobile: 20, ci: 15 };
const RECENT = 15; // runs a median or a percentile looks at
// A running job whose process tree uses under IDLE_CORES is near idle (#156): shown once it stays so
// for its window, the floor or twice its family's usual idle stretch (makeEstimator's idleWindow).
export const IDLE_CORES = 0.05;
export const IDLE_FLOOR = 10 * 60_000;
export const GPU_SLACK = 2; // #377: a preferred GPU wins at most this many times the best option's time from now
const IDLE_RUNS = 5; // from this many sampled runs a family's p90 stands; under it, its largest (#166, like peaks' 5)
const RECORDED_ENOUGH = 3; // fully recorded runs on a machine that price a key's time alone (#69)
const STEP_TIMES = 3; // a step's own times on a machine that price it (#139): two can be a cached build and a cold one
// A stated job's steps price stands on real history only (#69): each step's key with `here` runs on this
// machine, else `anywhere` on the one it is scaled from. Thinner is another job's guess, and the
// submitter's estimate stands (the rule: the estimate is the minimum, history wins).
const THICK = { here: 2, anywhere: 3 };
// A machine's pace (#316 item 3): learned from work two machines both ran, like for like. A key (a
// step's, or an untraced run's whole shape) counts at like granted cores (the larger at most `like`
// times the smaller), from each side's last `runs` runs, with `floor` ms of work a side or more; a
// machine's pace is the median over its `keys` most recently run such keys, from `min` of them.
export const PACE = { keys: 8, min: 3, runs: 5, floor: 10_000, like: 1.25 };
// #342: a pace is per like cores. A time from elsewhere (scaled, or a stated minute) on a machine that
// grants g of the c cores it was for takes (c/g)^fewer longer; never shorter on more cores.
// #350: the exponent is a kind's, learned from its keys run at two caps (makeEstimator's exponent());
// FEWER, from a laptop's gates at caps 6-12 (fits 0.33-0.95), until a kind has PACE.min such keys.
// ponytail: one figure per kind; per key once a key has its own runs at two caps.
export const FEWER = 0.5;
export const FEWER_MAX = 1.5; // #350: no kind learns more than this from a few noisy pairs
const fewer = (c, g, e = FEWER) => (c > 0 && g > 0 && c > g ? (c / g) ** e : 1);
const REMAINING = 60_000; // a job past its expected end is expected to need at least this much more
const EXCLUSIVE_IDLE = 4; // an exclusive job starts only with at most this many threads busy
export const PLAN_FIRST = 50; // only the first jobs in order are planned

// ---- shapes: what makes two jobs "the same job" for history
// Tokens, keeping quoted parts together and dropping the quotes.
export const tokens = (cmd) => (cmd.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((t) => t.replace(/"([^"]*)"|'([^']*)'/g, '$1$2'));
const bucket = (n) => (n <= 1 ? String(n) : n <= 5 ? '2-5' : '6+');

// Steps (#69): a command split on ; && || | and new lines outside quotes. What reads a pipe (the
// right side of a single |) reads output: it is left out. Each part: { text, join }, join the operator
// before it ('&&', '||', ';' for ; and a new line, '' first) (#139).
const split = (cmd) => {
  const parts = [];
  let cur = '';
  let q = null;
  let piped = false;
  let join = '';
  const end = (next) => {
    if (!piped) parts.push({ text: cur, join });
    cur = '';
    join = next;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      cur += c;
      if (c === q) q = null;
    } else if (c === "'" || c === '"') {
      q = c;
      cur += c;
    } else if (c === '|' && cmd[i + 1] !== '|') {
      end(join);
      piped = true;
    } else if (c === '\n' || c === ';' || c === '|' || (c === '&' && cmd[i + 1] === '&')) {
      const two = cmd[i + 1] === c && c !== '\n' && c !== ';';
      end(two ? c + c : ';');
      piped = false;
      if (cmd[i + 1] === c) i++;
    } else cur += c;
  }
  end();
  return parts;
};
const REDIRECT = /\d?>&\d|(?:&>>?|\d?>>?)\s*(?:"[^"]*"|[^\s'"])+|<<-?\s*\S+|<\s*[^\s'"]+/g;
// A word the shell fills in ($SPECS, "$@", `cat list`); a pattern's own $ (smoke$) is not one.
const FILLED = /`|\$[\w{(@*]/;
// Steps that are not the work: output filters, shell plumbing, a failure's echo and tail.
const NOISE = /^(echo|printf|ls|mkdir|cat|tail|head|grep|sed|awk|perl|rm|cd|cp|mv|tee|wc|cut|sort|uniq|tr|date|sleep|exit|true|false|test|\[|\[\[|\]|\]\]|\{|\}|\(|\)|for|do|done|then|else|fi|case|esac|read|local|set|unset|export|trap|source|\.|git|env|type|command|wait|kill|ps|uname|sw_vers|sysctl|system_profiler|[\w-]+\(\))$/;
const WORD = /^(~|\.{1,2})?\/?\w[\w.\/+@:-]*$/;
// dotnet flags that take a value (the value is not a target).
const DOTNET_VALUE = new Set(['-c', '--configuration', '--filter', '-f', '--framework', '-v', '--verbosity', '-l', '--logger', '-o', '--output', '-r', '--runtime', '-s', '--settings', '-a', '--arch', '--results-directory', '--blame-hang-timeout', '--collect']);

// What a job's title leaves out (#175 review 2), in one place. Titles only: a step's key, a command's
// shape and its history never use these.
const TITLE = {
  // A step that steers the script or prints a version, by its key: never the work.
  plumbing: /^(return|continue|break|shift)(\s|$)|\s(--?version|--info)$/,
  // A build: the work comes after it, so it is the title only when it is all there is.
  build: /^(build|dotnet build|npm run build)\b/,
  // A flag whose next word is its value (-c tests/e2e, --project chromium, -t "counts main"): no target.
  // The common list; a tool with its own (ssh -t, gzip -c take none) uses that instead (#214).
  valued: new Set(['-c', '--config', '--project', '--reporter', '--output', '--retries', '--timeout', '--max-failures', '--global-timeout', '--grep-invert', '--trace', '--tsconfig', '--browser', '-t', '-g', '--grep', '--test-name-pattern', '--test-reporter', '-p']),
  valuedBy: new Map([
    ['ssh', new Set(['-p', '-i', '-l', '-o', '-F', '-J', '-L', '-R', '-D', '-b', '-c', '-e', '-m', '-S', '-W', '-w', '-E', '-B', '-O', '-Q', '-I'])],
    ['gzip', new Set(['-S', '--suffix'])],
  ]),
  // A runner's word, never shown.
  runner: /^npx /,
};
// Whether a tool's flag takes the next word as its value, for titles: one rule (#214). A tool's own
// list where it has one; a script's long flags (--base main; a number is an argument); else the
// common list. A word that is itself a flag is never a value.
const takesValue = (tool, flag, next) => next != null && !next.startsWith('-')
  && (TITLE.valuedBy.get(tool)?.has(flag) ?? (/\.(sh|bash)$/.test(tool) ? /^--[^=]+$/.test(flag) && !/^\d+$/.test(next) : TITLE.valued.has(flag)));

const filteredPlaywright = (key) => / g=|\.spec\.[cm]?[jt]s:\d/.test(key);

// A Playwright step's --repeat-each in its fallback (#150): by the file-count buckets (2-5, 6+); none
// for no flag or 1; one not a number (a variable) as written, like w=.
const repeats = (r) => (r == null ? '' : !/^\d+$/.test(r) ? ` r=${r}` : Number(r) > 1 ? ` r=${bucket(Number(r))}` : '');

// Imported rows without a command can only be matched step by step. Old fallback
// keys sometimes folded several Playwright steps into one, losing that correspondence.
// A fallback from before #150 lacks the repeat its shape's r= says: it gets it here.
function importedFallback(shape, fallback) {
  const isPw = (step) => step.startsWith('playwright ');
  const exact = shape.split(' + ').filter(isPw);
  const parts = fallback.split(' + ');
  if (parts.filter(isPw).length !== exact.length) return null;
  let i = 0;
  return parts.map((step) => {
    if (!isPw(step)) return step;
    const key = exact[i++];
    const out = filteredPlaywright(key) ? step.replace('playwright files=', 'playwright filtered files=') : step;
    const r = repeats(key.match(/ r=(\S+)(?: w=\S+)?$/)?.[1]); // its own r=: the key's last part but w=
    return r && !/ r=/.test(out) ? out.replace(/( w=\S+)?$/, (w) => r + w) : out;
  }).join(' + ');
}

// A Playwright step: its filters (sorted; every word after `playwright test` that is no flag: a file, a
// folder, part of a name, #416), -g, --repeat-each and workers; its fallback: how many filters (0, 1,
// 2-5, 6+), filtered or whole, its repeats by the same buckets (#150), and workers. blind: a filter or
// -g the shell fills in, so its words do not say what it runs. was: its key by the rule before #416, whose
// filters were only *.spec.ts files: a run traced then has its times under that one.
function playwright(w, workers) {
  const files = [];
  const dirs = []; // its other filters: a folder, part of a name
  let g = null;
  let r = null;
  let shard = null;
  // A filter comes after `playwright test`, not in a wrapper's words (`pnpm exec`, `xvfb-run -a`), nor
  // after a lone &, where another command starts.
  let on = false;
  for (let i = 0; i < w.length; i++) {
    const t = w[i];
    if (t === '&') on = false;
    if (!on && /(^|\/)playwright$/.test(t)) {
      on = true;
      if (w[i + 1] === 'test') i++;
      continue;
    }
    const flag = (names) => {
      for (const n of names) {
        if (t === n) return w[++i] ?? '';
        if (t.startsWith(n + '=')) return t.slice(n.length + 1);
      }
      return null;
    };
    let v;
    if ((v = flag(['-g', '--grep'])) !== null) g = v;
    else if ((v = flag(['--repeat-each'])) !== null) r = v;
    else if ((v = flag(['--workers', '-j'])) !== null) workers = v;
    else if ((v = flag(['--shard'])) !== null) shard = v;
    else if (/\.spec\.[cm]?[jt]s(:\d+)*$/.test(t)) files.push(t);
    else if (TITLE.valued.has(t)) i++; // a flag's value (-c tests/e2e, --project chromium) is no target
    else if (on && /\w|\$[@*]/.test(t) && !t.startsWith('-')) dirs.push(t);
  }
  const wpart = workers ? ` w=${workers}` : '';
  const all = [...files, ...dirs].sort();
  const keyOf = (names) => ['playwright', ...names, g !== null ? `g=${g}` : '', r !== null ? `r=${r}` : ''].filter(Boolean).join(' ') + wpart;
  const key = keyOf(all);
  const filtered = filteredPlaywright(key);
  // The page's title (#175): its first file or folder by name, how many more, its -g, shard and
  // repeats; a `$` word is the shell's, not something to read.
  const shown = (v) => v !== null && !v.includes('$');
  const names = [...files.filter((f) => !f.includes('$')).map((f) => base(f).replace(/\.[cm]?[jt]s(?=:|$)/, '')), ...dirs.filter((d) => !d.includes('$')).map(base)];
  const title = [names[0] ?? 'playwright', names.length > 1 && `+ ${names.length - 1}`, shown(g) && `"${g}"`, shown(shard) && `shard ${shard}`].filter(Boolean).join(' ')
    + (Number(r) > 1 ? ` · ×${r}` : '');
  return { key, fb: `playwright${filtered ? ' filtered' : ''} files=${bucket(all.length)}${repeats(r)}${wpart}`, pw: true, title, blind: [...all, g ?? ''].some((t) => FILLED.test(t)), was: keyOf(files.sort()) };
}
const base = (p) => p.replace(/\/+$/, '').split('/').pop();

// One step's key: its tool and targets, after the env that chooses its work (#69): each NAME=value in
// front of it, by name; a value the shell fills in is NAME=$. A *WORKERS= is its w=. Its fallback key
// differs only for Playwright, and has no env: like jobs, whatever they chose. A trace shows no env
// (xtrace prints each assignment on a line of its own): its step goes by bareKey.
export function stepKeys(part, workers) {
  let w = tokens(part.replace(REDIRECT, ' '));
  if (/^[A-Za-z_]\w*=.*\$\(/.test(w[0] ?? '')) return []; // an assignment from a command's output: plumbing
  const env = [];
  let st = null;
  for (;;) {
    if (['env', 'exec', 'time', 'nohup', '{', '(', 'if', 'elif', 'while', 'until', '!', 'then', 'do', 'else'].includes(w[0])) w = w.slice(1);
    else if (w[0] === 'timeout') w = w.slice(2);
    else if (/^[A-Za-z_]\w*=/.test(w[0] ?? '')) {
      const m = w[0].match(/^\w*WORKERS=(\d+)$/); // a tool's workers setting, by its name's end
      if (m) workers = m[1];
      else if (!/^\w*WORKERS=/.test(w[0])) env.push(envWord(w[0]));
      w = w.slice(1);
    } else if (/^(bash|sh)$/.test(w[0] ?? '') && /^-l?c$/.test(w[1] ?? '')) {
      st = steps(w[2] ?? '', workers);
      break;
    } else break;
  }
  st ??= toolKeys(w, workers);
  if (!env.length) return st;
  const names = env.sort((a, b) => (a.split('=')[0] < b.split('=')[0] ? -1 : 1)).join(' ');
  return st.map((x) => ({ ...x, key: `${names} ${x.key}` }));
}
export const bareKey = (key) => key.replace(/^(?:[A-Za-z_]\w*=\S*\s)+/, '');
const envWord = (t) => {
  const i = t.indexOf('=');
  const v = t.slice(i + 1);
  return `${t.slice(0, i)}=${/[$`]/.test(v) ? '$' : v.replace(/\s+/g, '_')}`;
};
function toolKeys(w, workers) {
  // Not a command word (a comment, $VAR, arithmetic, a function's braces), noise, or a bare shell.
  if (!w.length || !WORD.test(w[0]) || NOISE.test(w[0]) || (/^(bash|sh)$/.test(w[0]) && w.length === 1)) return [];
  // A title shows no `$` word and never `npx` (#175 review).
  const one = (key, title = key) => [{ key, fb: key, title: title.split(' ').filter((t) => !t.includes('$')).join(' ').replace(TITLE.runner, '') }];
  const args = (from) => w.slice(from).filter((t) => !t.startsWith('-'));
  // For a title: the words from `from` that are no flag, no flag's value (by its tool's rule) and no `$` word.
  const real = (from, tool) => {
    const a = [];
    for (let i = from; i < w.length; i++) {
      if (w[i].startsWith('-')) i += takesValue(tool, w[i], w[i + 1]) ? 1 : 0;
      else if (!w[i].includes('$')) a.push(w[i]);
    }
    return a;
  };
  if (w.some((t) => /(^|\/)playwright$/.test(t))) return [playwright(w, workers)];
  if (w[0] === 'npx' && w[1] === 'vp') {
    if (w[2] !== 'test') return one(['npx', 'vp', w[2]].filter(Boolean).join(' ')); // check, fmt: not by their paths
    const paths = args(3).sort();
    return [{ key: ['npx vp test', ...paths].join(' '), fb: paths.length ? `npx vp test files=${bucket(paths.length)}` : 'npx vp test', title: ['vp test', ...real(3, 'vp').filter((p) => p !== 'run').sort()].join(' ') }];
  }
  if (w[0] === 'dotnet') {
    let target = null;
    let conf = null;
    let filter = null;
    for (let i = 2; i < w.length; i++) {
      if (w[i] === '-c' || w[i] === '--configuration') conf = w[++i];
      else if (/^(-c|--configuration)=/.test(w[i])) conf = w[i].split('=')[1];
      else if (w[i] === '--filter') filter = w[++i];
      else if (DOTNET_VALUE.has(w[i])) i++;
      else if (!w[i].startsWith('-') && target === null) target = w[i];
    }
    const fb = ['dotnet', w[1], target].filter(Boolean).join(' ');
    const said = (t) => t && !t.includes('$');
    const name = ['dotnet', w[1], said(target) && target].filter(Boolean).join(' ');
    // The exact key: its configuration and filter (#139: another filter is other tests); the fallback neither.
    // ponytail: so a filtered run's fallback is the whole project's key. A fallback prices only a job with
    // no estimate (#148), and every job states one (#66), so a "filtered" fallback would move only the idle
    // window (#261). Split it if fallbacks ever price stated jobs.
    const key = [fb, conf && `-c ${conf}`, filter && `--filter ${filter}`].filter(Boolean).join(' ');
    return [{ key, fb, title: said(filter) ? `${name} · ${filter}` : name }];
  }
  if (w[0] === 'npm') return one(w[1] === 'run' ? `npm run ${w[2] ?? ''}`.trim() : `npm ${w[1] ?? ''}`.trim());
  const script = (p) => p.replace(/^\.\//, '');
  // A script by its path, not its arguments; its title by its name and its arguments (a gate's PRs,
  // every one), read as any tool's (takesValue: a script's long flag takes a word, not a number).
  const named = (at) => [base(w[at]).replace(/\.(sh|bash)$/, ''), ...real(at + 1, base(w[at]))].join(' ');
  if (/^(bash|sh)$/.test(w[0]) && !w[1].startsWith('-')) return one(`${w[0]} ${script(w[1])}`, named(1));
  if (/\.(sh|bash)$/.test(w[0])) return one(script(w[0]), named(0));
  // Anything else: the tool by its name (the one npx runs) and its first real argument (#175 review 2).
  const tool = w[0] === 'npx' ? 1 : 0;
  return one(w.slice(0, 3).join(' '), [base(w[tool] ?? ''), ...real(tool + 1, base(w[tool] ?? '')).slice(0, 1)].join(' '));
}
// A here-document's end marker line is not a step. A step run from a variable (`$T`, `${T}`) that an
// earlier step set to quoted text (`T="npx playwright test …"`) is that text (#76).
// Work it cannot read is a step of its own, by its words, with `unread` (#405): a command from a variable
// or a file (`$P a.spec.ts`, `. ./run.txt`), and a call of a function the command defines (the trace times
// its body, never the call). No step price covers it.
// The page's title (titleOf) also reads a call of a shell function the command defines as the
// function's body, with the call's words for "$@" (fns: name → body); shapes never do.
const UNREAD = /^\s*(?:(?:[{(!]|if|then|do|else|elif|while|until|env|exec|time|[A-Za-z_]\w*=\S*)\s+)*((?:"?\$[\w{@]|(?:\.|source|eval)\s)[\s\S]*)$/;
const steps = (cmd, workers = null, fns = null) => {
  const ends = new Set([...cmd.matchAll(/<<-?\s*['"]?(\w+)['"]?/g)].map((m) => m[1]));
  const body = ends.size ? cmd.replace(/^[ \t]*(\w+)[ \t]*$/gm, (l, w) => (ends.has(w) ? '' : l)) : cmd;
  const vars = new Map();
  const own = new Set([...body.matchAll(/(?:^|[\n;&|])[ \t]*(\w+)[ \t]*\(\)[ \t]*\{/g)].map((m) => m[1]));
  let prev = null;
  return split(body).flatMap(({ text: p, join }) => {
    const st = part(p);
    if (!st.length) return st;
    // The same step right after a || (`a || a`, `a || { a; }`) is a retry (#139). Only right after: in
    // `a || rc=1; …; a` the || is the first a's, and the second a is a step of its own.
    if (join === '||' && st[0].key === prev?.key) st[0] = { ...st[0], retry: true };
    prev = st.at(-1);
    return st;
  });
  function part(p) {
    // A quoted value is read everywhere (#76). An unquoted one (SPEC=tests/e2e/x.spec.ts) for titles only
    // (#206): a shape keeps `$SPEC`, so no history key moves.
    const set = p.trim().match(/^([A-Za-z_]\w*)=(?:"([^"]*)"|'([^']*)'|([^\s"'$`;&|()<>]+))$/);
    if (set && (set[4] == null || fns)) vars.set(set[1], set[2] ?? set[3] ?? set[4]);
    const used = p.replace(/(^|\s)\$(?:\{(\w+)\}|(\w+))(?=\s|$)/g, (t, sp, a, b) => (vars.has(a ?? b) ? sp + vars.get(a ?? b) : t));
    const call = fns && used.match(/^\s*(?:(?:[{(!]|if|then|do|else|elif|while|until)\s+|[A-Za-z_]\w*=\S*\s+)*(\w+)(?:\s+([\s\S]*))?$/);
    if (call && fns.has(call[1])) {
      const rest = new Map([...fns].filter(([n]) => n !== call[1])); // a function that calls itself: once
      return steps(fns.get(call[1]).replace(/"\$[@*]"|\$[@*]/g, () => call[2] ?? ''), workers, rest);
    }
    const st = stepKeys(used, workers);
    if (!st.length) {
      const key = used.replace(REDIRECT, ' ').match(UNREAD)?.[1].trim().replace(/\s+/g, ' ');
      return key ? [{ key, fb: key, unread: true }] : st;
    }
    return st.map((x) => (own.has(bareKey(x.key).split(' ')[0]) ? { ...x, unread: true } : x));
  }
};

// What a command reads as, remembered by its text: always the same, so frozen. The prices are made anew
// after every job that ends, from every command in the history; reading them all again took 2 s each time.
const REMEMBER = 50_000; // commands; past it, from the start again
const remembered = (read) => {
  const known = new Map();
  return (cmd) => {
    let out = known.get(cmd);
    if (!out) {
      if (known.size >= REMEMBER) known.clear();
      out = read(cmd);
      if (Array.isArray(out)) out.forEach(Object.freeze);
      known.set(cmd, Object.freeze(out));
    }
    return out;
  };
};
const stepsOf = remembered((cmd) => steps(cmd));

// The keys the planner takes from a command: the only text of it a run's steps may send (#187).
export const planKeys = (cmd) => steps(cmd).map((x) => x.key);

// The text a title reads (#175 review): a here-document's lines are its text, not steps; each shell
// function `name() { … }`, at a line's start or after a ; & or | (#175 review 2), leaves the command
// and goes into fns, to be read where it is called.
function titleText(cmd, fns) {
  let s = cmd.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)?[ \t]*\2[ \t]*(?=\n|$)/g, '$3');
  const def = /(^|[\n;&|])[ \t]*(\w+)[ \t]*\(\)[ \t]*\{/g;
  let out = '';
  let from = 0;
  for (let m; (m = def.exec(s)); ) {
    let depth = 1;
    let q = null;
    let i = def.lastIndex;
    for (; i < s.length && depth; i++) {
      const c = s[i];
      if (c === '\\' && q !== "'") i++;
      else if (q) q = c === q ? null : q;
      else if (c === '"' || c === "'") q = c;
      else if (c === '{') depth++;
      else if (c === '}') depth--;
    }
    fns.set(m[2], s.slice(def.lastIndex, i - 1));
    out += s.slice(from, m.index) + m[1];
    from = def.lastIndex = i;
  }
  return out + s.slice(from);
}

// A family's steps (by: key or fb): every Playwright invocation, repeats included (#110); another tool's
// step once, however often it is written (#69). A retry (the same step again right after a ||) stays
// out for every tool, priced by how often it runs (the estimator, #139).
// ponytail: another tool's repeat counts once: the trace folds `a && a` into one row (n 2) with no time of
// its own, and counting each time, start-up out (#258), was no better in the replay (#259, #261). Count
// it each time if the trace ever times a repeat on its own.
function familySteps(st, by) {
  const seen = new Set();
  return st.filter((x) => {
    if (x.retry) return false;
    if (x.pw) return true;
    if (seen.has(x[by])) return false;
    seen.add(x[by]);
    return true;
  });
}

// { shape, fallback }: the command's family, each step's tool and targets in order.
// The fallback loosens each step: a Playwright or vp test step by its file count, dotnet without its
// configuration (none when nothing loosens). A command with no
// step it knows is its own family, all its words (#400): its first three were every sender's own front
// words, so one lane's quick look priced another's 40-minute measure.
export const shapes = remembered((cmd) => {
  const st = stepsOf(cmd);
  if (!st.length) return { shape: tokens(cmd).join(' '), fallback: null };
  const join = (by) => familySteps(st, by).map((x) => x[by]).join(' + ');
  // #416: a Playwright step whose filters the shell fills in: only the same words are the same job.
  const shape = join('key') + (st.some((x) => x.blind) ? ` in ${tokens(cmd).join(' ')}` : '');
  const fallback = join('fb');
  return { shape, fallback: fallback === shape ? null : fallback };
});

// A job's short name for the page (#175): its main step by its own title, a Playwright one first, a
// build only when it is all there is (the work comes after it), then how many other steps; a step said
// twice is one. Nothing that names the work (plumbing, a base64 blob): "–". The full command is a
// click away on the page.
export function titleOf(cmd) {
  const fns = new Map();
  const st = steps(titleText(cmd ?? '', fns), null, fns).filter((x) => !x.unread && !TITLE.plumbing.test(x.key));
  const titles = [...new Set([...st.filter((x) => x.pw), ...st.filter((x) => !x.pw)].map((x) => x.title))];
  const work = titles.filter((t) => !TITLE.build.test(t));
  const [main, ...more] = work.length ? work : titles;
  return !main ? '–' : main + (more.length ? ` · ${more.length} more step${more.length > 1 ? 's' : ''}` : '');
}

// A key's tools (#69 step 3), step by step: Playwright; `npx vp <sub>`; `dotnet <verb>`, `npm run`,
// `npx <tool>`; a script by its path; else the first word.
export function toolOf(key) {
  return key
    .split(' + ')
    .map((key) => {
      const w = key.split(' ');
      while (/^[A-Za-z_]\w*=/.test(w[0] ?? '')) w.shift(); // its env (#69): the same tool
      if (/playwright/.test(w.join(' '))) return 'playwright';
      if (w[0] === 'npx' && w[1] === 'vp') return w.slice(0, 3).join(' ');
      if (['dotnet', 'npm', 'npx', 'bash', 'sh'].includes(w[0])) return w.slice(0, 2).join(' ');
      return w[0];
    })
    .join(' + ');
}

const sorted = (xs) => [...xs].sort((a, b) => a - b);
const median = (xs) => {
  const s = sorted(xs);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct = (xs, p) => sorted(xs)[Math.floor(p * (xs.length - 1))];
// A planned end: the nearest-rank 90th percentile, the smallest time at least 90 % of the runs were done by.
// pct() rounds down: of two runs it is the shorter, of three the middle one, so a "p90" end was passed by half
// of the jobs with so few runs (23 Dec). One run is all it knows: half of the next still take longer.
const p90End = (xs) => sorted(xs)[Math.ceil(0.9 * xs.length) - 1];

// ---- order: lanes take turns
// Priority, then the job's turn in its lane at that priority (its running jobs count as turns
// taken), then the lane that started a job there longest ago (so when a lane's job ends, the other
// lanes still go before its next one), then submit time. A job moved to the front (the page) goes
// before all others of its priority, the latest move first.
// running: [{ lane, priority }]; lastStart: { "<priority>\0<lane>": ms }.
export function order(jobs, running = [], lastStart = {}) {
  const seen = new Map();
  for (const r of running) seen.set(`${r.priority}\0${r.lane}`, (seen.get(`${r.priority}\0${r.lane}`) ?? 0) + 1);
  const rank = new Map();
  for (const j of [...jobs].sort((a, b) => a.submitted - b.submitted || a.id - b.id)) {
    const k = `${j.priority}\0${j.lane}`;
    const n = seen.get(k) ?? 0;
    rank.set(j.id, n);
    seen.set(k, n + 1);
  }
  const p = (j) => PRIORITIES.indexOf(j.priority);
  const last = (j) => lastStart[`${j.priority}\0${j.lane}`] ?? 0;
  const out = [...jobs].sort((a, b) => p(a) - p(b) || (b.front ?? 0) - (a.front ?? 0) || rank.get(a.id) - rank.get(b.id) || last(a) - last(b) || a.submitted - b.submitted || a.id - b.id);
  // #379: why a goes before j, by these same keys (a waiting row names the job planned ahead of it).
  out.because = (a, j) => p(a) !== p(j) ? { by: 'priority', priority: a.priority }
    : (a.front ?? 0) !== (j.front ?? 0) ? { by: 'front' }
    : rank.get(a.id) !== rank.get(j.id) && a.lane !== j.lane ? { by: 'turn', lane: j.lane, n: rank.get(j.id), other: a.lane, otherN: rank.get(a.id) }
    : last(a) !== last(j) ? { by: 'lastStart', other: a.lane }
    : a.submitted < j.submitted ? { by: 'submitted' } : {};
  return out;
}

// ---- estimates
// rows: { shape, fallback, kind, machine, ms, peak, job?, cap?, overbooked? }, oldest
// first (peak: peak cores, may be null; cap: the cores it was given).
// speed: machine -> its seed pace (1 = a stated minute, 3 = three times as slow): only for a machine
// with too little work shared to learn its own (#316 item 3).
// stepRows (#139): the steps table's rows, { job, attempt, cmd, kind (its job's, #357), machine, key, ms, exit, n, start, run,
// cap?, at? }, in each run's order (start: from the command's start; run: the whole run's ms; cap: its
// granted cores; at: when it ended); they price a family's steps when it has no runs of its own, each
// machine's start-up (#251), and the paces.
// ref (#316): { machine, scale }, the pace reference the server keeps: a stated minute is scale × that
// machine's time. Without one, the machine with the most runs, at its seed.
export function makeEstimator(rows, speed = {}, stepRows = [], ref = null) {
  const runs = new Map(); // key\0machine -> [ms], for shapes and fallbacks alike
  const peaks = new Map(); // key -> [{ v, rec }]
  const kindPeaks = new Map(); // kind -> [peak]
  const idles = new Map(); // key -> [idle_ms]: a finished run's longest near-idle stretch (#156)
  const push = (map, k, v) => (map.get(k) ?? map.set(k, []).get(k)).push(v);
  // A row with its command is keyed again from it, so a key rule's change (#110, #139) moves old
  // rows too. One without (an import) keeps its keys; an imported Playwright fallback, folded, is read again.
  const shapeKeys = new Set();
  // #316: work two machines both ran, for the paces: key\0machine -> [{ v, cap, at, whole }]. A run's
  // whole shape only when it has no steps traced: a traced run's work is its steps'.
  const paceRuns = new Map();
  stepRows = stepRows.filter((s) => !NOISE.test(s.key.split(' ')[0])); // #438: a stored row of what is no step now
  const traced = new Set(stepRows.map((s) => s.job));
  const runsOn = new Map(); // machine -> its runs, for a reference when none is given
  const histJobs = new Set();
  const kindOf = new Map(); // key -> the kind its runs stated (#350)
  let order = 0; // a row's place in time when it has no `at` (a test's)
  for (const r of rows) {
    if (r.kind === 'ci') continue; // never learned
    const rec = !!r.recorded;
    let { shape, fallback } = r;
    if (r.cmd) ({ shape, fallback } = shapes(r.cmd));
    else if (shape?.includes('playwright') && fallback) fallback = importedFallback(shape, fallback);
    shapeKeys.add(shape);
    if (r.kind) for (const k of [shape, fallback]) if (k) kindOf.set(k, r.kind); // #350
    runsOn.set(r.machine, (runsOn.get(r.machine) ?? 0) + 1);
    if (r.job != null) histJobs.add(r.job);
    if (r.ms > 0 && !(r.job != null && traced.has(r.job))) push(paceRuns, `${shape}\0${r.machine}`, { v: r.ms, cap: r.cap ?? null, at: r.at ?? ++order, whole: true, setup: r.setup ?? null, kind: r.kind ?? null });
    // #282: an overbooked run's peak is the cap the overbook cut, not its need: no peak.
    const learns = !r.overbooked && r.peak > 0;
    for (const k of [shape, fallback]) {
      if (!k) continue;
      if (r.ms > 0) push(runs, `${k}\0${r.machine}`, { v: r.ms, rec, cap: r.cap ?? null });
      if (learns) push(peaks, k, { v: r.peak, rec });
      if (r.idle_ms != null) push(idles, k, r.idle_ms);
    }
    if (learns && r.kind) push(kindPeaks, r.kind, r.peak);
  }
  // A fully recorded run (#69: its command, commit and exit) is trusted over an older one: with
  // `enough` of them, a key is priced from those alone; with fewer, from all. rec: all were recorded.
  const trusted = (xs, enough) => {
    const r = xs.filter((x) => x.rec);
    const use = (r.length >= enough ? r : xs).slice(-RECENT);
    return { use, vs: use.map((x) => x.v), rec: use.every((x) => x.rec) };
  };
  const setName = (rec) => (rec ? 'recorded' : 'old');
  // Each step's times inside its runs (#139): the trace folds the same step in a row into one row of n
  // runs, so one time is its ms over the runs the command writes (a loop, written once: all of it). A
  // retry's failure share: of the runs where it is written, those where the step failed or ran again.
  const stepRuns = new Map(); // key\0machine -> [{ v, rec }]
  const retried = new Map(); // key -> [0 | 1]
  const startups = new Map(); // machine -> [ms], run by run (#251)
  for (let i = 0; i < stepRows.length; ) {
    const one = stepRows[i];
    let end = i;
    while (stepRows[end]?.job === one.job && stepRows[end].attempt === one.attempt) end++;
    // The command's steps, the same key in a row as one: { key, written, kept (no retry), retry }.
    const groups = [];
    for (const x of one.cmd ? stepsOf(one.cmd) : []) {
      let g = groups.at(-1);
      if (g?.key !== x.key) groups.push((g = { key: x.key, was: x.blind ? null : x.was, written: 0, kept: 0, retry: false }));
      g.written++;
      if (x.retry) g.retry = true;
      else g.kept++;
    }
    const run = stepRows.slice(i, end);
    // Its start-up (#251): the run's time outside its steps. The trace counts from the command's start,
    // so the slot's setup before it and the wrap-up after the last step read as one; a job has it once.
    // #438: only when every step the command writes was timed. One in a subshell is not, and its work
    // would read as start-up.
    const timed = new Set(run.flatMap((r) => r.key.split(' + ')));
    const whole = groups.every((g) => !g.kept || [g.key, bareKey(g.key), g.was].some((k) => timed.has(k)));
    if (whole && one.run > 0 && run.every((r) => r.start != null)) {
      const span = Math.max(...run.map((r) => r.start + r.ms)) - Math.min(...run.map((r) => r.start));
      if (one.run >= span) push(startups, one.machine, one.run - span);
    }
    let at = 0;
    for (const r of run) {
      // A trace's key has no env (#69): it is the next step that, without its env, is that key.
      const gi = groups.findIndex((g, j) => j >= at && (g.key === r.key || bareKey(g.key) === r.key || g.was === r.key));
      if (gi < 0) continue; // a key the command no longer writes (an older rule's) or no key of it
      at = gi + 1;
      const g = groups[gi];
      if (r.exit === 0) push(stepRuns, `${g.key}\0${r.machine}`, { v: r.ms / Math.min(r.n, g.written), rec: true, cap: one.cap ?? null });
      if (r.exit === 0) push(paceRuns, `${g.key}\0${r.machine}`, { v: r.ms / Math.min(r.n, g.written), cap: one.cap ?? null, at: one.at ?? ++order, whole: false, setup: one.setup ?? null, kind: one.kind ?? null });
      if (g.retry) push(retried, g.key, r.exit !== 0 || r.n > g.kept ? 1 : 0);
    }
    i = end;
  }
  for (const [k, xs] of stepRuns) if (xs.length < STEP_TIMES) stepRuns.delete(k);
  // A traced run with no history row (a test's) is a run of its machine too.
  for (const [job, m] of new Map(stepRows.map((x) => [x.job, x.machine]))) if (!histJobs.has(job)) runsOn.set(m, (runsOn.get(m) ?? 0) + 1);
  const stats = (k, m, from = runs) => {
    const xs = from.get(`${k}\0${m}`);
    if (!xs) return null;
    const { use, vs, rec } = trusted(xs, RECORDED_ENOUGH);
    const caps = use.map((x) => x.cap).filter((c) => c > 0);
    return { ms: median(vs), p90: p90End(vs), p10: pct(vs, 0.1), n: vs.length, rec, cap: caps.length ? median(caps) : null };
  };
  // A machine's start-up (#251): the median and p90 of its last runs', from STEP_TIMES of them; else none.
  const startupOf = new Map();
  const startup = (m) => {
    if (startupOf.has(m)) return startupOf.get(m);
    const xs = (startups.get(m) ?? []).slice(-RECENT);
    return startupOf.set(m, xs.length >= STEP_TIMES ? { ms: median(xs), p90: p90End(xs) } : { ms: 0, p90: 0 }).get(m);
  };
  // A whole run's work: its times less its machine's start-up.
  const work = (s, m) => {
    const su = startup(m).ms;
    return { ...s, ms: Math.max(0, s.ms - su), p90: Math.max(0, s.p90 - su) };
  };
  const machinesOf = new Map(); // key -> [machine]
  const stepMachines = new Map();
  for (const [map, of] of [[runs, machinesOf], [stepRuns, stepMachines]]) {
    for (const k of map.keys()) {
      const [s, m] = k.split('\0');
      push(of, s, m);
    }
  }
  // #316 item 3: each machine's pace in stated minutes, learned from work it shares with the reference.
  // A key's ratio on m against r: per granted cores on m, its last runs there against r's last runs at
  // like cores, each side's work median from PACE.floor; the median over m's cap groups. Most recent first.
  const machineNames = [...new Set([...Object.keys(speed), ...runsOn.keys()])];
  const refName = ref?.machine ?? [...machineNames].sort((x, y) => (runsOn.get(y) ?? 0) - (runsOn.get(x) ?? 0))[0] ?? null;
  const scale = ref?.scale ?? speed[refName] ?? 1;
  const like = (x, y) => (x == null || y == null ? x == null && y == null : Math.max(x, y) / Math.min(x, y) <= PACE.like);
  const keysOn = new Map(); // machine -> [key]
  // #324: a machine's setup now is its latest run's (the worker's fingerprint, stamped at its claim).
  const setupAt = new Map(); // machine -> { setup, at }
  const paceOn = new Map(); // #369: key -> [[machine, runs]], so a kind's exponent reads only its keys' runs
  for (const [k, xs] of paceRuns) {
    const [key, m] = k.split('\0');
    push(keysOn, m, key);
    push(paceOn, key, [m, xs]);
    for (const x of xs) if (!(setupAt.get(m)?.at > x.at)) setupAt.set(m, { setup: x.setup, at: x.at });
  }
  const setupOf = (m) => setupAt.get(m)?.setup ?? null;
  const shared = new Map();
  // #324: each side counts only its runs under its setup now, unless `old` (every run, the seed).
  // #357: with a kind, only runs of jobs of that kind, on both sides: like work, never a kind's mix.
  const keysVs = (m, r, old = false, kind = null) => {
    const id = `${m}\0${r}\0${old}\0${kind}`;
    if (shared.has(id)) return shared.get(id);
    const out = [];
    const w = (x, on) => (x.whole ? Math.max(0, x.v - startup(on).ms) : x.v);
    for (const key of keysOn.get(m) ?? []) {
      const now = (on) => (x) => (old || x.setup === setupOf(on)) && (!kind || x.kind === kind);
      const A = paceRuns.get(`${key}\0${m}`).filter(now(m));
      const B = paceRuns.get(`${key}\0${r}`)?.filter(now(r));
      if (!A.length || !B?.length) continue;
      const rs = [];
      for (const c of new Set(A.map((x) => x.cap))) {
        const a = A.filter((x) => x.cap === c).slice(-PACE.runs).map((x) => w(x, m));
        const b = B.filter((x) => like(x.cap, c)).slice(-PACE.runs).map((x) => w(x, r));
        if (!b.length) continue;
        const [ma, mb] = [median(a), median(b)];
        if (ma >= PACE.floor && mb >= PACE.floor) rs.push(ma / mb);
      }
      if (rs.length) out.push({ r: median(rs), at: Math.max(...A.map((x) => x.at)), tool: toolOf(key) });
    }
    out.sort((x, y) => y.at - x.at);
    return shared.set(id, out).get(id);
  };
  const paceOf = (list) => {
    const top = list.slice(0, PACE.keys);
    return top.length >= PACE.min ? { pace: median(top.map((x) => x.r)), keys: top.length } : null;
  };
  // A machine's pace in stated minutes (a stated minute takes `pace` minutes there): the reference's is
  // the scale; else learned against it, by the tool's own keys from PACE.min, else all its keys; else
  // through one learned machine; else its seed. { pace, from, keys?, tool? }.
  const units = new Map();
  // #324: learned under the setups now first; with too few keys there, the old setups' pace seeds it.
  // #357: by the kind's own keys (a stated price only) after the tool's own, before all keys.
  const unit = (m, tool = null, kind = null) => {
    const id = `${m}\0${tool}\0${kind}`;
    if (units.has(id)) return units.get(id);
    const find = (old = false) => {
      if (!refName) return { pace: speed[m] ?? 1, from: 'seed', keys: 0 };
      if (m === refName) return { pace: scale, from: 'reference' };
      const list = keysVs(m, refName, old);
      const t = tool && paceOf(list.filter((x) => x.tool === tool));
      if (t) return { pace: scale * t.pace, from: 'learned', keys: t.keys, tool: true };
      const k = kind && paceOf(keysVs(m, refName, old, kind));
      if (k) return { pace: scale * k.pace, from: 'kind', kind, keys: k.keys };
      const all = paceOf(list);
      if (all) return { pace: scale * all.pace, from: 'learned', keys: all.keys };
      for (const l of machineNames) {
        if (l === m || l === refName) continue;
        const pl = paceOf(keysVs(l, refName, old));
        const q = pl && paceOf(keysVs(m, l, old));
        if (q) return { pace: scale * pl.pace * q.pace, from: `through ${l}`, keys: q.keys };
      }
      return { pace: speed[m] ?? 1, from: 'seed', keys: list.length };
    };
    let u = find();
    if (u.from === 'seed') {
      const o = find(true);
      if (o.from !== 'seed') u = { ...o, from: 'old setup', now: u.keys };
    }
    return units.set(id, u).get(id);
  };
  // How much slower `to` runs than `from` (#69 step 3, #316): the two paces, by the key's tool.
  const ratio = (tool, to, from) => unit(to, tool).pace / unit(from, tool).pace;
  // #350: how a kind's work grows on fewer cores, (c/g)^e. Each key of the kind run at two caps (not
  // like ones: PACE.like), on one machine or on two with their paces divided out, gives
  // e = ln(t_fewer / t_more / pace ratio) / ln(c_more / c_fewer) per pair, each side its cap's work
  // median from PACE.floor; the key's figure is its pairs' median, the kind's the median over its keys
  // from PACE.min, kept in [0, FEWER_MAX] (never faster on fewer cores); else FEWER. { e, keys }.
  const exps = new Map();
  const exponent = (kind) => {
    if (exps.has(kind)) return exps.get(kind);
    const es = [];
    for (const [key, k] of kindOf) {
      if (k !== kind) continue;
      const at = []; // [machine, cap, work]
      for (const [m, xs] of paceOn.get(key) ?? []) {
        for (const c of new Set(xs.map((x) => x.cap).filter((c) => c > 0))) {
          const v = median(xs.filter((x) => x.cap === c).slice(-PACE.runs).map((x) => Math.max(0, x.v - startup(m).ms)));
          if (v >= PACE.floor) at.push([m, c, v]);
        }
      }
      const pairs = [];
      for (const [m1, c1, v1] of at) for (const [m2, c2, v2] of at) if (c2 / c1 > PACE.like) pairs.push(Math.log(v1 / v2 / ratio(toolOf(key), m1, m2)) / Math.log(c2 / c1));
      if (pairs.length) es.push(median(pairs));
    }
    const out = es.length >= PACE.min ? { e: Math.min(FEWER_MAX, Math.max(0, median(es))), keys: es.length } : { e: FEWER, keys: es.length };
    return exps.set(kind, out).get(kind);
  };
  const fewerFor = (kind, c, g) => fewer(c, g, exponent(kind).e);
  const fewerSaid = (kind, c, g) => { const x = exponent(kind); return `${+(+c).toFixed(1)}→${g} cores${x.keys >= PACE.min ? ` at ${kind}'s ${+x.e.toFixed(2)}` : ''}`; };
  // A key's work (#251: a whole run's less its machine's start-up; a step's own times are work) on
  // this machine, else on the machine with the most runs of it, scaled by its tool's pace on the two:
  // { ms, p90, n, rec, scaled, fewer? }, or null. cores (#342): what this machine grants it; fewer
  // than the cores its scaled time ran on take longer.
  // need (#69, THICK): the runs it takes here, else on the machine it is scaled from.
  const look = (k, machine, from = runs, of = machinesOf, need = { here: 1, anywhere: 1 }, cores = null) => {
    if (!k) return null;
    const off = (s, m) => (from === runs ? work(s, m) : s);
    const s = stats(k, machine, from);
    if (s?.n >= need.here) return off(s, machine);
    const other = (of.get(k) ?? []).filter((m) => m !== machine).map((m) => [m, stats(k, m, from)]).filter(([, x]) => x.n >= need.anywhere).sort((a, b) => b[1].n - a[1].n)[0];
    if (!other) return null;
    const w = off(other[1], other[0]);
    const f = fewerFor(kindOf.get(k), w.cap, cores);
    const scale = ratio(toolOf(k), machine, other[0]) * f;
    return { ...w, ms: w.ms * scale, p90: w.p90 * scale, scaled: true, ...(f > 1 && { fewer: fewerSaid(kindOf.get(k), w.cap, cores) }) };
  };
  // A key's whole run here: its runs on this machine as they ran, else its work elsewhere, scaled, with
  // this machine's start-up.
  const whole = (k, machine, cores) => {
    const s = k && stats(k, machine);
    if (s) return s;
    const w = look(k, machine, runs, machinesOf, undefined, cores);
    const su = startup(machine);
    return w && { ...w, ms: w.ms + su.ms, p90: w.p90 + su.p90 };
  };
  const kindCost = (kind) => {
    const ps = kindPeaks.get(kind);
    const c = ps?.length >= 3 ? Math.ceil(pct(ps.slice(-RECENT), 0.9)) : SEED_CORES[kind] ?? 3;
    return Math.max(1, Math.min(MAX_COST, c));
  };
  const clamp = (n) => Math.max(1, Math.min(MAX_COST, Math.ceil(n)));
  // Only the job's own history beats its submitter's estimate (#66): its shape's runs, or (for time)
  // the sum of its steps' own runs. Like jobs (the family's fallback, a step's fallback) stand in only
  // for a job with no estimate: one from before #66 (#148).
  // Whether the submitter estimated, one rule for time and cores (#154): either value. A job that gave one
  // only (from before #66) takes the other from its kind, never from like jobs.
  const stated = (job) => job.minutes > 0 || job.cores > 0;
  const keys = (job) => (stated(job) ? [job.shape] : [job.shape, job.fallback]);
  // #308: a job's keys from its command by today's rules, as history rows are; its stored shape is its
  // submit's rule. One with no command keeps the keys it has.
  const fresh = new Map();
  const keyed = (job) => {
    if (!job.cmd) return job;
    if (!fresh.has(job.cmd)) fresh.set(job.cmd, shapes(job.cmd));
    return { ...job, ...fresh.get(job.cmd) };
  };
  const sized = (j) => {
    const job = keyed(j);
    if (job.kind === 'ci') return [CI_CORES, 'ci'];
    for (const k of keys(job)) {
      const ps = k && peaks.get(k);
      if (!(ps?.length >= 5)) continue;
      const { use, vs, rec } = trusted(ps, 5);
      // #396: what a job asks for is the most it holds. A peak follows what a run was given (a build, a
      // test runner starts a thread per core), so history lowers an ask and never raises it. Only a job
      // with none (from before #66) takes at least its kind's cost (#268).
      const own = clamp(pct(vs, 0.9));
      const ask = job.cores > 0 ? clamp(job.cores) : null;
      const kc = ask ? 0 : kindCost(job.kind);
      const cores = ask ? Math.min(own, ask) : Math.max(own, kc);
      const full = use.filter((x) => x.v >= 0.9 * ask).length;
      const used = ask && full * 2 > use.length ? `, asked ${ask}, used all ${ask} in ${full} of ${use.length} runs` : '';
      if (own > ask && ask) return [ask, `estimate${used}`];
      return [cores, `history${k === job.shape ? '' : ', like jobs'}, ${setName(rec)}${kc > own ? `, at its kind's ${kc}` : ''}${used}`];
    }
    return job.cores > 0 ? [clamp(job.cores), 'estimate'] : [kindCost(job.kind), 'kind'];
  };
  return {
    // { ms (median: shown), p90 (planned), source, runs }. The shape's runs on this machine, else on
    // the machine with the most runs of it, scaled by the two speeds; then, for a job with no
    // estimate, the same for the fallback; then the sum of its steps' (#69, a step by its fallback
    // only with no estimate); then the submitter's estimate; then, for one with none, the kind's default.
    // History, once there, always beats the estimate, however wide its spread (#66).
    // cores (#342): what this machine grants it, when known; a time from elsewhere on fewer is longer.
    duration(j, machine, cores = null) {
      const job = keyed(j);
      for (const k of keys(job)) {
        const s = whole(k, machine, cores);
        if (s) return { ms: s.ms, p90: s.p90, source: `${s.scaled ? 'scaled' : 'history'}${k === job.shape ? '' : ', like jobs'}, ${setName(s.rec)}${s.fewer ? `, ${s.fewer}` : ''}`, runs: s.n };
      }
      // A family with no runs of its own: the sum of its steps' work, each by its times inside runs
      // (#139), else its own runs, else its fallback's; each retry by its price times its failure share;
      // and this machine's start-up once (#251).
      const all = job.cmd ? stepsOf(job.cmd) : [];
      const st = familySteps(all, 'key');
      let thin = false;
      if (st.length > 1) {
        // This machine's times before scaled ones: a scale across machines is the weakest guess.
        const price = (x, need) => {
          if (x.unread || x.blind) return null; // #405, #416: the sum would leave out what it runs
          const ps = [look(x.key, machine, stepRuns, stepMachines, need, cores), look(x.key, machine, runs, machinesOf, need, cores)].filter(Boolean);
          return ps.find((p) => !p.scaled) ?? ps[0] ?? (stated(job) ? null : look(x.fb, machine, runs, machinesOf, undefined, cores));
        };
        const need = stated(job) ? THICK : undefined;
        const parts = st.map((x) => price(x, need));
        thin = need && !parts.every(Boolean) && st.every((x) => price(x));
        if (parts.every(Boolean)) {
          const n = Math.min(...parts.map((p) => p.n));
          for (const x of all.filter((y) => y.retry)) {
            const p = price(x, need);
            const fails = retried.get(x.key);
            const share = fails ? fails.filter(Boolean).length / fails.length : 0;
            if (p && share) parts.push({ ...p, ms: p.ms * share, p90: p.p90 * share });
          }
          const sum = (k) => parts.reduce((a, p) => a + p[k], startup(machine)[k]);
          return { ms: sum('ms'), p90: sum('p90'), source: `steps, ${setName(parts.every((p) => p.rec))}`, runs: n };
        }
      }
      // A stated minute (or a kind's default) at this machine's pace (#316), by the job's tool.
      // #342: a stated minute is at the cores it asks; fewer here take longer.
      const asked = sized(job)[0];
      const f = fewerFor(job.kind, asked, cores);
      const un = unit(machine, job.shape ? toolOf(job.shape) : null, job.kind);
      const pace = un.pace;
      const u = pace * f;
      // #357: a kind's pace says so, and from how many runs.
      const paced = (src) => `${pace === 1 && un.from !== 'kind' ? src : `${src} × ${machine} pace ${+pace.toFixed(2)}${un.from === 'kind' ? ` (${un.kind}, ${un.keys} keys)` : ''}`}${f > 1 ? `, ${fewerSaid(job.kind, asked, cores)}` : ''}`;
      if (job.minutes > 0) return { ms: job.minutes * 60_000 * u, p90: job.minutes * 60_000 * u, source: `${paced('estimate')}${all.some((x) => x.blind) ? ', its Playwright filters unread' : thin ? ', steps too thin' : ''}`, runs: 0 };
      const ms = (SEED_MINUTES[job.kind] ?? 10) * 60_000 * u;
      return { ms, p90: ms, source: paced('default'), runs: 0 };
    },
    // Cores to reserve: a CI hold 6; else the submitter's ask (#66: every submit has one), or the 90th
    // percentile of the shape's last 15 peaks, from 5 runs, when that is less (#396). For a job from before
    // #66, which has none: that percentile (or its fallback's), at least its kind's cost; else that cost. 1 to 12.
    cores: (job) => sized(job)[0],
    // #350: a kind's fewer-cores exponent and how many keys it was learned from.
    exponent: (kind) => exponent(kind),
    // Where they came from: ci; history or "history, like jobs", then ", recorded" or ", old" (#69);
    // estimate; or kind (saved per job, #66).
    coresFrom: (job) => sized(job)[1],
    // Each machine's pace for the page (#316): the reference and its scale; per machine its pace in
    // stated minutes, where it came from and from how many keys, and its tools' own from PACE.min keys.
    paces() {
      const r2 = (x) => Math.round(x * 100) / 100;
      const machines = {};
      for (const m of machineNames) {
        const u = unit(m);
        const out = { pace: r2(u.pace), from: u.from, ...(u.keys != null && { keys: u.keys }), ...(u.now != null && { now: u.now }) };
        if (u.from === 'learned') {
          const list = keysVs(m, refName);
          out.tools = {};
          for (const t of new Set(list.map((x) => x.tool))) {
            const p = paceOf(list.filter((x) => x.tool === t));
            if (p) out.tools[t] = { pace: r2(scale * p.pace), keys: p.keys };
          }
        }
        machines[m] = out;
      }
      return { ref: refName, scale: r2(scale), machines };
    },
    // The kind's cost (lane's cost_of): the 90th percentile of its last 15 peaks from 3 runs, else the
    // seed. Only a job that asks for no cores is sized by it (#396).
    kindCost,
    // How long a running job may stay near idle before the page says so (#156): twice the 90th
    // percentile of the last 15 idle stretches of its shape's finished runs (from 5; under 5, twice the
    // largest, #166), else its fallback's; never under the floor. Only runs that ended on their own with exit 0 are in history (the query and
    // done()), so a hung run that was cancelled never widens it; the percentile keeps one outlier out.
    idleWindow(j) {
      const job = keyed(j);
      // Not keys(job): a submitter states no idle time, so like jobs (the fallback) always stand in (#148
      // is about estimates beating like jobs; there is no estimate here).
      for (const k of [job.shape, job.fallback]) {
        const xs = k && idles.get(k);
        if (!xs?.length) continue;
        // A young family (under IDLE_RUNS runs): its largest stretch. The p90's index would land on its
        // shortest run (#166); only runs that ended on their own with exit 0 are here, so it is a real sleep.
        const recent = xs.slice(-RECENT);
        return Math.max(IDLE_FLOOR, 2 * (recent.length >= IDLE_RUNS ? pct(recent, 0.9) : Math.max(...recent)));
      }
      return IDLE_FLOOR;
    },
  };
}

// lane's 5-minute rule: a job running 5 min or more holds only its most over the last 5 min + 2 cores,
// never more than its cost. Not for a CI hold or an exclusive job. samples: [{ at, cores }].
export function held(job, cost, samples, now) {
  if (job.kind === 'ci' || job.exclusive || now - job.started < 5 * 60_000) return cost;
  const recent = samples.filter((s) => s.at >= now - 5 * 60_000);
  if (!recent.length) return cost;
  return Math.min(cost, Math.ceil(Math.max(...recent.map((s) => s.cores))) + 2);
}

// The lowest free port block: 20000 + 100·n, none of them held by a live run on the same machine.
export function portBase(used) {
  const taken = new Set(used);
  for (let b = 20000; b < 65000; b += 100) if (!taken.has(b)) return b;
  throw new Error('no free port block');
}

// Can this machine run this job at all (ignoring when)?
export function eligible(job, m) {
  if (m.off && job.kind !== 'ci') return false; // off: only its runner's CI holds
  if (job.pin && job.pin !== m.name) return false;
  return lacks(job, m) === null;
}
// What the machine lacks for the job, as the submit refusal says it ("which has no xcode"), or null.
export function lacks(job, m) {
  if (job.os !== 'any' && job.os !== m.os) return `is not ${job.os}`;
  if (job.avoid === m.name) return 'had no browser for it'; // #444: its first run found none there
  const n = job.needs.find((x) => !m.needs.includes(x));
  if (n) return `has no ${n}${m.why?.[n] ? ` (${m.why[n]})` : ''}`;
  // #339: a GPU draws gpuPages pages at once; a job that needs it, its own all at once.
  if (job.needs.includes('gpu') && !(m.gpuPages > 0)) return 'has no GPU pages (GPU pages not set)';
  if (job.needs.includes('gpu') && job.gpuPages > m.gpuPages) return `has ${m.gpuPages} GPU pages (it needs ${job.gpuPages})`;
  return null;
}

const isBrowser = (j) => j.needs.includes('browser');
// #339: a job that needs the GPU holds its pages; one that prefers it, when the plan gives it one.
const needsGpu = (j) => j.needs.includes('gpu');
const wantsGpu = (j) => needsGpu(j) || !!j.prefers?.includes('gpu');
// The GPU pages taken on t between s and e: the most at any point there (where a reservation starts).
const gpuTaken = (t, s, e) => Math.max(0, ...[s, ...t.res.map((r) => r.start).filter((x) => x > s && x < e)]
  .map((p) => t.res.filter((r) => r.start <= p && r.end > p).reduce((c, r) => c + (r.gpu ?? 0), 0)));
// #268: the CPUs a set of `cores` takes on m (the worker's cpuSet: exactly its cap, whole), never more
// than it has (the worker's set is then every CPU); 0 with no sets. A CI hold has no set: it holds
// cores for a CI job that runs outside jobq's processes.
export const setCpus = (m, cores) => (m.cpus ? Math.min(m.cpus, Math.ceil(cores)) : 0);
// The one rule for which runs have no set (#312): the plan, the server's running list and the worker's
// cpuSet all ask it, so they never disagree.
export const noSet = (j) => j.kind === 'ci';

// A running job's expected end: its planned (p90) end; once past it, as long again as it has overrun
// so far (#105: a job far past its estimate is far from done, so a plan behind it moves out and
// other machines win), and never under a minute from now.
export const runningEnd = (started, p90, now) => Math.max(started + p90, now + REMAINING, now + (now - started - p90));

// plan(queued, machines, estimator, now, lastStart) -> { placed: [{ id, machine, start, end, shownEnd, ms, p90, source, runs, cores, why }], unplaced: [{ id, reason, why }] }
// why (#123): why it does not start now, [] if it does: [{ machine (null: not about one), kind, ... }], see blockers().
// machines: those on and online: [{ name, os, budget, browserMax, needs, loadMax?, busy?, short? (#446: until when it
//   takes no new job for want of memory),
//   threads?, overbook?: { after (s), cores }, cpus? (#268: a machine whose runs have CPU sets: the CPUs
//   sets are taken from),
//   running: [{ id, kind, lane, priority, cores (held now), cpus? (its set's CPUs), browser, exclusive, end }] }].
// out (#123): the machines out of the plan, each with why: [{ name, os, needs, state }]
//   (offline, pushes failing, off; an off one is in machines too, for its CI holds).
// Each job, in order, goes where it finishes first (by its p90), at the earliest time its cores, a
// browser place and an exclusive job allow, counting what runs and what was placed before it: a
// later job never delays an earlier one (conservative backfill), so nobody starves. A job that could
// go to several machines counts, at each, how long it would hold back the later waiting jobs that
// can run only there (#72), those of its own priority or a higher one (#451): it goes where its end
// plus that delay is least.
// The start-now test here is the only one: a worker never second-guesses it.
// #339: why a job that prefers the GPU runs without: more pages than any GPU of a machine it can run
// on has (big), else those that could start it now with enough pages have them taken (full), else none of
// those has a GPU (none).
function noGpu(job, hosts, nowOptions, taken) {
  const most = Math.max(0, ...hosts.map((m) => m.gpuPages ?? 0));
  if (most > 0 && job.gpuPages > most) return { kind: 'big', needs: job.gpuPages, most };
  const full = nowOptions.filter((o) => o.m.gpuPages >= job.gpuPages).map((o) => ({ machine: o.m.name, taken: taken(o), max: o.m.gpuPages }));
  return full.length ? { kind: 'full', needs: job.gpuPages, full } : { kind: 'none' };
}

export function plan(queued, machines, est, now, lastStart = {}, out = []) {
  const tl = new Map();
  for (const m of machines) {
    const res = m.running.map((r) => ({ id: r.id, start: now, end: r.end, cores: r.cores, cpus: r.cpus ?? setCpus(m, r.cores), browser: !!r.browser, landing: r.kind === 'gate', gpu: r.gpu ?? 0 }));
    // A machine held whole (#46): by an exclusive job running there, or placed there (it drains
    // for it from now). Nothing else starts there until it ends, but a job that ends in the drain (#385).
    const whole = m.running.filter((r) => r.exclusive).map((r) => [now, r.end, r.id]);
    tl.set(m.name, { res, whole, nowCores: 0, m });
  }
  const placed = [];
  const unplaced = [];
  const byId = new Map(); // this plan's places
  const runningEnds = new Map(machines.flatMap((m) => m.running.map((r) => [r.id, r.end])));
  const turns = order(queued, machines.filter((m) => !m.off).flatMap((m) => m.running), lastStart); // turns: the machines that are on
  const ordered = pairsWalk(turns);
  const queuedById = new Map(queued.map((j) => [j.id, j]));
  // Pairs (#47): a waiting first goes only where its same-machine followers can follow it.
  const sameKids = new Map();
  for (const j of queued) if (j.same != null) (sameKids.get(j.same) ?? sameKids.set(j.same, []).get(j.same)).push(j);
  const canHost = (j, m) => eligible(j, m) && (sameKids.get(j.id) ?? []).every((k) => canHost(k, m));
  // The machines out of the plan that could run j by that one rule, with why they are out; a
  // same-machine follower's machine is its first's.
  const outOf = (j) => (j.same != null ? [] : out)
    .filter((x) => !machines.some((m) => m.name === x.name && canHost(j, m)) && canHost(j, x))
    .map((x) => ({ machine: x.name, kind: 'out', state: x.state }));
  const outBy = new Map(out.map((x) => [x.name, x]));
  // The first same-machine follower down j's chain that m cannot run (j itself it can).
  const blocker = (j, m) => {
    for (const k of sameKids.get(j.id) ?? []) {
      const b = eligible(k, m) ? blocker(k, m) : k;
      if (b) return b;
    }
    return null;
  };
  // #385: while a machine drains for an exclusive job, another may still start there if its planned (p90)
  // end is no later than fillBy: the start this job was planned at when the drain began (job.drains, the
  // server's: fixed, so no filler that overran and no re-plan moves it later), or its start now if sooner.
  const fillBy = (job, p) => Math.min(job.drains?.[p.machine]?.until ?? Infinity, p.start);
  // Placing p on t: its cores and browser; an exclusive job holds it whole. A job that would start
  // now but for the real load holds its cores against the later starts now there, so the load
  // drains for it (a stream of small jobs never starves it).
  const take = (t, p, job) => {
    t.res.push({ id: job.id, start: p.start, end: p.end, cores: p.cores, cpus: noSet(job) ? 0 : setCpus(t.m, p.cores), browser: isBrowser(job), landing: job.kind === 'gate', gpu: p.gpu ?? 0 });
    if (job.exclusive) t.whole.push([now, p.end, job.id, true, fillBy(job, p)]); // placed: the machine is held for it
    if (p.start === now || p.loadHeld) t.nowCores += p.cores;
  };
  // The one machine here a job can run on, or null (#72).
  const only = new Map(ordered.map((j) => {
    const hosts = machines.filter((m) => canHost(j, m));
    return [j.id, hosts.length === 1 ? hosts[0].name : null];
  }));
  // How long placing p on m would hold back the later waiting jobs that can run only on m (#72),
  // each against the timeline as it is now. Pairs wait on their firsts, not on this: left out. So is a
  // job of a lower priority: a high one never ends later for it (#451).
  const holdsBack = (i, m, job, p) => {
    const later = ordered.slice(i + 1, i + 1 + PLAN_FIRST).filter((l) => only.get(l.id) === m.name && l.same == null && l.after == null && PRIORITIES.indexOf(l.priority) <= PRIORITIES.indexOf(job.priority));
    if (!later.length) return 0;
    const t = tl.get(m.name);
    const t2 = { res: [...t.res], whole: [...t.whole], nowCores: t.nowCores, m: t.m };
    take(t2, p, job);
    let sum = 0;
    for (const l of later) {
      const cores = l.exclusive ? m.budget : Math.min(est.cores(l), m.budget);
      const p90 = est.duration(l, m.name, cores).p90;
      const before = earliest(t, m, l, cores, p90, now, now);
      const after = earliest(t2, m, l, cores, p90, now, now);
      if (before && after) sum += after.start - before.start;
    }
    return sum;
  };
  let counted = 0; // the cap counts only jobs some machine here can run
  const headSeen = new Set(); // machines whose first waiting job has had its overbook look
  for (const [i, job] of ordered.entries()) {
    let ms = machines;
    if (job.same != null) {
      const on = job.sameOn ?? byId.get(job.same)?.machine;
      if (!on) {
        unplaced.push({ id: job.id, reason: `waits for #${job.same}`, why: [{ machine: null, kind: 'first', id: job.same }] });
        continue;
      }
      ms = machines.filter((m) => m.name === on && !m.off);
      if (!ms.length) {
        unplaced.push({ id: job.id, reason: `waits for the ${on}`, waitsFor: on, why: [{ machine: on, kind: 'away' }] });
        continue;
      }
    }
    // A follower starts once its first has ended (after), and never before its first starts (same:
    // a first this plan places later than now must not find its follower already there).
    let notBefore = job.same != null && job.sameOn == null ? byId.get(job.same).start : now;
    let first = notBefore > now ? { machine: null, kind: 'first', id: job.same, starts: notBefore } : null; // same machine: once its first starts
    if (job.after != null && !job.afterDone) {
      const end = byId.get(job.after)?.end ?? runningEnds.get(job.after);
      if (end == null) {
        unplaced.push({ id: job.id, reason: `waits for #${job.after}`, why: [{ machine: null, kind: 'first', id: job.after, after: true }] });
        continue;
      }
      if (end > notBefore) first = { machine: null, kind: 'first', id: job.after, after: true, ends: end };
      notBefore = Math.max(notBefore, end);
    }
    if (!ms.some((m) => canHost(job, m))) {
      const m = ms.find((x) => eligible(job, x));
      // Else what each machine lacks for it (#68: a gpu job with no gpu machine says so).
      const lack = (x) => (job.pin && job.pin !== x.name ? 'not its machine' : x.off ? 'off' : lacks(job, x));
      const each = ms.length ? ` (${ms.map((x) => `${x.name}: ${lack(x)}`).join('; ')})` : '';
      // What each machine lacks, in the plan or out of it (then with why it is out); not its pin: none.
      const all = job.same != null ? ms : [...ms.map((x) => outBy.get(x.name) ?? x), ...out.filter((x) => !ms.some((y) => y.name === x.name))];
      const why = m ? [{ machine: null, kind: 'follower', id: blocker(job, m).id }]
        : all.filter((x) => !(job.pin && job.pin !== x.name) && lacks(job, x)).map((x) => ({ machine: x.name, kind: 'lacks', what: lacks(job, x), ...(x.state && { state: x.state }) }));
      unplaced.push({ id: job.id, reason: m ? `no machine that is on can run it with its follower #${blocker(job, m).id}` : `no machine that is on can run it${each}`, why });
      continue;
    }
    if (++counted > PLAN_FIRST) {
      unplaced.push({ id: job.id, reason: `waiting behind the first ${PLAN_FIRST}`, why: [{ machine: null, kind: 'behind', n: PLAN_FIRST }] });
      continue;
    }
    const options = [];
    const notNow = []; // [machine, its reasons at now]
    for (const m of ms) {
      if (!canHost(job, m)) continue;
      const cores = job.exclusive ? m.budget : Math.min(est.cores(job), m.budget);
      const d = est.duration(job, m.name, cores);
      if (!first) notNow.push([m, blockers(tl.get(m.name), m, job, cores, d.p90, now, now, true), cores]);
      const e = earliest(tl.get(m.name), m, job, cores, d.p90, now, notBefore);
      if (!e) continue;
      const start = e.start;
      const end = start + d.p90;
      options.push({ m, p: { id: job.id, machine: m.name, start, end, shownEnd: start + d.ms, ms: d.ms, p90: d.p90, source: d.source, runs: d.runs, cores, loadHeld: e.loadHeld } });
    }
    // Its end, plus what it holds back where it has a choice; a tie goes to the earlier start.
    for (const o of options) o.score = o.p.end + (options.length > 1 ? holdsBack(i, o.m, job, o.p) : 0);
    // #339: a GPU it needs is in its start test; one it prefers wins among the starts now, never waits.
    // #377: only within GPU_SLACK times the best option's time from now (one job took 3x as long on the slowest machine).
    const gpuFree = (o) => o.m.gpuPages > 0 && gpuTaken(tl.get(o.m.name), o.p.start, o.p.end) + job.gpuPages <= o.m.gpuPages;
    const choose = (os) => os.reduce((b, o) => (!b || o.score < b.score || (o.score === b.score && o.p.start < b.p.start) ? o : b), null)?.p ?? null;
    const gpuNow = !needsGpu(job) && job.prefers?.includes('gpu') ? options.filter((o) => o.p.start === now && gpuFree(o)) : [];
    const anyBest = choose(options);
    const gpuBest = choose(gpuNow);
    // A high or top priority job never ends later for one: its slack is 1.
    const urgent = job.priority === 'high' || job.priority === 'top';
    const slack = urgent ? 1 : GPU_SLACK;
    const withGpu = gpuBest && gpuBest.end - now <= slack * (anyBest.end - now) ? gpuNow : [];
    let best = withGpu.length ? gpuBest : anyBest;
    // lane's overbook: the first job that would wait on a machine, after `after` s, starts there now
    // on the cores that are free, up to `cores` over the budget (#13 R1).
    if (!(best && best.start === now) && notBefore === now) {
      for (const m of ms) {
        if (headSeen.has(m.name) || !canHost(job, m)) continue;
        headSeen.add(m.name);
        const cores = overbooked(tl.get(m.name), m, job, est, now);
        if (!cores) continue;
        const d = est.duration(job, m.name, cores);
        best = { id: job.id, machine: m.name, start: now, end: now + d.p90, shownEnd: now + d.ms, ms: d.ms, p90: d.p90, source: d.source, runs: d.runs, cores, overbooked: true };
        break;
      }
    }
    // #370: a job that starts now keeps the machine it beat, the plan's best other option there, with its
    // start and end (the p90 end compared); one that would end sooner says what decided: a GPU it
    // prefers, the overbook, or what it would hold back (#72).
    if (best?.start === now) {
      const o = choose(options.filter((x) => x.m.name !== best.machine));
      if (o) {
        const why = !urgent && withGpu.length && !withGpu.some((x) => x.p === o) ? 'gpu' : best.overbooked ? 'overbook' : 'holdsBack';
        best.beat = { machine: o.machine, start: o.start, end: o.end, onEnds: best.end, ...(o.end < best.end && { sooner: why, ...(why === 'gpu' && { slack }) }) };
      }
    }
    if (best && wantsGpu(job)) {
      const o = { m: ms.find((x) => x.name === best.machine), p: best };
      best.gpu = needsGpu(job) || gpuFree(o) ? job.gpuPages : 0;
      // #377: a free GPU passed over because it would take over `slack` times as long says so.
      if (!best.gpu) best.noGpu = gpuBest && !withGpu.length ? { kind: 'slow', machine: gpuBest.machine, slack, ...(urgent && { priority: job.priority }) } : noGpu(job, ms.filter((m) => canHost(job, m)), options.filter((x) => x.p.start === now), (x) => gpuTaken(tl.get(x.m.name), x.p.start, x.p.end));
    }
    // Why not now: its first, else each machine's reasons; one that could start it now is not the
    // one the plan prefers.
    // #331: no hidden rule: when it would end there and on the one chosen (each the p90 end the plan
    // compared), and, when it would end sooner, that what it would hold back decided (#72).
    const prefers = (m) => {
      const ends = options.find((o) => o.m === m)?.p.end;
      return { kind: 'prefers', on: best.machine, ends, onEnds: best.end, ...(ends < best.end && { holdsBack: true }) };
    };
    // #366: a machine that waits too, but not the one chosen: when it would start and end there (gates
    // two gates went to the slower machine on a ~4-min-earlier p90 end, and the page showed only the other's cores).
    const later = (m) => {
      const o = best && m.name !== best.machine && options.find((x) => x.m === m);
      return o ? [{ kind: 'later', starts: o.p.start, ends: o.p.end, on: best.machine, onEnds: best.end, ...(o.p.end < best.end && { holdsBack: true }) }] : [];
    };
    const why = best?.start === now ? [] : first ? [first]
      : notNow.flatMap(([m, r, cores]) => (r.length ? [...r, ...later(m)] : [prefers(m)]).map((x) => ({ machine: m.name, cores, ...x })));
    if (!best) {
      unplaced.push({ id: job.id, reason: 'no room', why });
      continue;
    }
    // A follower may still have to wait once its first starts or ends. Explain that gap
    // on the chosen machine, before adding the follower's own reservation (#131).
    if (first && best.start > notBefore) {
      const m = ms.find((x) => x.name === best.machine);
      for (const b of blockers(tl.get(m.name), m, job, best.cores, best.p90, now, notBefore, true)) {
        why.push({ machine: m.name, ...b });
      }
    }
    // #379: jobs planned first on its machine that push its start past the end of what blocks it there
    // now (blockers() names only the first conflict), and why the first of them goes first.
    // A planned reason there names them already.
    if (best.start > now && !why.some((w) => w.machine === best.machine && w.kind === 'planned')) {
      const until = Math.max(now, ...why.filter((w) => w.machine === best.machine && w.until != null).map((w) => w.until));
      const ahead = tl.get(best.machine).res.filter((r) => byId.has(r.id) && r.end > until && r.start < best.start).sort((a, b) => a.start - b.start);
      if (until < best.start && ahead.length) why.push({ machine: best.machine, kind: 'ahead', ids: ahead.map((r) => r.id), from: Math.max(until, ahead[0].start), to: best.start, ...turns.because(queuedById.get(ahead[0].id), job) });
    }
    // #385: both rows say it: this one starts in a drain, before the job the machine is held for; an
    // exclusive job's drain, until when one may, and which runs did.
    if (best.start === now && !job.exclusive) {
      const h = tl.get(best.machine).whole.filter((w) => w[3]).reduce((a, w) => (!a || w[4] < a[4] ? w : a), null);
      if (h) best.fills = { id: h[2], by: h[4], end: best.end };
    }
    // The drain of a machine's first exclusive job only: one behind it has none until that one has run.
    if (best.start > now && job.exclusive && !tl.get(best.machine).whole.length) {
      best.drain = { since: job.drains?.[best.machine]?.since ?? now, until: job.drains?.[best.machine]?.until ?? best.start };
      const by = fillBy(job, best);
      why.push({ machine: best.machine, kind: 'drain', by, ...(by <= now && { past: true }), ids: ms.find((m) => m.name === best.machine).running.filter((r) => r.fills?.id === job.id).map((r) => r.id) });
    }
    best.why = why;
    placed.push(best);
    byId.set(job.id, best);
    take(tl.get(best.machine), best, job);
    delete best.loadHeld;
  }
  // A job that does not start now also names each machine out of the plan that could run it.
  const jobs = new Map(ordered.map((j) => [j.id, j]));
  for (const p of [...placed, ...unplaced]) if (p.start !== now) p.why.push(...outOf(jobs.get(p.id)));
  return { placed, unplaced, ordered }; // ordered: the waiting jobs in the order they were walked
}

// The walk (#47): each follower right after the job it follows (of two that still wait, the later), so
// its place from that job's end is taken before any other's; followers of jobs that no longer wait
// (running, or ended) first within their priority, never before a job of a higher one. Everything
// else in its turn.
function pairsWalk(ordered) {
  const pos = new Map(ordered.map((j, i) => [j.id, i]));
  const kids = new Map();
  const early = [];
  const rest = [];
  for (const j of ordered) {
    // Its anchor: of the jobs it follows that still wait, the one walked last.
    const firsts = [j.after, j.same].filter((x) => x != null);
    const a = firsts.filter((x) => pos.has(x)).sort((x, y) => pos.get(y) - pos.get(x))[0];
    if (!firsts.length) rest.push(j);
    else if (a == null) early.push(j);
    else (kids.get(a) ?? kids.set(a, []).get(a)).push(j);
  }
  const out = [];
  const add = (j) => {
    out.push(j);
    for (const k of kids.get(j.id) ?? []) add(k);
  };
  const p = (j) => PRIORITIES.indexOf(j.priority);
  for (const j of [...early, ...rest].sort((a, b) => p(a) - p(b))) add(j); // stable: early first within a priority
  return out;
}

// { start, loadHeld }: the earliest start ≥ notBefore (≥ now) where the job fits for its whole run
// (loadHeld: it fitted now but for the real load); null if it never fits.
function earliest(t, m, job, cores, ms, now, notBefore = now) {
  // now + a minute: when the real load is what blocks now, it is looked at again then.
  const times = [now, now + REMAINING, notBefore, m.short ?? now, ...t.res.map((r) => r.end), ...t.whole.map((h) => h[1])]
    .filter((x) => x >= notBefore && x < Infinity)
    .sort((a, b) => a - b);
  let loadHeld = false;
  for (const s of times) {
    const b = blockers(t, m, job, cores, ms, now, s);
    if (!b.length) return { start: s, loadHeld };
    if (b.length === 1 && (b[0].kind === 'load' || b[0].kind === 'idle')) loadHeld = true;
  }
  return null;
}

// #401, a stop-gap until it is solved: on a machine whose browsers share one slow way to the graphics chip,
// at most gateBrowsers (its config) browser jobs beside a landing. Counted from the landing's start: the
// plan does not know when its browser tests begin. What runs is never stopped, and no landing or CI hold waits for this.
function besideLanding(m, job, on) {
  if (m.gateBrowsers == null || !isBrowser(job) || job.kind === 'gate' || job.kind === 'ci') return null;
  const landing = on.find((r) => r.landing);
  const ends = on.filter((r) => r.browser && !r.landing).map((r) => r.end).sort((a, b) => a - b);
  if (!landing || ends.length < m.gateBrowsers) return null;
  return { kind: 'beside', id: landing.id, running: ends.length, max: m.gateBrowsers, until: Math.min(landing.end, ends[ends.length - m.gateBrowsers] ?? Infinity) };
}

// A browser place for the job beside the browser jobs running there. #428: where gateBrowsers keeps new ones from
// starting beside a landing, a landing does not wait for one: its browser tests come minutes later.
function browserPlace(m, job, running) {
  return !isBrowser(job) || running < (m.browserMax ?? 1) || (job.kind === 'gate' && m.gateBrowsers != null);
}

// What keeps the job from starting at s on m: [] if it fits for its whole run. The one place a start
// is tested (earliest() asks it; the page shows its answer at now, #123). Without all, it stops at
// the first reason that is not the load, which earliest() needs only to tell apart.
//   memory {until}: the machine is short of memory (#446), and takes nothing new before then;
//   whole {id, until, placed?, by?, past?}: a job holds the machine whole (exclusive; placed: held for it, and a job
//   that ends by `by` may start before it, #385), the one that ends last;
//   beside {id, running, max, until, at?}: a landing runs there (or starts at `at`), and as many browser jobs
//   as may run beside it do (besideLanding);
//   browser {running, max, until} and cores {needs, free, until}: what runs at s, until the first of
//   those ends; planned {what, ids, at}: it fits at s, but jobs planned before it take its cores or
//   browser place at `at` (no backfill in their way); a start now only: load {load, max}, the
//   machine's real load with it, or idle {busy, max} for an exclusive job.
function blockers(t, m, job, cores, ms, now, s, all = false) {
  const out = [];
  const done = () => !all && out.length;
  // #446: short of memory: nothing new until then. A CI hold's work runs outside jobq, so it goes on.
  if (m.short > s && job.kind !== 'ci') out.push({ kind: 'memory', until: m.short });
  if (done()) return out;
  const w = t.whole.filter(([a, b, , placed, by]) => s < b && s + ms > (placed ? by : a));
  const h = w.reduce((a, x) => (!a || x[1] > a[1] ? x : a), null); // the hold that ends last: it is the until
  if (h) out.push({ kind: 'whole', id: h[2] ?? null, until: h[1], ...(h[3] && { placed: true, by: h[4], ...(h[4] <= now && { past: true }) }) });
  if (done()) return out;
  // Use only changes where a reservation starts, so those points inside [s, s+ms) are enough.
  const max = m.browserMax ?? 1;
  const pages = needsGpu(job) ? job.gpuPages : 0;
  for (const p of [s, ...t.res.map((r) => r.start).filter((x) => x > s && x < s + ms)]) {
    const on = t.res.filter((r) => r.start <= p && r.end > p);
    const used = on.reduce((c, r) => c + r.cores, 0);
    const browsers = on.filter((r) => r.browser);
    const coresOk = used + cores <= m.budget;
    const browserOk = browserPlace(m, job, browsers.length);
    const taken = on.reduce((c, r) => c + (r.gpu ?? 0), 0);
    const gpuOk = !pages || taken + pages <= m.gpuPages;
    // #268: and its set fits the CPUs no set holds.
    const held = on.reduce((c, r) => c + r.cpus, 0);
    const cpusOk = !m.cpus || noSet(job) || held + setCpus(m, cores) <= m.cpus;
    const beside = besideLanding(m, job, on);
    if (beside) out.push({ ...beside, ...(p > s && { at: p }) });
    if (coresOk && browserOk && cpusOk && gpuOk) {
      if (beside) break;
      continue;
    }
    if (p > s) out.push({ kind: 'planned', what: [!coresOk && 'cores', !cpusOk && 'cpus', !browserOk && 'browser', !gpuOk && 'gpu'].filter(Boolean), ids: t.res.filter((r) => r.start === p).map((r) => r.id), at: p });
    else {
      if (!coresOk) out.push({ kind: 'cores', needs: cores, free: Math.max(0, m.budget - used), until: Math.min(...on.map((r) => r.end)) });
      if (!cpusOk) out.push({ kind: 'cpus', needs: setCpus(m, cores), free: Math.max(0, m.cpus - held), until: Math.min(...on.map((r) => r.end)) });
      if (!browserOk) out.push({ kind: 'browser', running: browsers.length, max, until: Math.min(...browsers.map((r) => r.end)) });
      if (!gpuOk) out.push({ kind: 'gpu', taken, max: m.gpuPages, needs: pages, until: Math.min(...on.filter((r) => r.gpu).map((r) => r.end)) });
    }
    break;
  }
  if (done()) return out;
  // The real load (lane's LANE_LOAD_MAX) decides a start now only: busy threads, plus what this
  // plan already starts (or holds) now, plus this job. An exclusive job: nearly idle, nothing else.
  const busy = (m.busy ?? 0) + t.nowCores;
  if (s === now && job.exclusive && busy > EXCLUSIVE_IDLE) out.push({ kind: 'idle', busy, max: EXCLUSIVE_IDLE });
  else if (s === now && !job.exclusive && m.loadMax != null && busy + cores > m.loadMax) out.push({ kind: 'load', busy, adds: cores, max: m.loadMax });
  return out;
}

// lane's long-wait rule (lane:200-226): cores for the machine's first waiting job to start now, or 0.
// After m.overbook.after s, not exclusive or CI, within the browser limit: the cores free up to
// m.overbook.cores over the budget, never more than the idle threads (loadMax) or its cost, at
// least 6, with the machine under half busy. #282: with CPU sets, its full cost or nothing: a set is
// its cap for the whole run (#268), so cut cores would hold it there; it waits, and its row says why.
function overbooked(t, m, job, est, now) {
  if (!m.overbook || job.exclusive || job.kind === 'ci' || now - job.submitted < m.overbook.after * 1000) return 0;
  if (m.short > now || t.whole.some(([, b]) => now < b)) return 0;
  const active = t.res.filter((r) => r.start <= now && r.end > now);
  if (!browserPlace(m, job, active.filter((r) => r.browser).length)) return 0;
  if (besideLanding(m, job, active)) return 0;
  // #339: a GPU it needs, with all its pages, as the start test has it.
  if (needsGpu(job) && active.reduce((a, r) => a + (r.gpu ?? 0), 0) + job.gpuPages > (m.gpuPages ?? 0)) return 0;
  const used = active.reduce((a, r) => a + r.cores, 0);
  const busy = (m.busy ?? 0) + t.nowCores;
  // #268: never past the CPUs no set holds: an overbook there could only share.
  const cpusFree = m.cpus && !noSet(job) ? m.cpus - active.reduce((a, r) => a + r.cpus, 0) : Infinity;
  // Whole cores: busy is a reading (6.6), and lane reads only an entry's whole part.
  const cost = Math.min(est.cores(job), m.budget);
  const free = Math.floor(Math.min(m.budget + m.overbook.cores - used, (m.loadMax ?? m.budget) - busy, cost, cpusFree));
  const enough = m.cpus && !noSet(job) ? free >= cost : free >= 6;
  return enough && m.threads > 0 && busy * 2 < m.threads ? free : 0;
}

// The job a machine asking now should take: the first, in order, that the plan starts there now (none: no
// job), and every drain in the plan (#385), whose bound the server keeps.
export function pick(queued, machines, est, now, name, lastStart = {}) {
  const { placed } = plan(queued, machines, est, now, lastStart);
  const p = placed.find((x) => x.machine === name && x.start === now);
  const drains = placed.filter((x) => x.drain).map((x) => ({ id: x.id, machine: x.machine, drain: x.drain }));
  return p ? { job: queued.find((j) => j.id === p.id), place: p, drains } : { job: null, drains };
}
