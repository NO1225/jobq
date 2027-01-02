# Setting up machines

Several machines, services that start by themselves, GitHub logins, temperatures, CI runners.

[README](../README.md) · [The planner](planner.md) · [The server](server.md) · [The API](api.md) · [The page](page.md) · [The command line](cli.md) · [The worker](worker.md) · **Setting up machines** · [Working on jobq](development.md)

*These pages were one long page once: "below", "above" and "see …" may mean a part that now stands on another of them. Numbers like #123 come from the private repo where jobq was first written. They only mark why a rule is there.*

## Getting started
1. **The server's config.** Copy `examples/config.json` to `local/config.json` (git-ignored). It sets:
   - no repos: any repo runs, with no setup per project (#87). `origin` is where a repo's commits come from, `<origin><owner>/<name>.git` (default `https://github.com/`); `owners`, if given, takes only those owners' repos (`"owners": ["org"]`);
   - the machines: name, os, a core `budget`, `browserMax`, `never` (a capability you take away from it, "never run X here": `["gpu"]`, or with the reason `jobq status` and its tile then say, `{ "gpu": "<why, since when>" }`; without `gpu` a job that prefers one draws in software there too, #401; what a machine offers is found by its worker, #114), `drawsOn` (browsers draw on another chip than its usual one for a while: `{ "chip": "AMD", "why": "<why, since when>" }`; see GPU pages, #401), a `speed` (only a seed: the pace of a machine with too little work shared to learn its own, #316), and `push` for a machine its commits are pushed to (`ssh://<host>`; the path is the worker's own `<home>/repos`, from its claim). A machine with no `push` reads the server's mirror (the server's own machine);
   - the tokens, by name and role (below);
   - optionally `keptFiles`: how long kept files stay (see `files/` in [The server](server.md));
   - optionally `kinds`: rules that turn a command into a kind.
2. **Tokens.** Put each token's value in `<JOBQ_DATA>/tokens.json` (`{ "<name>": "<value>" }`, 16 characters or more) and give each machine its own value in a file of mode 600. A token travels only in the `x-jobq-token` header: never in a URL, a log line, the page or a job's environment.
3. **Start the server:** `node --no-warnings=ExperimentalWarning server.mjs` (settings below).
4. **Each machine:** write a worker config like `examples/worker-*.json`. Start it with `node worker.mjs <config>`, or let `jobq install <machine>` set it up as a service (below).
5. **Submit:** from a clone whose origin is on GitHub, push first, then:
   ```
   jobq submit --lane me --kind unit --cores 2 --minutes 5 --wait -- npm test
   ```
   Open `http://<server>:8800/` to see the queue.

## Installing on a machine
`jobq install <machine> [--dry-run]` sets up one machine's jobq pieces from its entry in `jobq.local.json` (beside `jobq.mjs`, or `JOBQ_LOCAL`; git-ignored; copy `examples/jobq.local.json`). Each step is printed, then run; `--dry-run` only prints them. `jobq uninstall <machine>` takes away only what install put there.
- **Linux:**
  - `/etc/jobq/env`, from the entry's `env` (only `JOBQ_*` names, plain values);
  - the worker as a systemd user service (`"service": true`, and `"linger": true` to run from boot with no login);
  - optionally:
    - `slice`: the scopes' budget, `jobq.slice` with `cpuQuota`, and optionally `memoryMax` (e.g. `10G`: all runs' memory together, with no swap; on a machine someone also uses, #99);
    - `ci`: the runner hooks, which need `env.JOBQ_CI_RUNNER_DIR`.
- **Mac:** a LaunchAgent for the worker (`"service": true` starts it), with `PATH` from the entry or node's folder first. A `server` (`data`, `config`, `listen`) gets its own LaunchAgent, `com.jobq.server`, kept alive and logging to `<data>/server.log`; it starts before the worker and stops after it. A machine may have a server and no worker.
  - Give the worker's `home` a folder whose name ends in `.noindex` (#447), e.g. `~/jobq-data.noindex`. macOS reads every file a job writes for its search index (Spotlight), but none in a folder so named, nor in a hidden one (`~/.jobq/worker`, what `jobq init` makes). On one Mac that took 0.67 of a core on average beside an hour of jobs, one core or more in 32 % of the looks (29 December 2026), for the checkouts' packages and the caches; with the folder so named 0.09 of a core, and 1 % (30 December 2026, 75 minutes). No setting of the Mac is touched, and everything else stays searchable.
  - An installed Mac: with its machine off and no run there, stop the worker, move `checkouts`, `cache`, `runs`, `pairs`, `repos`, `slots`, `state.json` and `tools` to the new folder, change `home`, start it. `tools` holds its `gh`: a worker whose home has none installs the pinned one at its start, and looks again every 3 minutes; until it has it, its tile says `gh missing` and no push job goes there. The next job of each checkout writes its paths anew.
- **Windows:** logon tasks that run the server (`server`) and the worker in hidden cmd loops.
- **Every OS, `cli`:** the agents' own `jobq`, from any folder (#87). `cli.bin` (default `~/.local/bin`, a folder on their PATH) gets a `jobq` that runs this `jobq.mjs` with the machine's server and submit token, never the caller's: `cli.url` (else `env.JOBQ_URL`, else `http://127.0.0.1:8800`) and `cli.tokenFile` (default `~/.jobq-token`). On Windows a `jobq.cmd` goes beside it for PowerShell and cmd; Git Bash takes the other. The token file must already be there; install stops before writing if it is not. `jobq install <machine> --cli` does only this step (and `uninstall --cli` removes only it), on a machine whose other pieces are already in place.

**One Mac as its own server and worker (#321):** `jobq init <machine>` writes, from nothing, everything `jobq install <machine>` then starts. The name is lowercase letters, digits and -, as the server's config takes it.
- its entry in `jobq.local.json`: a server on `127.0.0.1:8800` (`--listen` for another address, e.g. its Tailscale one too), its data in `~/.jobq/data`, the worker, `"service": true` and the agents' `jobq`;
- beside that file, in the git-ignored `local/`: `config.json` with this machine alone (`budget`: its performance cores less one, or `--budget`; `browserMax` 1) and `workers/<machine>.json`;
- the worker's `yieldToUser`: its runs give way to the person at the Mac;
- new random tokens: the server's `tokens.json` and the worker's and agents' token files in `~/.jobq`, each 0600 (the data folder 0700), never printed.

It never writes over a file that is there, so it is only for a machine with no jobq yet; `--dry-run` lists the files. On Linux it refuses: install starts no server there.

Tokens are never written by the installer: the agents' `jobq` reads the submit token from the file named in `cli`.
An entry with lane's old keys (`lane`, `holdTokenFrom`, `state`, `groupUsers`) is refused (#87): remove them. A machine installed before keeps lane's files until they are removed by hand (`/usr/local/libexec/jobq/lane`, `/var/lib/jobq`); uninstall no longer knows them.

**Deploying a new version:** a server change that refuses what old workers send ships worker first, then server; or the server keeps taking the old form for one release. Otherwise the old workers cannot claim until each restarts (#87's deploy).

## GitHub access
Run `jobq install <machine>` on each worker. It verifies the pinned GitHub CLI release against its SHA-256 digest and installs it under the worker's own `tools/bin`. A Docker worker also gets the Linux CLI in `tools/linux`, mounted read-only in jobs. Run the same installer on upgrades to pick up the new pin.

Click **Log in to GitHub** on the machine tile, then enter the displayed code at [GitHub's device page](https://github.com/login/device). The worker runs `gh auth login --web --insecure-storage` and `gh auth setup-git` as the worker user. Every OS keeps that login in the worker user's gh config, never the OS keyring (Credential Manager, Keychain, a secret service): a plain job's gh, with an empty config of its own, would find a keyring login (#100). Treat that user's gh config as a secret.

The worker checks the active github.com login at startup and every three minutes. A working login with `repo` adds `gh-push` automatically. Missing `workflow` warns on the tile and still allows ordinary pushes. The page receives only a status and a temporary device code. Use this page only on a private network you trust.

Only request `--needs gh-push` when the job needs to write to GitHub with the machine's login.
- **A `gh-push` job** gets a gh config of its own run: a mode-600 `hosts.yml` in the run's `sh/gh`, mounted read-only at `/jobq-gh` in Docker, and deleted when the run ends. It also gets the `gh auth git-credential` helper.
- **No token is ever in a job's environment.** Other jobs' `GH_CONFIG_DIR` names a folder that does not exist, and every job's inherited GitHub credential helpers are reset.
- **This controls only what jobq passes to jobs.** Native jobs still run as the worker user and must be trusted: they can read its files. A login someone made in the OS keyring by hand is one their gh would find. A plain or winjob machine checks for one every 3 minutes, as a job's gh would see it (exit code only), and its tile says `a job's gh finds a GitHub login in the OS keyring` until it is removed (`gh auth logout` on it, then **Log in to GitHub** again). A docker machine's jobs cannot reach the keyring (#100).
- **Docker jobs run as the image's user,** root for most images. Root inside the container can read every mount of its run. With `docker.user` (#102) the job runs as that user.

## Machine readings
Every worker should report CPU temperature. A missing reading shows its cause in warning colour. Linux reads coretemp through hwmon. WSL needs its Windows host to update `temps` at least once a minute.

On Windows, run Core Temp at logon and give the worker an absolute `temps` path writable by the task user.
The `jobq temperature` task reads Core Temp and page-file usage every 30 seconds.
A file 90 seconds old expires.
On macOS, install needs Git and the Xcode command line tools.
It builds a pinned smctemp, checks the sensor without sudo and records the binary path in the worker config.
Set `smctemp` to choose its destination.
The default is `<worker home>/tools/bin/smctemp`.

RAM shows the percentage unavailable for immediate use. Linux uses MemAvailable, macOS uses kern.memorystatus_level and Windows uses available physical memory. Swap shows used MB and warns when usage rose since the previous sample.

## CI runners (GitHub Actions)
On a machine with an Actions runner:
1. Put the machine's `ci` token in `~/.jobq-ci-token` of the runner's user (mode 600).
2. Point `ACTIONS_RUNNER_HOOK_JOB_STARTED` / `_COMPLETED` in the runner's `.env` at `jobq-ci-start.sh` / `jobq-ci-done.sh`.
3. Restart the runner.

How the hooks behave:
- **The start hook** asks for a hold (`POST /api/ci/hold`, pinned to its machine, top priority, 6 cores) and waits until it runs. There is no fallback, and CI never blocks on jobq:
  - jobq does not answer (no connection, 5xx, or no answer in 15 s): it asks again every `JOBQ_CI_RETRY` s (15), saying so once a minute;
  - the machine's worker is silent for `JOBQ_CI_SILENT` s (300), or `JOBQ_CI_MAX_WAIT` s pass (3 h, from the hook's start): it gives the hold back, and the CI job runs without one;
  - jobq refuses the hold (any other code), the hold ends before it runs, or its id cannot be kept: the CI job runs (a hold already made is given back), with a line saying so.
- An off machine still runs its own runner's CI holds. A hold left by a CI job that ran no done hook is superseded by the next one (same key, `ci-<runner>`).
- **The done hook** cancels the hold. With jobq down it changes nothing: the hold's process ends with the CI job, and the worker reports it.
- **The hold's process**, `jobq-ci-hold.sh <repo> <job>` (the server's `ci.cmd`, by default `/usr/local/libexec/jobq/jobq-ci-hold.sh`), holds the cores until its runner has no `Runner.Worker`, because a cancelled CI job runs no done hook.
  - It checks at once, then every `JOBQ_CI_HOLD_EVERY` s (15), and ends after 6 h at most.
  - Its runner is the folder in `JOBQ_CI_RUNNER_DIR` (in `/etc/jobq/env`, no default).
    It matches by the path its `Runner.Worker` was started with: `<dir>/bin/Runner.Worker`, or `<dir>/bin.<version>/Runner.Worker` once the runner has updated itself and `bin` is a link.
    That is by name, since the worker's user may not be able to read the runner's home; when it can, it also matches by the file it runs (links, a relative start).
    So another runner on the machine keeps nothing.
- The hooks and the hold read `/etc/jobq/env` (`JOBQ_ENV`) for `JOBQ_URL`; with none, the CI job runs without a hold.
  - The runner starts the hooks with `bash -e`: they turn it off first, and always exit 0.
  - The token goes to curl in a header on stdin, never in a command line.
  - Env: `JOBQ_CI_TOKEN_FILE`, `JOBQ_CI_DIR` (default `~/.jobq-ci`, the hold's id), `JOBQ_CI_POLL` (default 5), and the runner's `RUNNER_NAME`, `GITHUB_REPOSITORY`, `GITHUB_JOB`.
  - The waits are whole seconds, at least 1, with few digits; a bad value means its default, never a failed hook.
