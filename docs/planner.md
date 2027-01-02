# The planner

How jobq decides where a job runs and when, and how it learns what a job takes.

[README](../README.md) · **The planner** · [The server](server.md) · [The API](api.md) · [The page](page.md) · [The command line](cli.md) · [The worker](worker.md) · [Setting up machines](install.md) · [Working on jobq](development.md)

*These pages were one long page once: "below", "above" and "see …" may mean a part that now stands on another of them. Numbers like #123 come from the private repo where jobq was first written. They only mark why a rule is there.*

## The planner
- **Order.** Lanes take turns within a priority (`top`, `high`, `normal`, `background`); running jobs count as turns taken.
- **Placement.** Each of the first 50 waiting jobs goes to the machine where it is expected to finish first (by its p90: the time at least 90 % of its last 15 runs were done by, so with under 10 runs the longest), at the earliest time it fits there.
  A later job never delays an earlier one.
  A job that could run on several machines also counts, at each, how long it would hold back the later waiting jobs of its own or a higher priority that can run only there (#451; followers of a pair left out), and goes where its end plus that delay is least (#72).
- **Why not now (#123).** Each waiting job's place carries `why`: for each machine that could run it, what keeps it from starting now, from the same test that places it (`blockers()` in plan.mjs).
  The reasons are the cores it needs and the machine has free (until when), the browser limit, a job holding the machine whole or one it is held for, a job planned before it that takes its cores or browser place during its run, the machine's real load with it (an exclusive job: nearly idle), its first (after or same machine), what each machine lacks, the machine its chain waits for,
  waiting behind the first 50, a follower no machine can run with it, or another machine the plan prefers.
  The server hands the planner the machines out of the plan (off, offline, pushes failing), each with why; the planner names each that could run the job by the same host rule (the job and its same-machine followers), and one that lacks what it needs says so with why it is out ("the m1 (off) has no gh-push").
  If a follower still waits after its first starts (same machine) or ends (after), the line also gives the blockers on its planned machine at that point.
  A job that starts now has none.
- **Estimates** come from history, by the command's family (#69): each step's tool and targets, in order, counting each Playwright invocation and another tool's repeated step once (`npx vp check + npx vp test`):
  - steps split on `;`, `&&`, `||`, `|` and new lines outside quotes; what reads a pipe, redirects, `env`/`VAR=`/`timeout` prefixes, `bash -c` wrappers, here-document markers and plumbing (`echo`, `grep`, `tail`, `mkdir`, `git`, comments, assignments from a command's output…) are not steps;
  - work jobq cannot read is a step by its words (#405): a command from a variable or a file (`$P a.spec.ts`, `. ./run.txt`); such a step, and a call of a function the command defines, has no price, so the job is planned by its sender's minutes until it has runs of its own;
  - a Playwright step by its filters (every word after `playwright test` that is no flag: a file, a folder, part of a name, #416), `-g`, `--repeat-each` and workers; `npx vp test` by its paths (none: the full suite, its own family); `npx vp check`/`fmt` alone; `dotnet <verb> <target>`, its `-c` and its `--filter` (#139: another filter is other tests); `npm run <script>`; a script by its path, not its arguments (a gate's PR numbers); anything else by its first three words;
    a command with no step it knows is a family of its own, by all its words: until the very same command has run, its sender's minutes count (#400);
    so is a command with a Playwright step whose filter or `-g` the shell fills in (`$SPECS`, `"$@"`): its steps do not say what it tests (#416). Until the very same command has run, the source is `estimate, its Playwright filters unread`, and `jobq status` says so;
    a step run from a variable an earlier step set to quoted text (`T="npx playwright test …"; $T`) by that text (#76);
  - a retry is the same step again right after `||` (`a || a`, `a || { a; }`), for every tool (#139).
    It is not in the family: it is priced by how often it runs (below).
    In `a || rc=1; …; a` the `||` is the first step's, and the second `a` is a step of its own.
    Another tool's step written again (`a && a`) counts once, as before #139.
    Its price would be a whole run of it, the run's start-up included; priced once per repeat, the replay got worse.
    It counts each time once step prices leave the start-up out;
  - the fallback loosens each step: Playwright by its filter count, `vp test` by its file count (0, 1, 2-5, 6+), dotnet without `-c` and `--filter`.
    A Playwright step keeps its `--repeat-each` in the same buckets (`r=2-5`, `r=6+`; none for 1), so a repeated run is never priced as a single one (#150).
    An imported run without a command takes it from its shape's `r=`.
    Playwright keeps each step in order, even with identical targets or counts.
    A line target or `-g`/`--grep` puts that step in a separate filtered family.
    When loading history the estimator recomputes every key from a row's saved command (#110, #139), so a change to these rules moves the old rows too, and recognizes filters in older imported target keys (#110).
    A row without a command (an import) keeps its stored keys: an imported dotnet run says no filter, so it stays in the whole project's family.
    A job to price is keyed from its command the same way (#308), not by the shape stored at its submit, so a rule change moves queued and running jobs too; one with no command keeps its keys.
    Without a saved command, a fallback with fewer Playwright steps than the exact key is discarded.
    If an old run repeated an identical step (`a && a`), both keys folded it into one and the repetition cannot be recovered without the command;
  - a key run only on other machines takes the runs of the machine with the most, scaled (source `scaled`) by the two machines' paces (below) for its tool;
  - each machine's **pace** (#316 item 3) is what a stated minute takes there, learned from work it and the pace reference both ran, like for like:
    a key is a step's (#139), or the whole shape of a run with no steps traced (a traced run's work is its steps'); it counts at like granted cores (the larger at most 1.25 × the smaller), from each side's last 5 runs, with 10 s of work a side or more; its ratio is the median over the machine's core counts.
    A machine's pace is the median over its 8 most recently run such keys, from 3, times the reference's scale: a setup or load change shows once 8 keys have run since, with no date set by hand (8 beat 15 in the replay, #316).
    Per tool (`toolOf`) from 3 of that tool's keys, else all its keys; with fewer than 3, through one machine that has a pace and shares 3 with it; else the config's `speed` (a seed).
    A stated `--minutes` (and a kind's default) is times the job's machine's pace for its tool; the source says so (`estimate × pc pace 0.65`) unless the pace is 1. A machine that could start a job now but is passed over says when it would end there against the chosen one's end, or that it would end sooner but would hold back later jobs only it can run (#72, #331). A job that waits past what blocks it now, because jobs planned first took its machine, names them and why the first goes first: a higher priority, moved to the front, lanes take turns, or submitted earlier (#379). `jobq status` says `behind #2235 (lane turns)`.
    The **pace reference** is kept in the database: at first the machine with the most runs, at its seed. It moves only when its machine is gone from the config, or off or silent 3 days, to the on, online machine with the most runs (else any in the config), and its scale becomes that machine's pace in the old one's stated minutes, so a stated minute keeps its meaning. The server log says so, and the page and `jobq status` show the reference, its scale and each machine's pace with where it came from;
    the start-up stays out of that (#251, below): the other machine's work is scaled, then this machine's start-up is added, and each ratio compares the two machines' work;
  - a machine's start-up (#251) is the slot's setup and a container's start, once per job: each traced run's time outside its steps (from the run's claim to its end, less the span from its first step's start to its last step's end), the median and p90 of the machine's last 15, from 3.
    The trace counts from the command's start, so the setup before it and the wrap-up after the last step read as one.
    Only a run whose every written step was timed teaches it (#438): a step in a subshell is not traced, and its work would read as start-up.
    A machine with fewer traced runs has none yet, and its whole runs count as they are;
  - a family with no runs of its own, nor of its fallback, is the sum of its steps' estimates when each step has some and none is unread (source `steps`). The page shows the estimate source from the current plan for a waiting job and the recorded source for a running or finished one;
    a step's estimate is its times inside runs (the `steps` table, #139), from 3 on a machine, else its own runs, else (with no estimate) its fallback's; this machine's before another's scaled.
    A step priced from whole runs is their time less the start-up of the machine they ran on; the sum adds this machine's start-up once (#251).
    One time is a row's `ms` over the runs the command writes there: `a && a`, folded into one row of `n` 2, is two; a loop, written once, is the whole row.
    A failed step's time is no price.
    A step's key starts with the env in front of its command that chooses its work (#69): each `NAME=value`, sorted by name, `NAME=$` for a value the shell fills in; a `*WORKERS=` is its `w=`. Its fallback has no env. A trace shows no env (xtrace prints each assignment on a line of its own), so a traced step goes by its key without it, to the next step of its command that matches, and its times count for that step's key;
    Each retry adds its price times its failure share: of the runs that write it, those where the step failed or ran again (`n` over the steps before it);
  - a key with 3 fully recorded passing runs on a machine (#69: command, commit and exit) is priced from those alone, else from all its runs; for cores, 5 recorded peaks. Every history source ends in `, recorded` or `, old`, saying which;
  - the history keeps every run that passed or failed (not a cancelled one, nor a CI hold), with its job, full command, commit and exit (#69). Only the runs that passed price a shape; rows from before #69 have no exit and count as passed.
  - each such row also says how its run went step by step (#69 step 4): its `steps` column holds the count (`2`, `128 truncated`), or `none (<why>)`: the worker's reason (`bash 3.2 has no EPOCHREALTIME`, `no trace`) or the server's refusal (`refused: a malformed step`).
    It is empty for a worker from before this.
    The `steps` table holds one row per step (`job, attempt, i, key, start_ms, ms, exit, n`).
    `start_ms` counts from the command's start.
    `n` is a key repeated in a row (a loop, a retry), folded into one row.
    A steps sum reads the table (#139, above); each row keeps the key of the rules it ran under.
    How the worker gets them: the command's own bash (bash 5 or newer) traces itself to `io/trace` through a `BASH_ENV` hook, on fd 249, off the low fds a job opens itself.
    The processes it starts inherit that fd, but no shell it starts traces (only `BASH_XTRACEFD` and `PS4` are not exported, and the hook unsets itself).
    A trace file that cannot be made leaves the command untraced (`none (no trace)`), never its trace on the job's stderr.
    Only the command's top-level commands that the estimator calls steps (`stepKeys`) count.
    Nothing sent comes from what the shell expanded, because a traced line holds expanded values, such as a secret the job loaded itself (#187).
    A step keeps its key only when the estimator takes that same key from the submitted command.
    Otherwise it is sent as that key's tool (`node`, `npx vp test`) when the command has the tool, or as its first word when the command writes that exact word.
    Failing all three, it is sent as `?`: its time, no text.
    A line whose time falls outside the run's header and end record is the job's own text shaped like a trace line, so it is no step.
    Keys are also masked as the log is, each line of a secret that spans lines included.
    No raw command text leaves the machine.
    The worker reads at most 32 MB of the trace, in one pass, and the trace goes with the run's `io` folder.
    A job's output and exit are its own, but `$-` shows the `x`.
    A command that turns on its own trace (`set -x`, `set -euxo pipefail`, `set -euo pipefail -x`, `set -o xtrace`…) is not traced, so its trace stays in its log: `none (the command turns on its own trace (set -x))`.
    A `set +x` in the command ends jobq's trace there.
    Known limits: a `set -x` in a file the command sources, or in an `eval`, is not seen, and that trace goes to `io/trace`, not to the log.
    The trace slows a loop of builtins (about 4× for `x=$((x+1))` 50 000 times); a loop around real commands barely notices.
    The trace file stops at 32 MB (less 4 KB) while the job runs: fd 249 is a pipe to a reader (`head`, then `cat` throwing the rest away), so the job never waits on it; the file then ends with `#jobq-cut`, and its steps read as truncated (#190).
    The end record goes in once the reader has ended, waited for 5 s at most: a process the job leaves behind still holding fd 249 leaves the trace with no end record, and its last step reads as truncated.
    A job that kills the trace's reader (`pkill cat`, or `kill 0` on its own group) ends its own bash by SIGPIPE at its next traced command (#190). fd 249 is jobq's: a job's own `exec 249>` takes the trace, and its `exec 249>&-` sends the rest of the trace to its stderr; so do `unset BASH_XTRACEFD`, `BASH_XTRACEFD=2` and `exec 249>&1`, which put the expanded trace in its log.
    A wall clock that steps back drops the steps whose times fall outside the run's header and end record.
    Unnamed steps in a row fold into one `?` with its `n`.
- **Sizes (#66).** Every submit gives its own estimate, the job's minimum expected need: `cores` (its peak) and `minutes`, both required.
  **Cores: what a job asks for is the most it holds (#396).** From 5 runs of its shape, history lowers the ask when their 90th percentile peak is under it, and never raises it: a peak follows what a run was given (a build or a test runner starts a thread per core), so a job that once had 8 would keep 8.
  When more than half of those runs used 90 % of the ask or more, its row and `jobq status` say `asked 4, used all 4 in 5 of 5 runs`. A build or a test runner says it nearly always; it means more cores would be used, not that the job needs them.
  A job's cap is what it reserved (#268). Only a job with no ask (from before #66) is sized by its kind's cost.
  **Minutes:** once the shape has history, it is used and the estimate ignored, however wide its spread. A machine's own history is not corrected for the cores its runs had, so the first runs on fewer cores are planned too short.
  For time, the sum of its steps' own history (`steps`) beats it too, but only real history (#69): each step with 2 runs of its key on this machine, or 3 on the machine it is scaled from. A thinner price is another job's guess, and the estimate stands (source `estimate, steps too thin`).
  Similar jobs' history (`like jobs`: the family's fallback, or a step's) never does: it stands in only for a job with no estimate (#148).
  Jobs the queue makes itself (CI holds) keep fixed sizes and need no estimate.
  Each job keeps its estimate (`cores`, `minutes`), what was used (`reserved`, `est_ms`, `est_p90`) and where that came from (`cores_source`: `history` or `history, like jobs` then `, recorded` or `, old`, `estimate`, `overbook`, `exclusive`, `ci` or `kind`;
  `time_source`: `history` or `scaled` (with `, like jobs` for the fallback, then `, recorded` or `, old`), `steps, …`, `estimate` (`estimate, steps too thin`) or `default`), and what it really took (`peak`, `ended` − `started`), to judge the estimates later.
  Those are the record of what its claim used. While it runs, its expected time (the plan's end for it, its row on the page, `jobq status`) is priced now, the same way as a waiting job's (#308), so a new rule or a new run moves it.
- **What can hold a waiting job (#125, no hidden rules).** Only these; each is shown:
  - **cores**: what it needs must fit the machine's budget beside what runs and what was placed before it (a running job holds its reserved cores, or under the 5-minute rule its recent peak + 2); the real load (`loadMax`) for a start now;
  - **CPUs** (#268), on a machine whose runs have CPU sets: its set (exactly its cores' CPUs) must fit the CPUs no running set holds (a running job keeps its set's CPUs under the 5-minute rule too); a CI hold has no set and counts none, as the worker runs it with none, #312);
  - **the browser limit**: a job needing `browser` takes one of the machine's `browserMax` places;
  - **beside a landing** (#401, a stop-gap until it is solved): on a machine with `gateBrowsers` in its config, no browser job starts while a `gate` runs there, or would still run when a planned one starts, with that many browser jobs beside it. What runs is not stopped, and the gate itself never waits for it. There a gate does not wait for a browser place either, though it takes one (#428): its browser tests come minutes later. The waiting job's row says it, and so does the machine's tile;
  - **exclusive**: an exclusive job placed on a machine holds it whole, and starts only once the machine is nearly idle;
  - **pairs**: `after` waits for its first to end, `same` for its first's machine;
  - **pins**: a pinned job (a CI hold, a probe) runs only on its machine;
  - **capabilities**: `needs` a machine offers, its `os`, the machine on and online (any machine runs any repo, #87);
  - **a machine whose pushes keep failing**: left out of the plan for 5 min (`pushFailing` on the page);
  - **a machine whose worker cannot run jobs** (#180): its beats say why (`cannot`), so it is left out of the plan while they do; every waiting job's row names it (`cannot run jobs: <why>`), and so does its tile.
    Today: a Windows plain worker that cannot build winjob (no csc.exe in `cscRoot`'s `Microsoft.NET`, default `%SystemRoot%`).
    It tries again about once a minute (every 12th beat), so installing the .NET Framework 4 puts the machine back with nobody touching the worker.
    A build that takes over a minute is stopped, and that is the reason (#197).
    An offline machine shows no reason: its last one is not what it says now (#197);
  - **a paused lane**: its waiting jobs are not planned until it is resumed;
  - **turn order**: priority, then lanes taking turns; a later job never delays an earlier one, and only the first 50 waiting jobs are planned (the rest wait behind them).
  No rule is keyed on a job's kind (a gate, a spec or a build share a machine alike), except a CI hold (`ci`): a pin the queue makes itself, at a fixed 6 cores held in full, never overbooked, and run on its machine even when that machine is off.
  A job that truly needs a machine to itself asks with `--exclusive`.
  Two landings in one repo never overlap because whoever submits them starts the next after the last one's exit, or sends it with `--after-end` while that one runs (and `land.sh` refuses if main moved): the planner does not know a gate.
- **Limits on the page:** `/api/state` gives each machine its `budget` and the `cores` its running jobs hold of it, and its `browserMax` and the `browsers` running.
  Every tile shows them in the same words, `18 of 30 cores held` and `browser 1 of 2`, with "–" for a value not given.
  Load has two measures, by name, on the tile and in a waiting job's reason alike (#175): *cores held* (the plan's budget) and *threads busy* (the real load).
  The tile's bar is cores held, its tick threads busy (none while unread).
  Each is amber past its own limit and says by how much: cores held past the budget (`34 of 30 cores held (over by 4)`), threads busy past the load rule's `loadMax` (`31 of 30 threads busy (over by 1)`); a machine with no `loadMax` has no threads limit (`9.8 threads busy`).
  A waiting job's load reason uses the plan's figure, the last reading plus what was claimed since and what the plan starts now: `the tower: 21 of 30 threads busy or starting; this job adds 12`.
- **Load rules:**
  - the real-load check (a machine's `loadMax`);
  - the overbook (a machine's `overbook: { after, cores }`): the first waiting job, not exclusive and not CI, may start after `after` seconds on the free cores. That is at most budget + `cores` − used, within the real load's room and the CPUs no set holds (#268), never more than its cost and at least 6, and only while the machine is under half busy. On a machine with CPU sets it starts a job only at its full cost (#282): a set is its run's cap to the end, so a cut would throttle it; it waits, and its row says why. A run the overbook cut (`cores_source` `overbook`) feeds no estimate with its peak and grows nothing (its history row has `overbooked`; a row from before #282 is marked from its job's `cores_source`, #285); its time still counts;
  - the 5-minute rule: a job running 5 min or more holds only its most over the last 5 min + 2 cores (never for CI holds or exclusive jobs);
  - a 12-core cap per job, and fixed 6-core CI holds.
- **A run with no CPU (#156):**
  - Each beat carries each live run's CPU use. A run under 0.05 cores is near idle.
  - A running job that stays near idle past its window gets `noCpuSince` in `/api/state`. Its row then reads `… · no CPU for N m` in the over-time colour, and `jobq status` says `no CPU for N min`.
  - The window is 10 min, or twice the 90th percentile of the longest near-idle stretch of the last 15 finished runs of its shape (else its fallback), whichever is longer. A family with fewer than 5 such runs uses twice its largest stretch instead, since the percentile would land on its shortest run (#166). A family that sleeps on purpose gets a longer window.
  - Only a run that ended on its own with exit 0, and that the server watched from its claim, teaches the window. A hung run that was cancelled, failed, killed at its max or lost never widens it, and one outlier cannot stretch the percentile.
  - It is only shown: the job's lane decides whether to cancel it.
  - A CI hold is never flagged: its own process only sleeps while the runner's job, outside its tree, does the work.
  - A run that sent no CPU sample at all teaches no window.
  - The stretch is kept in memory, so after a server restart the flag can come late, never early.
  - A run whose worker reports no CPU (a plain run on Windows, #159) is never flagged.
- **An exclusive job** (`exclusive` with `max`, placed by its needs like any job; #46) takes a whole machine. From the moment it is placed there the machine drains for it: no overbook, and nothing new that would delay it. The running jobs finish, and then it runs alone until it ends.
  - **Filling the drain (#385):** another job may start there if its planned (p90) end is no later than the drain's bound. The bound is the exclusive job's start as planned when the drain began (the end of what ran there then), or its start now if that is sooner. The server keeps it (`drains` on the job, over restarts too), so neither a filler that overran nor a new plan moves it: after it nothing new starts there, and the exclusive job waits at most for a filler that overran.
  - Only the first exclusive job on a machine drains it; one behind it has no bound yet. A job that goes before it in turn order is no filler: it is placed first, as ever.
  - The rows say so: the exclusive job's (`drains for it: only a job that ends by ~16:30 may start there`, and which did; once that time is past `no job behind it starts there`), a filler's (`fits before #n`), and that of a job that would end too late.
- **Job pairs (#47):**
  - A job `after` another starts only once that one is done, and is planned from its end. If that one fails or is cancelled, it is cancelled too.
  - A job `afterEnd` another (`--after-end`, #393) is planned the same way, and starts once that one has ended, whatever its result: done, failed or cancelled. So the next landing gate, sent while one runs, gets its cores even after a red one.
    When a newer job with its key replaces that one, it waits for the newer one's end instead. When that one ends without ever starting (cancelled, `no-commit`), it waits for what that one waited for. So of gates sent behind each other, no two run at once.
  - A job `same` as another goes only to the machine that one runs or ran on, and never before that one starts. If that machine is away or off, it waits, says since when, and never moves.
  - A waiting first job goes only where its `same` followers can follow it. If a follower can run on none of those machines, the first says which follower it waits for.
  - A follower is walked right after the job it follows (of two that still wait, the later one), so its place is taken before any other's. A follower of a job that no longer waits goes first within its priority.
  - Two exclusive jobs hold the machine across the pair.
