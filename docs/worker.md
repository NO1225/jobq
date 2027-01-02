# The worker

What a machine does with a job: its config, slots, limits, log and kept files.

[README](../README.md) · [The planner](planner.md) · [The server](server.md) · [The API](api.md) · [The page](page.md) · [The command line](cli.md) · **The worker** · [Setting up machines](install.md) · [Working on jobq](development.md)

*These pages were one long page once: "below", "above" and "see …" may mean a part that now stands on another of them. Numbers like #123 come from the private repo where jobq was first written. They only mark why a rule is there.*

## The worker
`node worker.mjs <config.json>`, one per machine. A second start leaves a live one alone (`<home>/worker.pid`). It needs Node 24 and git; nothing to install.

- **Config** (see `examples/worker-*.json`; `~` and `$VAR` are expanded from the worker's own environment):
  - `machine`, `url`, `tokenFile`;
  - `home`: its runs, slots and state;
  - `runner`: `plain`, `systemd` or `docker`;
  - `bash`: the shell a run's scripts and its command run on, each started on `"$BASH"`, never the first `bash` on PATH (#183).
    The command's own `bash x.sh` and `#!/usr/bin/env bash` scripts get it too: a run puts the worker's `bash` folder (in its home, holding only a two-line script that starts that bash) first on PATH, after the prelude and before jobq's tools, unless the first `bash` there already is it.
    No other tool of the bash's own folder moves (#189).
    In a container, the image's bash;
  - no `repos` (#87): a repo's bare is `<home>/repos/<owner>/<name>.git`, made on first use: by the server's first push there (its `refs/jobq/<id>-<attempt>`), or, reading the mirror, by the worker;
  - `env`: the machine's environment for runs;
  - `prelude`: a bash file each run sources first (below). When it is not the file at least two other online machines have, the tile and `jobq status` say `other run settings than laptop, mac, pc (job-env.sh)` (#449). It stops nothing. Two against two says nothing;
  - `cacheRepoBytes` (4 GiB) and `cacheBytes` (8 GiB) set the cleanup targets per repo and across the machine.
    Both take nonnegative integer byte counts.
    After startup recovery and each checkout job, the worker trims idle caches to the repo limit first, then the total.
    It removes whole top-level entries, oldest first, counting regular file sizes without following links.
    An entry's age is the newest modification time inside it, its own included, so a folder written to deep inside counts as in use.
    Busy caches (matched by their key, however the path is spelled) are excluded until their last job finishes, so usage can temporarily exceed both limits.
    A job's start waits on any tidy, so a tidy walks only the caches that may have changed: one a job has used since its last walk, or one that was busy.
    The rest are trimmed from what the last walk found (#151).
    The start-up tidy runs beside the first beats (`cache tidy at start: N removed`), a new job's cache waiting for it; while a run that would not die may still write, no tidy runs (`cache tidy paused: a run would not die`, said once).
  - `tmp`: a fixed TMPDIR (a build cache may key it);
  - `yieldToUser` (a Mac's plain runner, #321): `true` on a Mac someone works at. Each run starts under `taskpolicy -b` (background QoS: the efficiency cores, throttled I/O) and `nice 10`, and its children inherit both, so the desktop stays quick. It slows a run whenever the Mac is busy, so a Mac that only runs jobs leaves it off. `jobq init` sets it.
  - `vitals`, by what it reads:
    - `wsl`: a Windows-side `cpu=74 fan1=2900` temps file, or jobq's own Windows one (JSON, its CPU only, #99), and WSL's nvidia-smi;
    - `windows`: a `{ "at": 1797212721, "cpu_temp": 74, "swapMB": 32 }` temps file, and nvidia-smi;
    - `linux`: hwmon;
    - `mac`: pmset, sysctl and smctemp;
    - `none`;
  - `temps`: the temperatures file `wsl` and `windows` read;
  - `smctemp`;
  - `docker` (below);
  - `beatMs`;
  - `secrets`: `{ "<name>": "<folder>" }` (below).
- **Claims** carry a request id, which it keeps until the server answers 200, 204, 503 or any 4xx. A lost reply gets the same claim back, and the worker never gives up on a claim.
- **A run:**
  1. Each slot has a private checkout at `<home>/checkouts/<owner>/<repo>-s<n>` with the submitted SHA detached, its own GitHub HTTPS origin and its own refs. It shares objects with the local mirror through Git alternates; the mirror keeps a ref per slot at the commit it holds (`refs/slots/<owner>/<repo>-s<n>`), so a gc there keeps what a slot needs (#100). Its node_modules stay; every other file a run left there, ignored or not, is gone before the next (#407).
     A run takes a free slot of its repo that already has a checkout (#48): the one that last ran its commit, else the one used last (its `.git/HEAD` and that file's time, touched at every checkout); a new slot only when every such slot is held. Its row on the page, its history row and `jobq status` say which: `slot s1 reused (last ran <sha>)`, or `fresh slot`. A reused slot keeps none of the last run's refs (#286): at its checkout it holds the job's commit only, detached, with no remote ref, branch, tag, reflog or FETCH_HEAD of a job before, so one commit sees the same refs in every slot.
     **A run never sees what an earlier one wrote (#407)**, however that one ended: the checkout runs `git clean -ffdx -e node_modules` (a container's work copy the same). node_modules stays: it is jobq's own install, done again wherever a lockfile's last one did not finish. What is to last between runs goes in `JOBQ_CACHE`.
  2. `npm ci` or `pnpm install --frozen-lockfile` runs only where a lockfile (top level or one folder down) changed since that slot's last install. It runs inside the job, so the job's cap applies.
     A checkout with a `pnpm-lock.yaml` gets a pnpm for the whole run, its command and package scripts too (#292): the version its `package.json` names in `packageManager` (`pnpm@x.y.z`; the lockfile folder's, else the top one's), through `corepack`, else `npx --yes`, each with its cache in the repo's jobq cache and no prompt. None named: the `pnpm` on PATH, else `pnpm@latest` the same way. One line says which: `[jobq] pnpm: pnpm@10.15.0 via corepack`, `… via npx`, `[jobq] pnpm: from PATH (<path>)`. Neither corepack nor npx: the run stops with 127. A machine needs only node. A container's image brings its own.
  3. One more beat, so a cancel during the checkout stops the job here.
  4. The command runs through bash in its own process group.
  - A gate runs in a checkout of its commit like any job, on a machine that has what it needs (`--needs`). A CI hold runs in its run folder.
- **Environment:**
  - The run gets the worker's own environment minus every `JOBQ_*`, then the config's `env` (never one of the names jobq gives a run: `JOBQ_CORES`, `JOBQ_CAP`, `JOBQ_PORT`, `JOBQ_PAIR`, `JOBQ_CACHE`, `JOBQ_RUN`, `JOBQ_TIMEOUT`), then jobq's names for the run:
    - `JOBQ_CORES`: its reservation;
    - `JOBQ_CAP`: its cap in whole cores;
    - `JOBQ_PORT`: the first of its 20 ports;
    - `JOBQ_RUN`: `<machine>-<id>-<attempt>-<nonce>`, on every process of the run: its own on the machine, though another worker there (another server's) runs a job with the same machine name, id and attempt (#163).
      Its systemd scope is `jobq-<JOBQ_RUN>`; its Docker container is `jobq-<JOBQ_RUN>` too, labelled with it (`jobq.run`) and with the worker's home (`jobq.home`), so on a shared Docker daemon a worker's start-up sweep removes only its own containers (#168);
    - `JOBQ_CACHE` gives checkout jobs a writable directory shared by jobs of the same repo on this machine across commits and slots. It is `<home>/cache/<sha256(lowercase owner/repo)>` on the host and mounted at `/jobq-cache` in Docker. Use independent keys and atomic writes for concurrent builds. Keep only disposable data here and never store credentials.
    - `JOBQ_PAIR`: its pair's folder;
    - `TMPDIR`.
  - jobq sets no tool's own names. The machine's `prelude` maps them: for example `JOBQ_PORT` to what the tests read, and `JOBQ_CAP` to the build tools' core counts.
  - A prelude that fails, or cannot be read, fails the run.
  - The worker API token never reaches a job. GitHub login is separate (see GitHub access below).
- **A run's CPU set (#253):** each run's threads stay on CPUs of its own, as many as its cap (#268: exactly that many; whole cores while they are free).
  Its row on the page and `jobq status` show it (`CPUs 0-5`).
  - One allocator, in the worker: a run gets CPUs no running set holds (whole free cores first, the lowest, then the free thread of a pair another set half holds, then a free core split). Past the free CPUs (a run from before #268), it takes those held by the fewest sets.
    Its set goes with it in state.json, so a restarted worker keeps a re-attached run's set.
    A run that ends or is cancelled gives its set back.
  - No run ever shares a CPU (#268). A set takes exactly its cap's CPUs: whole free cores first, then the free thread of a pair, so SMT siblings may be shared but never a CPU. The worker's beat says how many CPUs its sets come from (`setCpus`), and the plan counts each set's CPUs beside its cores: a run's cap is its reservation, the overbook takes only CPUs no set holds, and a hold shrunk by the 5-minute rule keeps its set's CPUs. A run that would share waits, and says `cpus`.
    Before #268 these three made sets overlap.
    A run that still shares one (placed before its machine said how its sets are cut, or a re-attached run from before) says `shares CPUs <cpus> with #<id>` on its row, with that reason, and the machine's tile says `CPU sets overlap`.
  - An exclusive run has every CPU.
    CI holds hold cores for a CI job that runs outside jobq's processes, and have none.
  - Why a set as well as the quota: with a time quota alone, a job's threads ran on every CPU (a browser's software renderer starts one per CPU), used up the quota early in each 100 ms period, then all waited for the next, so a page drew in bursts.
    The set keeps them on their own cores; the quota stays as the run's time limit.
  - Linux (`plain` and `systemd`): `taskset -c <set>` before the run's bash, which needs no root.
    The worker checks taskset at start, and says so when there is none.
  - `docker`: `--cpuset-cpus` over the daemon's CPUs (from `docker info`), on the PC too.
  - The Mac has no hard CPU affinity, so its runs have no set, as before.
    Windows' plain runner (the tests only) has none either.
  - `nproc` and node's `os.availableParallelism()` count the set, so tools that size their pools from them follow it.
- **A run's CPU time:** each history row keeps `cpu_s`, the CPU seconds the whole run used, on every machine; over `ms` it is the cores it used on average, where `peak` is the most it used at once.
  It is the larger of what the beats added up (the scope's `cpu.stat`, else its processes') and what bash's `times` says at its end. It is a record only: no placement and no estimate reads it.
- **What else a run waited for (#401):** each history row keeps `waits`, also a record only.
  `io` and `memory` are the shares of its time a task of it waited for its disk or for memory (`_full`: all of them at once), from its scope's PSI, so the systemd runner only.
  `gpu` is the machine's GPU load and `gpu_mem` the GPU's own memory in use, both in percent (nvidia-smi's), and `loop` a round trip over 127.0.0.1 in ms, each its average over the run's beats and its most (`_max`). They are the machine's, not the run's own.
  `gpu_clock` is the GPU's clock in percent of its highest, average and lowest (`_min`): a load of 14 % at a tenth of the clock is not the same as at full clock.
- **How long a run waited for a CPU (#260):** the systemd runner measures it from the run's scope: `stall`, the share of its time a task of it waited for a CPU (PSI's `cpu.pressure` "some"), `stall_full`, the share in which every task of it waited at once ("full"), and `throttled`, the share of its quota periods it was throttled in. All three are kept on the job and in its history row, a record only: no placement and no estimate reads them.
  The page and `jobq status` say "some" plainly, `waited 56 %`, never as a warning. A wait beside an overlapping set is `waited 31 % (shared cores)`; one beside runs with no CPU set (a CI hold, whose CPUs are anyone's) names them and for how long, the longest first: `waited 54 % (beside a run with no CPU set: CI hold #2299, 2 min)`. With neither, the wait is the run's own threads queueing on its own CPUs.
  Once a run past a bar was called starved, and its next claim grew. That is gone (#299): over 173 landings on one laptop neither "full" nor the throttled share told a slow run from a healthy one, and under WSL2 "some" counts the host's waits too. Do not build it again from these measures.
  Where there is no per-run PSI (the plain runner, docker, the Mac, Windows) nothing is measured.
- **Runners:**
  - `plain`: its own process group. On Windows it uses `taskkill /T` (the tests only).
  - `systemd` (Linux): `systemd-run --user --scope --slice=jobq.slice -p CPUQuota=<cap×125>% taskset -c <set>` with no session bus, and CPU from the scope's cpu.stat. If `systemd-run --user` does not work, it falls back to plain and the vitals say `uncapped`.
  - `docker`: an image the job's own tree builds. The config's `docker`:
    - required: `image` (its name) and `imageFiles` (the tree's files it is built from, one of them a `Dockerfile`). The tag is `<image>:<hash of them>`, built once with `DOCKER_BUILDKIT=0` when missing;
    - optional:
      - `imageLabel`: its layers' label, for the prune;
      - `hostname`;
      - `volumes` (`"name:/path"`);
      - `entry`: the image's command before `bash /jobq/lead.sh`, per kind (`{ "spec": [...], "other": [...] }`; `other` covers every kind not named). It must not read stdin;
      - `env`: set inside the container, never one of the names jobq gives a run. A value may name the run's `$JOBQ_*`; `JOBQ_TIMEOUT` is its time limit in minutes;
      - `memory` (8g), `pids` (4096), `shares` (256);
      - `user` (#102): whom the job runs as. On a Linux host only `"worker"` (the worker's own uid:gid, also written as that `"uid:gid"`): the run's host folders (`/out`, `/jobq-io`, `/pair`) and its gh login are the worker's, and a job as another uid could leave files the worker cannot remove. Elsewhere (Docker Desktop, whose mounts any user may write) any `"uid:gid"`. Unset: the image's `USER` off a Linux host; on one, an image whose `USER` is not root is refused before its container starts (`[jobq] the image runs as <user>: set docker.user "worker" on a Linux host`). None or root runs as root, as before.
    - A job as a user (#102): the container starts as root (`--user 0:0`), and its lead, as root, makes its node_modules volume the user's, and `/jobq-work` (lasting, #48) and the config's writable named volumes whole (only what is not yet). The folders Docker made for a mount under `HOME` are the user's too (#288): each from the mount's parent up to `HOME`, one by one, on the container's own root filesystem only. It never touches a host folder. It sets `HOME` (the user's in the image, else `/tmp/jobq-home`) and runs the job through `setpriv --reuid --regid --clear-groups --inh-caps=-all`. The lead and its watchdog stay root. An image without `setpriv` (util-linux) fails at once: `[jobq] docker.user needs setpriv in the image (util-linux)`.
      - Caches: a volume mounted under a folder the user cannot enter (`/root/...`) is out of its reach: mount it under its `HOME` or set the tool's cache path. `JOBQ_CACHE` (a host folder) needs to be writable by the user, as Docker Desktop's are. Not done: userns-remap and rootless Docker.
    - Limits: `--cpus`, `--cpuset-cpus` (its set), `--cpu-shares`, `--memory` = `--memory-swap`, `--pids-limit`, `--shm-size=1g`. Detached (`-d`) with no stdin, so it needs no worker attached (#91); the worker removes it once it has its exit. Its id is the 64-hex line `docker run` prints, whatever else it prints (#121 N3). A start that fails, or prints no id, removes the container by its name: with no `--rm`, the daemon may have made it (#121 N2).
    - The image build is capped too (4 CPUs, 8 GB). After a build, only the 2 newest images of that name stay, and dangling layers and build cache older than a week are pruned.
    - Its writable work copy, `/jobq-work`, is a volume of its slot's own (`jobq-work-<slot>-<hash of its path>`, one per slot, as long-lived as the slots), so it lasts as a host slot does (#48 fix 3). It is labelled `jobq.machine=<machine>`. At its start the worker removes each `jobq-work-*` volume of its machine (or with no such label, from before #296) that is none of its slots', so a slot folder removed by hand, or a moved home, leaves no volume behind (`work volumes: removed <n> whose slot is gone`). Another machine's volumes on the same daemon are never touched; one still in use is said and kept (#296). Each run brings it to the job's commit with `git checkout -f --detach <sha>` and `git clean -fd` (its node_modules left alone): ignored outputs (bin, obj, dist) stay for that slot's next run, every tracked file is the commit's, and no stray file stays. As in every slot, its refs are the job's commit only (#286): no remote ref, branch or tag of a run before. A first run, or a copy git cannot bring, is made fresh from the slot. The log says which: `[jobq] work copy: kept from its slot's last run, brought to <sha>` or `[jobq] work copy: fresh from its slot`. Its mirror objects are mounted read-only at `/jobq-objects`. A separate node_modules volume takes the image's packages when the lockfiles match. The image must supply tools without creating its own Git checkout.
    - Each container carries a `jobq.machine` label, and a restarted worker removes its machine's containers, except those of the runs it picks up (#91).
- **Ending:** on every end, success too, the job's whole process tree gets TERM, then KILL after 10 s. That covers:
  - its group;
  - everything they started (by parent pid, also in groups of their own);
  - every process seen in it at a beat (pid and start time);
  - whatever carries its `JOBQ_RUN` marker, which survives `setsid`, `nohup` and daemons that detach (Gradle's, Kotlin's): on Linux from `/proc/*/environ`, on the Mac from `ps -E` (#87; the Mac shows no environment for a platform binary such as `/bin/sleep`, so a detached one there is found only by its group or a beat, while Java's and Node's daemons are found).

  What the job left running when its leader ended is named in its log, after its own output: `[jobq] left running: java 45586, sleep 45601; stopped` (or `not all of it would stop`), by each process's command and pid (#87). The lead's own processes are never named. A Docker run's container goes whole, and a Windows run's Job Object, so neither says it.

  The worker reports only once none of it is left. Then:
  - The kept files go up as one .tar.gz. The globs are expanded by bash (`**` and spaces work), and only files the run wrote count, not older ones the globs also match. They go in pieces of 4 MB; one that fails is sent again, up to 5 times, and the ones before it are not. A try with no answer counts only when a beat had its answer since: while the server is out of reach the files wait, as long as that lasts, and the result with them. After the 5 tries the job reports without its files, with a note in its log. Each run finishes on its own, so a slow upload holds up no other.
  - Its cores, its CPUs, its browser place and its GPU pages are free from here on, not only once the files are up: its beats say `over`, the row says `ran 8 min, sending its files`, and its time in the history ends there too.
  - The counts are read from the log's end (Playwright, vitest, dotnet).
  - The log is finished: up to 40 MB is streamed; past that, only the last 10 MB are kept, after a note. `done` is sent once the server has the whole log. Both are retried until the server answers 2xx or 4xx.
  - The ref and the run folder are deleted, and the slot is freed (only by the run that holds it). Once no job runs, the fixed TMPDIR is emptied.
- **Secrets** (`secrets: { "deploy": "~/.deploy-secrets" }`): a folder of files, one secret each, which a job reads itself by its path.
  - The worker never hands them to a job. It only reads them, at each run's start, to keep them out of its log: every file's whole text and each of its lines of 8 characters or more (a key file line by line), never a `README*`. A text file over 4 KB (a long cert chain) is hidden by its lines only.
  - Not read, and so not hidden (said once in the worker's output at its start):
    - a file under 8 characters (a PIN or a short password: it cannot be told from ordinary text);
    - a file over 64 KB (a stray log would be thousands of secrets in the pattern every write runs);
    - a binary file;
    - anything that is not a plain file (a folder, or a pipe, whose read would block the run's start).
  - A job that needs `secrets:<name>` goes only to a machine whose worker has that folder with a secret in it (#114), and fails at once, saying `this machine has no secrets:<name>`, if the folder went meanwhile.
- **Logs:** the worker's token and the machine's secrets are replaced with `[secret]`, longest first.
  - One finder (`mask.mjs`) hides them in a run's log and in its steps' keys alike: an Aho–Corasick automaton over the secrets, with no regular expression. So no secret is too large for it (a base64 line of zero bytes, 40 000 `A`s, made one V8 refuses), two-byte text (a `✓` in a trace) is read like one-byte text, and a write costs time in proportion to its length (#196, #201).
  - What it hides is leftmost-longest, in one pass: at each place the longest secret that starts there, then on after it. A secret inside another, or at its start, goes with the outer one. Of two that partly overlap, the first to start goes whole and the rest of the other shows (`zzzzMIDDLE12` and `MIDDLE12345678` in `zzzzMIDDLE12345678` leave `[secret]345678`).
  - The log holds back only the end of a write that may still grow into a secret, and a secret found across that place. So a log cut into any writes is the same as the log of one write.
  - This works also when a secret arrives in pieces across writes: the log holds back any end that could still grow into a secret, so a secret around a shorter one (the token in a key file) is hidden whole once the rest arrives. When the log ends on a secret's start, 8 or more characters of it become `[secret]`; fewer are written as they are.
  - Limits:
    - two secrets that overlap only in part can leave a leftover piece showing;
    - only the exact text is hidden: base64, JSON-escaped forms (`\n` for a line break) and a colour code inside a secret are not caught;
    - kept files (`--keep`) are uploaded as the job wrote them, so a job must not keep a file it wrote a secret into.
    - the run's `io/out` (#91) is the job's output as it wrote it, secrets and a push job's token included, until the run reports and its folder goes.
      Its `io` folder is the worker user's alone: 0700 on Linux and macOS; on Windows, where modes mean nothing, the worker makes its home (its runs, and `state.json` with each run's secrets' fingerprint) and its token file its user's and SYSTEM's alone at start: exactly those two, nothing inherited, nobody else (#130).
      If it cannot, it claims nothing, says why and exits.
      A home that is so already is left as it is; the first start after an upgrade walks the whole home once.
      As for the server's data, a home counts as so only once its walk has finished (`.jobq-own-only`, #153).
      The walk goes on beside the worker's beats and the reports of the runs it picks up, and the worker claims nothing until it is done; it says `own-only: home kept, runs set, token kept` (each kept, or set) (review of #230).
      The start's cleanup of run folders nobody lists removes only `<id>-<attempt>` folders, so the mark in `runs` stays.
      What is under the home takes its ACL, except what has its own protected one, and a walk cut short (the 5-minute limit) leaves some as it was; later starts check only what the worker names.
      So the worker names `runs` (every run's output) as well as the home (#140).
      A worker run as SYSTEM gets one rule, not two.
      A Linux Docker runner's container writes to that folder (`/jobq-io`) as its image's user: root, or the worker's own uid, can.
      An image whose `USER` is another uid cannot, and its runs fail at their first line with no output (#119 N3).
      Every Docker runner today is on Windows (Docker Desktop passes the folder through as the worker's user).
      A push job's own gh config stays until then too, so a worker restarted before the report hides that token again; one that finds it gone does not read the output again, and reports the run lost.
  - Logs are spooled to `<home>/runs/<id>-<attempt>/log` and sent from the offset the server acked, at most 256 KB per run per beat.
- **A run outlives its worker** (#91): its leader (`lead.sh`, in a session of its own, or the container) writes the job's output to `io/out` and, once the job ends, its exit to `io/exit` in the run folder. The worker reads the log from `io/out`; it holds no pipe to the job. An exit that is not digits (empty after a crash) is a failure, exit 1, never a success (#121 N4).
  - A stopped worker (TERM, INT, HUP) leaves its runs going. A stop while a new run's leader is being looked up (its pid and start time) waits for that look, so the run is saved as launched and picked up again (#121 N5). The systemd unit has `KillMode=process` and the launchd job `AbandonProcessGroup`, so a stop or a crash of the service does not take the jobs with it.
  - A run stops itself at its time limit, with or without a worker (#224): its max + 5 min (in a container `JOBQ_TIMEOUT` names it).
    A job with no `max` has 12 h: the server stops it then, as `past its max: 12 h default (no --max)`, and its run's own limit is 12 h + 5 min.
    A CI hold (`max` 0) falls under the 12 h too; that does no harm, since it ends itself at 6 h.
    A live worker's max stop comes first; the run's own limit is for a run whose worker is gone.
    A watchdog in `lead.sh`, in the lead's own group, writes exit 124 and a line in the log (`past its time limit (3900 s): stopped`), then stops the whole run as a cancel does: TERM to its group, KILL 10 s later (a Windows plain run: `winjob kill`, its job object).
    The exit is decided once: the job's own and the watchdog's 124 each take `io/exit.claim` first (mkdir, atomic), and the second writes nothing and stops nothing.
    A run that ends on its own ends its watchdog; the worker's cleanup of the run's processes takes anything left.
    The watchdog looks every 5 s (#239, #246): a lead gone with no exit (killed by pid, or its bash by the OOM killer) is a broken run, so it stops what is left within 5 s and says `its lead is gone with no exit: stopped`; with no exit the run is reported lost. A job that kills the watchdog's `sleep` only wakes it.
    Its limits: a job that kills its own group kills its watchdog too, and a process that leaves the group (its own session) is not stopped by it.
  - Windows' plain runner has no process groups: its runs are still killed when the worker stops, and reported lost.
- **What a machine offers (#114)** is what its worker finds, never a hand-written list. `caps.sh` checks, at the worker's start and every `capsEvery` ms (3 min) in the background, in a job's env (the config's env, then the prelude):
  - `android-sdk`: `ANDROID_HOME` (or `ANDROID_SDK_ROOT`, else the default path: `~/Library/Android/sdk` on a Mac, `~/Android/Sdk` on Linux) with `platform-tools/adb`, a platform and build-tools, and a JDK that answers (`JAVA_HOME`'s, the one on PATH, or on a Mac `java_home`'s). An SDK in another place is named in the worker config's `env` (`ANDROID_HOME`, `JAVA_HOME`).
  - `browser`: a Playwright chromium installed whole (`INSTALLATION_COMPLETE`) in `PLAYWRIGHT_BROWSERS_PATH` or the default cache. Which revision a repo wants is the job's: one missing its revision installs it itself.
    All projects share that folder. Playwright's own install deletes every browser no install it knows asks for, so every run gets `PLAYWRIGHT_SKIP_BROWSER_GC=1` (#444): an install adds a browser and never takes another project's away.
    So nothing clears it by itself: each Playwright version costs 0.35 to 0.7 GB on each machine. Over 6 GB the tile and `jobq status` say `browsers take 6.3 GB` (and `disk low` under 20 GB free): remove by hand the folders of versions no project uses.
    A job that needs a browser and ends red with Playwright's `Executable doesn't exist at <that folder>/…` tested nothing. It goes once to another machine that is on and can run it, and its row says `again: the pad had no browser for it`. A second machine without it, no other machine, a pair or a job that never runs twice: it ends red with that reason.
  - `webkit` (#412): Playwright's WebKit (Safari's engine) in the same folder, started headless on its pipe, asked for its own info and closed. On Linux it needs libraries chromium does not, so its files prove nothing: a test that skips without it looks green. A job that needs `webkit` needs `browser` too (the server adds it), so it takes a browser place.
  - `dotnet`: `dotnet --list-sdks` lists one. `xcode`: `xcode-select -p` and `xcodebuild -version`. `gpu`: a hardware GPU a browser can draw on (#326). That is an NVIDIA GPU `nvidia-smi -L` names (WSL's too); on WSL, `/dev/dxg` the worker can open with Mesa's d3d12 and WSL's `libd3d12.so`; on Linux, a render node (`/dev/dri/renderD*`) the worker can open whose kernel driver is a hardware one (i915, xe, amdgpu, radeon, nouveau, …) with its Mesa driver installed, never llvmpipe or another software one; on a Mac, a Metal GPU. Its reason names what is missing. A machine whose GPU a browser has not been seen to draw on keeps it off with `never: ["gpu"]` in its config.
- **Short of memory (#446):** a machine whose own system says its memory is short takes no new job, whoever filled it: macOS' memory pressure "critical", or on Linux a tenth of the last minute in which nothing could run for want of memory (`/proc/pressure/memory`, `full`). A system that says neither never closes.
  - It takes jobs again five minutes after it last said so: a full Mac's word jumps every few seconds. The two limits and the five minutes are in `vitals.mjs` (`MEMORY`), with their reasons.
  - No new job of any kind, a landing or a probe too. What runs there goes on, and CI holds do (their work is outside jobq). A waiting job is planned on another machine, or there from that time.
  - The tile and `jobq status` say `short of memory: takes no new job, until 20:19 at the earliest`, a waiting job's row says it too, and when it is so on every machine that fits the job. Each closing and opening is a dated line in the server's log (`grep 'memory' server.log`).
- **GPU pages (#339):** a machine's `gpuPages` in config is how many browser pages its GPU draws at once without falling behind, measured. Unset, it gives no job the GPU, and its tile says `GPU pages not set`.
  - A job that wants the GPU states its own pages: `--gpu-pages N`, required with `--needs gpu` or `--prefers gpu`. A run with the GPU holds its N pages until it ends. Pages are all or nothing: a job never gets part of a GPU. `browserMax` and the cores budget apply as before.
  - `--needs gpu` waits for its pages. A machine whose GPU has fewer pages than it needs, or none set, lacks it.
  - `--prefers gpu` never waits for one. Among the machines that can start it now, one with its pages free wins, even one that would end later, but only if its time from now is at most twice the best option's (#377: `GPU_SLACK`, 2). Past that the usual choice stands, and the row says so (`without the GPU: the pad's is free, but there it would take over 2× as long`); when the GPU wins over a sooner end, the row says that too. A `high` or `top` priority job never ends later for a GPU it only prefers: a free one wins only where the job ends no later than at the best option (`without the GPU: the pad's is free, but there it would end later, and a high priority job never does for one`). If none has them, it is placed as usual, without the GPU. A job that cannot start now anywhere is planned as usual, and gets the GPU at its start if its pages are free there then.
  - Every run gets `JOBQ_GPU=1` with the GPU, else `0`.
  - **`drawsOn` (#401), WSL on its host only (not a docker worker):** `{ "chip": "AMD", "why": "…" }` in a machine's config puts its browsers on another chip than its usual one. Every run there gets `MESA_D3D12_DEFAULT_ADAPTER_NAME=<chip>`; a job that prefers the GPU gets it as before. A job that needs the GPU (it measures) does not go there, and `jobq status` says why. The worker starts a browser and reads the renderer's name when the chip is named and at its own start: until one is seen to draw on that chip, the machine offers no browser, and says what it saw. Taking the line out (and a restart of the server) brings the usual chip back.
  - The tile says `GPU 4 of 8 pages`. A waiting row, and the submit's `expected:` line, say `with the GPU (4 pages)` or `without the GPU` and why: the machines with enough pages that could start it now have them taken, no machine that could start it now has one, or it needs more pages than any machine has. A running row says whether it has the GPU.
  - Each run records the pages it held (`gpu`). Its time estimate does not tell GPU runs from others yet.
  - `secrets:<name>`: the config's folder holds a secret file; a `README*` is not one, and a folder holding only READMEs says so (`no secret file (README.md skipped)`, #144). `gh-push`: its GitHub login (above).
  - A docker worker checks inside its image (the one it last ran, else its newest; "checking (no image yet)" until there is one): caps.sh in a throwaway container with no network, set up as a job of kind `other` runs: the image's own entrypoint, the config's `entry.other`, `hostname`, `volumes` and `env` (one helper builds both, #144).
    A kind with its own `entry` is checked as `other`.
    Caps are the machine's, from that one image: each why names it (`SDK 9 (in app-runner:3f2a…)`), since a job's lockfile, and so its image, is known only after its checkout.
    A container that ends before any check says so with its exit on every check (`the container exited 3 before any check (its entrypoint?)`), as an entrypoint that needs the network can.
    Exit 125 is docker's own failure, no container ran (its daemon down, a bad volume, no such image): it says `docker could not run it (exit 125): ` and docker's first line (#186).
    A long tag is cut from its start, as every place a why names is (below).
    Its `volumes` are mounted read-write, the same ones running jobs use: an entrypoint that chowns or cleans a volume does it every 3 min, beside any job running on it (#176).
  - A tool found on its default path is named in each job's env (`ANDROID_HOME`, `JAVA_HOME`), unless the env names it already.
  - A why (200 characters at most) names where it looked by one rule for every check: a folder, a file or an image tag past 60 characters is cut from its start (`…<its last 59>`), so what failed is always kept (#186, #203).
  - A check that does not finish (2 min) keeps the last state.
    The beat carries `caps: { name: { ok, why } }`; the server offers the `ok` ones less the config's `never`, and a job that cannot be placed says why per machine (`m1: has no android-sdk (no platform in …)`).
    A worker older than #114 offers none until it is updated (its config's list no longer counts), and a job waiting on it says `has no browser (its worker is older than #114)`.
    The server keeps each machine's last report (its checks, and gh-push's result: never a login's state or code) in its row.
    After a restart that report stands in until the machine's first beat, weighed as before, and its tile says `(last reported HH:MM)`, the time of its last beat (#155).
    A machine's online state is its own: a stored report never puts an offline machine in the plan.
- **A restarted worker** (`<home>/state.json`):
  - On the same boot (Linux boot_id, the Mac's kern.boottime), it picks up each run the last worker launched whose leader still runs, or whose exit is there (it ended meanwhile). It looks for the leader first and the exit second, since the leader writes its exit before it ends. It reads the log on from where it was, and reports the run's own exit: one attempt, the whole log once.
    - A cancel the last worker had begun is finished.
    - A run whose output was not read again at a restart (its secret files had changed) is saved so: no later restart reads it, even once they are back as they were (#130).
    - Windows plain runs: a `winjob cpu` query that fails or times out says nothing of the run. It counts as still running, and the next look asks again; only winjob finding no such job means it is gone (#212). 12 failed looks in a row at one run are said once in the worker's log, with winjob's last message, and said again only after a look answers and the failures start over (#217).
    - Its log is made again from `io/out`, hiding the values hidden at its claim. It is the same log only with the same values, so a run whose secret files changed since (their fingerprint in `state.json`, keyed by the worker's token) is not read again. Its log stays as it was, and it is reported lost (#119, #121 N7).
    - A push run's token stays hidden in its log (read from the run's own gh config).
    - Docker: the containers of runs it picks up stay; its machine's other containers are removed, those of the runs it reports lost too (#121 N1).
  - Otherwise (a leader gone with no exit, a run not yet launched, or any run after a reboot), it kills what is left of the run by its recorded processes and marker, never by a command line. Then it reports the run lost, so the job runs again.
  - A saved group id counts only while a process recorded in it (pid and start time) is still in that group.
  - A lost run keeps its slot until it is reported. A run whose processes would not die keeps its slot until the next restart, and the TMPDIR is not emptied.
  - A run folder `state.json` does not list is removed at start, secrets and all. A folder is told by where it is (its real path), so a home given through a link or in another case keeps its runs (#130).
  - A `state.json` that is there but cannot be read lists nothing to trust: it is kept as `state.json.unread` and said, nothing in it is picked up, and that start removes no run folder and no container (#130).
    That is for that one start (#237).
    Its runs were never picked up, so they never beat again: the server reports them lost after its 90 s, and their jobs go on as lost ones do.
    The start writes a `state.json` of its own, which lists none of them, so the next start removes their folders, secrets and all, as a lost run's leftovers.
    `state.json.unread` stays for whoever looks.
    Its limit: with nothing read there are no pids, so a leader still running from such a run is not stopped by the worker; stop it by hand (its run folder is in its command line).
  - A claim asked for just before the worker died is asked again with the same request id.
  - A save never stops the worker. On Windows a rename over `state.json` is refused while another process has it open (an AV scan, the indexer, a reader): the save tries again for 0.7 s, then says `state.json could not be replaced`, keeps the last one, and the next save (every beat) tries again. A `state.json.tmp` it cannot write is said the same way (#219).
  - One worker per home (`worker.pid`): a second start on a live worker's home exits at once (`a worker runs already`).
  - A restart loses nothing only within the server's 90 s: past it the machine's jobs are lost and run again (a gate, a CI hold or a pinned job waits as `lost`). Keep each worker's restart in a deploy under it: no drain, no install in between (#121 N10).
  - Each beat says the jobq commit the worker's process started with (`version.mjs`: a `git archive`'s `version.txt`, written by export-subst, else the checkout's HEAD, else `unknown`). A worker on another commit than the server's, or on `unknown`, is flagged in `jobq status` (`runs jobq <sha>, not the server's <sha>, for <time>`) and as a warning on its tile, from its first such beat (or from a server restart on a new commit) until a beat says the server's commit again (#297). A deploy is done when no machine is flagged: files swapped under a worker that was not restarted still show its old commit.
