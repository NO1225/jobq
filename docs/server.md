# The server

Its settings, its data, its log, and waking somebody when it stands still.

[README](../README.md) · [The planner](planner.md) · **The server** · [The API](api.md) · [The page](page.md) · [The command line](cli.md) · [The worker](worker.md) · [Setting up machines](install.md) · [Working on jobq](development.md)

*These pages were one long page once: "below", "above" and "see …" may mean a part that now stands on another of them. Numbers like #123 come from the private repo where jobq was first written. They only mark why a rule is there.*

## Running the server
```
node --no-warnings=ExperimentalWarning server.mjs
```
- `JOBQ_DATA` (default `local/data` beside the server) holds:
  - `jobq.db`;
  - `logs/<id>-<attempt>.log`;
  - `files/<id>.tar.gz`: kept files. They stay for good, unless the config says how long: `"keptFiles": { "days": 14, "repos": ["owner/repo"] }` (`repos`: only theirs go; left out, every repo's).
    Then, once a day and after a start, the server takes away those of jobs that ended longer ago, with one line in its log. The job and its log stay.
    `jobq files keep <id>` marks a job whose files stay all the same; `jobq files let-go <id>` takes the mark off;
  - `mirrors/<owner>__<repo>.git`;
  - `tokens.json`.
- At start the server makes `JOBQ_DATA`, `tokens.json`, `jobq.db` and its WAL files (`jobq.db-wal`, `jobq.db-shm`) its user's alone (#141, #153): on Linux and macOS 0700 and 0600; on Windows exactly its user and SYSTEM, full control, nothing inherited, nobody else, by the same helper as the worker's (`ownonly.mjs`).
  What it writes there after takes the folder's.
  A folder that is so already is left as it is; the first start after an upgrade walks the whole folder once.
  A folder counts as so only once a walk of it has finished: the walk leaves `.jobq-own-only` in it, and one cut short (its 300 s, a crash) is done again at the next start (#153).
  On macOS its ACL entries (`chmod +a`) are taken off too, since the mode leaves them (#153).
  It logs one line, `data access: kept` or `data access: set (N)` (N paths changed).
  If it cannot, it does not start, and prints one line saying which paths and the tool's answer.
  The walk comes before the server listens: a first walk of a big folder keeps the workers' beats unanswered that long, and the grace from the server's start (a machine counts as silent only 90 s after it) covers them (review of #230).
- **What it logs (#231):** every line starts with its time (ISO, UTC).
  A request that took 5 s or more says so when it ends: `slow request: POST /api/jobs → 201 in 7.2 s`.
  So does a step of the code mirror: `mirror org/x: fetch of 1a2b3c4d5 took 40.0 s (timed out: …)`.
  Every trip to origin (a clone, a commit's fetch, the heads' fetch) is said however long it took, so its times can be read from the log (#257).
  A claim that took 5 s or more says how long its two parts took: `claim #812 on laptop: plan 0.3 s, push 11.2 s (exit 0)` (#265).
    The plan is the pick in one database transaction, its wait for the database included; the push sends the job's commit from the mirror to the machine (`none` where the worker reads the mirror itself).
  An event loop that could not run for over 2 s says so once it runs again, with the requests that were under way: `event loop stalled 3.1 s; in flight: GET /api/state (3.0 s)`.
- **One plan for all who ask:** the page, `jobq status` and every waiting `jobq` (each asks every 2 s for its job's place) read the same plan. It is made again when the queue changes, and at the latest 3 s after the last one.
  Before, each asker had the whole queue planned for itself: 47 waiting jobs filled the server's only thread, and the uploads of kept files ran out of time behind it.
  A claim still plans for itself, since it acts on the result.
- **The code mirror (#231, #240):** a submit is queued at once, whether the mirror has its commit or not.
  A commit it lacks is fetched after the answer, by itself from origin (any commit a ref there reaches, such as the throwaway refs of a script around `jobq submit`), once however many jobs wait for it.
  Its job waits unplaced meanwhile: `waits for its commit from GitHub (for N s)`, on the page, in `jobq submit` and in its place.
  A fetch has 120 s; one past it is tried again after 10 s, then 30 s (3 tries, about 6.5 min; `FETCH` in server.mjs).
  A commit that never comes ends its job `no-commit` ("its commit never came from GitHub"), exit 75, with why: `<sha> is not on origin: push first` when origin lacks it (git's `not our ref`), git's own last line for any other failure, or its 3 tries.
  A follower of such a job is cancelled, as after a failed one; a restart fetches again what was being fetched; a job its key cancelled while its commit was fetched still leaves the commit in the mirror.
  Then the mirror's heads are fetched in the background, one fetch at a time, so what it fetched stays reachable there and a gc keeps it.
  A fetch of one sha leaves its objects unreachable until a heads refresh reaches them, and one a branch never reaches (a throwaway ref, deleted after) stays so. A gc still keeps unreachable objects through its prune expiry (`gc.pruneExpire`, 2 weeks by default), so a queued job's commit cannot vanish while it waits; once claimed, the slot's ref in the mirror keeps it (#100).
  Its git never prompts: a login it would ask for fails at once and says so (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, no askpass), so a hidden prompt cannot hold a submit.
  **Its login is gh's (#257):** a trip to origin runs with `-c credential.helper= -c 'credential.helper=!gh auth git-credential'`, so the server's machine needs `gh auth login` as its user.
    The empty value clears every helper git found before it, for these calls only: the machine's own (Git Credential Manager took 6.8 s of a 14.2 s fetch) is not asked, and its git config is not changed.
    The server never reads, prints or stores a token: gh hands it to git.
    With no login (or no gh) git fails at once: a clone is refused (502) and a fetch ends its job `no-commit`, each saying `gh is not logged in on <host> (or is not installed): gh auth login`.
- `JOBQ_CONFIG` (default `local/config.json`; see `examples/config.json`).
- `JOBQ_LISTEN` (default `127.0.0.1:8800`): one or more `host:port`, comma-separated. For a private network address, add it here and allow only that network in the firewall.
  - An address that is not there yet (Tailscale's, minutes after a logon) is tried again every 5 s. The server serves on the others meanwhile, and no machine counts as silent until all are there; `jobq status` names the missing one. The same while an address it listens on goes away.
- **Waking somebody:** put a web address in `<JOBQ_DATA>/alert.txt` (one line; no restart needed). It gets one `POST` with `{ "text": "…" }` when jobq has stood still for 5 minutes: an address of the server's own is gone, or no machine that is on answers while a job waits or runs.
  - One event is one message. It is over after 5 good minutes without a break, so a connection that comes and goes stays one event. A message that is not taken goes again each minute.
  - The text says what stands still, since when, and how many jobs wait and ran: no address, no branch, nobody's name.
  - Whoever has the address can wake that somebody, so it is a secret: only in that file, which the server makes its user's alone at its start, never in the config, a log line or the page. Without the file the log says that nobody was told.
- `JOBQ_KEEPER=1` lets the server start workers over ssh: a machine that is on, has an `ssh` and a `start` command, and has been silent for 30 s. It is off by default.
- **On Windows, at logon, hidden, no admin:** in `jobq.local.json`, give the machine a `server` (`data`, `config`, `listen`), then run `jobq install <machine>`.
  - It writes `<dir>/jobq-server.cmd`, a loop that starts the server again 5 s after it ends, logging to `<data>/server.log`.
  - It adds a logon task that starts that loop hidden (`install/windows/jobq.vbs`).
  - Windows runs a task's programs below normal priority; the server puts itself (and so its git) at normal (#441).
  - To restart the server (after an update), stop its `node` by its exact pid; the loop starts it again.
  - `jobq uninstall <machine>` takes the task and the file away.
- **Going back to an older server:** one from before job pairs (#47) ignores `after` and `same` (one from before #393 takes `afterEnd` as `after`), and would start a waiting follower at once, wherever it fits. Before you start an older one, let the queued followers run or cancel them (`jobq status` marks them `after #n`, `with #n`). One from before 30 December 2026 takes each 4 MB piece of a newer worker's kept files for the whole file: kept files over 4 MB are cut short until that worker has gone back too.

**Tokens.** The config gives each token a role:
- `submit`: the agents;
- `worker`: one per machine, which may only claim, beat and report as that machine;
- `ci`: may only ask for and cancel its own runner's hold, whose command the server builds.

The `hold` role (the old `lane` command's) and the config's `kinds` rules are gone (#87): the server does not start with either, and says what to remove. A lane hold still waiting when the server starts is cancelled; the ones that ran stay in the history.
