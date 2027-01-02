# Working on jobq

What each file is, how to run the tests, what is not there yet.

[README](../README.md) · [The planner](planner.md) · [The server](server.md) · [The API](api.md) · [The page](page.md) · [The command line](cli.md) · [The worker](worker.md) · [Setting up machines](install.md) · **Working on jobq**

*These pages were one long page once: "below", "above" and "see …" may mean a part that now stands on another of them. Numbers like #123 come from the private repo where jobq was first written. They only mark why a rule is there.*

One job queue for a few machines. An agent (a person, a script or an AI agent) describes a job: a pushed commit, one command, and what the job needs (an OS, a browser, a GPU, a secret). Each machine that is switched on pulls the next job it can run. The server plans where every waiting job will run and when it will be done, from what jobs like it took before. You can see all of it on one page.

The server and workers use Node 24 without installed packages: `node:sqlite` for the database, `node:test` for the tests, git and bash for the runs.

## How it fits together
- **The server** (`server.mjs`) runs on one machine. It keeps the queue, the history and the logs, and mirrors each repo so it can push the job's commit to the machine that runs it. It serves the API and the page.
- **A worker** (`worker.mjs`) runs on each machine. It claims jobs, checks out each commit in a slot worktree, runs the command under a CPU cap (systemd scopes on Linux, docker on Windows, plain process groups elsewhere), streams the log, and reports the result.
- **The CLI** (`jobq.mjs`, `bin/jobq` on PATH) is what agents use: `jobq submit`, `status`, `log`, `wait`, `cancel`, `machine on|off|probe`, `install`. Its `jobq help` carries the rules: a job states its needs and limits, never a machine (#68), and how to estimate.
- Optional: **GitHub Actions runner hooks** (`ci/`), so CI jobs take their place in the same queue.
- One way in (#87): every job comes through `jobq submit`, from any folder of any repo, once its commit is pushed. There is no local queue command (the old `lane` is gone).

## Files
- `plan.mjs`: the planner (pure). Details are below.
- `server.mjs`: the HTTP API, the database, the code mirror, the silent-machine and max-time checks, and the keeper.
- `alert.mjs`: wakes somebody when jobq stands still ("Waking somebody" below).
- `jobq.mjs` (and `bin/jobq`, its wrapper for PATH): the CLI. `jobq help` has it all.
- `worker.mjs`: the worker, one per machine (below).
- `cache.mjs` stores and trims each repository’s persistent build cache.
- `paths.mjs`: `posix()`, the one forward-slash path helper for the worker and the cache.
- `update.mjs`: a worker follows the server's commit by itself, forward or back (#353).
- `vitals.mjs`: the machine's CPU and GPU load and temperatures, memory, disk and throttling.
- `page.mjs` builds the page view and shell. `live.mjs` fetches updates and `template.mjs` applies them with lit-html. No build or CDN is needed. After `npm ci`, `node bin/page-preview.mjs` prints a static preview with `test/fake-state.mjs`'s made-up data.
- `lit-html.js` contains lit-html 3.3.3 (bundle SHA-256 `2f3eee6a2c6a2071c50223c0f13e29d3f71724c2439c945e3e8b0135af033736`) and its repeat directive (BSD-3-Clause, see `lit-html.LICENSE`).
  To refresh it, extract the npm tarball to a temporary directory and put `entry.js` beside the extracted `package` folder with `export { html, render, nothing } from './package/lit-html.js'; export { repeat } from './package/directives/repeat.js';`.
  Run `npx esbuild@0.25.12 entry.js --bundle --format=esm --minify --outfile=lit-html.js` there and copy the result and license here.
- `outcome.mjs`: what a run came to, for the page's history and `jobq status` (#202).
- `kinds.mjs`: the command's rules (`cmdProblem`) and the default time limit.
- `ci/`: the Actions runner's hooks (below).
- `tools/replay.mjs`: the estimator's check (#69): it replays a copy of a database's history through another tree's `plan.mjs` and this one's, and compares their errors. A change to `shapes()` or the estimator should not predict worse than its base on the same history. Its top lists the arguments.
- `tools/queue-replay.mjs`: the planner's check: the recorded jobs of a day arrive again, another tree's `plan.mjs` and this one's place them, and it compares the waits: totals, and who waits longer. **A planner change is judged by at least six runs a day with shifted submits, on a quiet day and a full one, never by one run**: one run's total moves by a quarter by itself (#395 looked 18 % better in one run and was 10 % worse in six). It refuses fewer. Read its pairs: one run of each side with the same shifts, their difference, landings and other jobs apart, with the 95 % range; a range that holds 0 shows nothing (#428).
- `install.mjs` and `install/`: `jobq install|uninstall <machine>`, from `jobq.local.json` (below).
- `init.mjs`: `jobq init <machine>`, one Mac as its own server and worker, from nothing (below).
- `machinename.mjs`: a machine name's rule, for the server's config and `jobq init`.
- `examples/`:
  - `config.json`: the server's config;
  - `worker-linux.json`, `worker-mac.json`, `worker-windows.json`: worker configs;
  - `jobq.local.json`: the installer's config.
- `test/`:
  - `plan.test.mjs`: the planner;
  - `server.test.mjs`: the server end to end on 127.0.0.1, with fake workers and a hand clock;
  - `cli.test.mjs`: the CLI as a child process;
  - `worker.test.mjs`: the worker's pieces, and a real worker process with the plain runner;
  - `controls.test.mjs`: the page's controls and `GET /`;
  - `page.test.mjs`: the page's escaping and controls, from `fake-state.mjs`;
  - `ci.test.mjs`: the runner hooks against a real server;
  - `install.test.mjs`, `kinds.test.mjs`;
  - `ownonly.test.mjs`: `ownonly.mjs`, the helper that makes a path this user's alone;
  - `world.mjs`: their shared test world;
  - `profile.mjs`: a fixture profile for every child a test starts (home, APPDATA, LOCALAPPDATA, XDG folders, gh's config; `childEnv`), and the guards that fail a test whose child could reach, or reported, a path in the machine's own profile;
  - `acl.mjs`: who may open a path on Windows, read back by SID.

## Tests
Run `npm ci` for jsdom (page tests only), then `node --test` (Node 24, git on PATH).
On Windows the worker tests use Git Bash (`C:/Program Files/Git/usr/bin/bash.exe`).
Node also counts each helper file in `test/` (`world.mjs`, `profile.mjs`, `acl.mjs` and the like) as a test file, so it reports one more for each.
No test reaches the machine's own profile: a worker or caps.sh started by a test gets a fixture one, and a test that would start one with the real profile fails.

The Linux-only tests send signals, so they run in a throwaway container as its unprivileged `node` user, never as a real machine user. `--init` gives the container a process that reaps orphans; without one, a killed job's orphans stay as zombies and the kill tests wait for them.
```
docker build -t jobq-test:local test
git archive HEAD | docker run --init --rm -i --cpus 2 --memory 2g jobq-test:local bash -c \
  'mkdir /w && tar -x -C /w && chown -R node:node /w && su node -s /bin/bash -c "cd /w && git init -q && git add -A && npm ci --ignore-scripts && node --test"'
```

## Not yet
- The keeper's `start` commands.
- A `Host` header check on the open routes, against DNS rebinding from a page on another site.
- A run whose processes would not die keeps its slot only until the worker restarts: keep stuck slots in state.json.
- `jobq status` shows the lanes and which are paused.
