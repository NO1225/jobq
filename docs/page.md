# The page

What each part of the page shows, and why it is worded so.

[README](../README.md) · [The planner](planner.md) · [The server](server.md) · [The API](api.md) · **The page** · [The command line](cli.md) · [The worker](worker.md) · [Setting up machines](install.md) · [Working on jobq](development.md)

*These pages were one long page once: "below", "above" and "see …" may mean a part that now stands on another of them. Numbers like #123 come from the private repo where jobq was first written. They only mark why a rule is there.*

## The page

- a tile per machine with its switches and its capabilities (what it offers as chips; one `+N not here` chip whose popover gives each one any machine has that it lacks, with why: its check's reason, "never, by config", "not reported", or "–"; gh-push while its GitHub login can push; the same names on every tile, #114, #175;
  a check that was ok and now fails is an amber `browser lost at HH:MM` until it is back, across a restart too, or until the config's `never` takes it away), its likely next jobs (`≈7 likely next`, the plan's estimate) apart from the ones pinned or chained to it, and, offline, a red border, `last seen 12 m ago` and its values dimmed.
- In order (#175): one summary line under the title (`4 running · 10 waiting · 1 over time · 1 likely hung · pc draining · mac throttling, CPU hot, RAM high, disk low · pad offline · refactor paused`, each linking to its section; an offline machine's old vitals are not news;
  a lost capability and a GitHub login problem are named too), the machines, running, waiting with the lanes as chips in its header (a paused one amber, its Pause or Resume in it), then history.
- History says what happened, as `jobq status` does (#202): how it was stopped (`cancelled`, `past its max`, `stopped` with no exit of its own), else its exit, with its failed tests when the exit says it failed (`3 failed` in red, the exit a tap away; a run that exits 0 has passed, its log's failed count a tap away, #83), its time in the running row's words (`24 m · past ~20 m, usually done by ~28 m`;
  past its p90, or its estimate with none, `33 m · over by 13 m (expected ~20 m)` in amber), `yesterday 23:10` (by the calendar) or a date when not today, "–" in every blank, the peak temperatures; ten rows, the rest of the server's 50 behind "show 50" (the page's own, no request).
- The header says how fresh it is, `updated 5 s ago` by the browser's wall clock (a phone woken after hours says so at once), amber past 15 s.
- It updates in place every 5 s while visible, binds values as text, and sends its controls as JSON requests.
- A waiting job's line says where it will likely run and when: that is the planner's estimate, not an assignment, and it can change until a machine takes the job.
  Only a pin or a same-machine chain binds a job to a machine, and those are named plainly.
  The line then says why the job is not running yet in one reason (#175): the likely machine's, or one no machine owns (its first, the queue's front), else the first machine's, with how many other machines.
- Every other reason the planner and the server give is one click away, under "why not elsewhere" ("other machines" when there is no likely one): a row per machine with the cores the job would take there (see the planner's "Why not now"): the cores or browser places a machine has free, a job holding a machine whole or held for one, a job planned before it, the machine's load, its first,
  what each machine lacks, a machine out of the plan and why (off, offline, pushes failing), the machine its chain waits for, waiting behind the first 50, a follower no machine can run, another machine the plan prefers, or its paused lane.
- A full machine's browser places say once, on its tile, when the first frees.
- Every time on the line is an estimate ("~").
- Rows (#175) are one grid, running and waiting alike: what the job does (a short title: its main step, a Playwright one first: its files or folder, `+ N` more, `-g`, shard and `×N` repeats;
  else its first step that is not plumbing (a `return`, `continue`, `break`, `trap` or `shift`, a version print) or the build before the work, by name: a script with its arguments (a gate's every PR), any other tool (the one `npx` runs) with its first real argument (no flag, no flag's value by its tool's rule: `ssh` and `gzip` have their own lists, so `ssh -t host` reads `ssh host`;
  a script's long flag takes a word, not a number; else `-c`, `-t`, `-g`, `-p`, `--test-reporter`… take one, #214); then `· N more steps`; a shell function's call, wherever it is defined, is read as its body, a here-document as text, a variable set earlier read with its value (`SPEC=tests/e2e/x.spec.ts`, then `pw $SPEC`;
  unquoted values for titles only, so no shape or history key moves, #206), any other `$` word not shown, "–" when nothing names the work (an unquoted `bash -c a b c` runs only `a`, as bash does); the full command in its `command` toggle), its lane, its machine slot (where it runs or is bound; the plan's guess as `≈ tower` in italic;
  "–" placed nowhere) and its cores (a running job's held, a waiting one's the plan gives it; `asks 4 cores` when the plan gives it none; "–" for none, never "auto", #215), its time, its buttons on the first line, then its last line or why it waits.
- Under 1050 px the title takes its own line and lane, machine and time keep fixed columns; a phone stacks them.
- Chips only for what sets a job apart (not a need every machine that is on offers, not a normal priority, no estimate chip once it runs).
- A running job has one expected time, the planner's, with a bar: past the estimate and within its p90 it says `22 m · past ~20 m, usually done by ~28 m`; past its p90 it is `31 m · over by 13 m (expected ~18 m)` in amber, and no CPU past its window is red, `no CPU for 14 m · likely hung`; the time's source is a tap away.
- Cancel asks in full (`Cancel #812 (spec, bugs) on the tower? It has run 14 m; that work is lost.`) and is red only under the pointer or focus; To front asks too, since the page cannot undo it.
- Every explanation (a hold, push failing, the bar and its tick, where a time comes from, a result's exit, a running job's whole last line, on the `…` beside its text, which selects, #213) is a popover a tap, a click or a key away, never only a title (#175 d).
- Tiles are four in a row from 900 px; a tile lists its vitals one a line, label left and value right, so none wraps (#213).
- On a phone (under 600 px) a tile is one row: its name, state, bar, CPU and its warnings in the summary's words (`CPU hot` and `GPU hot` in red, `RAM high`, `disk low`, `cores over by 2`, `browser lost`…; one list for both).
  An offline one's row says only that and when it was last seen, never its old vitals, and its stale line stays in sight.
  A history row is a two-line card; opened, its cells say what they are in their column headings (#213).
  A tap on either shows the rest, and it stays open across polls.
- An open popover stays open when its row moves (#213).
- It may not be framed (`X-Frame-Options`, `frame-ancestors`).
