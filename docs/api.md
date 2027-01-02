# The API

Every route of the server.

[README](../README.md) · [The planner](planner.md) · [The server](server.md) · **The API** · [The page](page.md) · [The command line](cli.md) · [The worker](worker.md) · [Setting up machines](install.md) · [Working on jobq](development.md)

*These pages were one long page once: "below", "above" and "see …" may mean a part that now stands on another of them. Numbers like #123 come from the private repo where jobq was first written. They only mark why a rule is there.*

## API
| call | who | what |
|---|---|---|
| `POST /api/jobs` | submit | `{ lane, kind, repo, sha, cmd, cores, minutes, os?, needs?, priority?, key?, exclusive?, max?, keep?, after?, afterEnd?, same? }` → `{ id, ahead, superseded, place }`. `max` (minutes): the server stops the job past it; with none, at 12 h (#224). 400 without both `cores` and `minutes` (the submitter's estimate, #66). A SHA the mirror lacks is queued too, with `fetching: true`, and fetched after the answer (#240, the code mirror above). `cmd` is at most 8000 characters. `after`, `same` (#47): an earlier job's id. Never a hold's, nor one that failed, was cancelled or ended `no-commit`, nor one that waits or runs with this job's `key` (it would replace it). `same` is refused when that job's machine cannot run this one. A body with `machine` is refused (400, #68): a job names no machine. When the first fails, is cancelled or is superseded, what waits on it is cancelled too, down a chain; not a job that gave it as `afterEnd` (#393), which starts then (behind a replacement by `key`, once the replacement has ended), and may name one that already ended. `afterEnd` goes with neither `after` nor the same job as `same`. |
| `POST /api/ci/hold` | ci | `{ runner, repo, job }` → a top-priority, 6-core `ci` job pinned to the token's machine, keyed `ci-<runner>`. |
| `POST /api/machines/:name/probe` | submit | a setup proof (#68: ffmpeg there, a new SDK): the submit body, run only on that machine (a pinned job: never requeued). Not with `same` or `exclusive`; 404 for a machine not in the config. The one job that names its machine. |
| `POST /api/jobs/:id/cancel` | submit, ci (own hold); open (a JSON request) for the page. The CLI's body `{ from?, session?, lane? }` says who asks: another lane's job is refused without `lane`, a landing always (#431) | waiting → cancelled; on a machine → stopping. The page (no token) never cancels a CI hold, nor a gate on a machine (409). |
| `POST /api/jobs/:id/front` | open (a JSON request) | a waiting job goes before all others of its priority (the latest move first). 409 when it is not waiting. |
| `POST /api/lanes/:lane/pause`, `/resume` | open (a JSON request) | a paused lane's waiting jobs stay queued and none start; the planner skips them, and a submit there says "lane paused". Lane `ci` cannot be paused (409): every CI job waits on it. |
| `GET /api/jobs?since=<ms>&lane=&machine=&kind=` | open | every job sent since then that matches, whatever became of it, short: no command, no plan; `files` says whether it kept any. |
| `GET /api/jobs/:id`, `/log?from=&attempt=`, `/files` | open | the job (with its place when waiting); the log from a byte offset (`x-jobq-size`, `x-jobq-state`); the kept files. |
| `POST /api/claim` | worker | `{ machine, request, repos }` → the job, or 204. `repos` (#87): where the worker keeps its repos, `<home>/repos`, absolute, of letters, digits and `_ . / -` with no `..` (400 otherwise, on a machine with `push`): the server pushes the job's commit to `<push><repos>/<owner>/<name>.git`, making the bare there on first use. Carries `attempt`, `port`, `cost`, `cap` and `pair` (the first job of its `same` chain, or itself if none: its `JOBQ_PAIR` folder). |
| `POST /api/beat` | worker | `{ machine, busy, vitals, settings, jobs: [{ id, attempt, cpu, log: { offset, b64 } }] }`, listing every run it has alive → `{ stop: [{ id, attempt, why }], acked, pairs }`. `pairs`: the pair folders to keep there (a job of the pair still waits or runs; #47). Its vitals replace the machine's last ones. |
| `POST /api/jobs/:id/done` | worker | `{ machine, attempt, exit, peak, cpuS, counts, vitals }` or `{ machine, attempt, lost: true }`, once the run's whole process group is dead. Retried until acked. A retry for an already reported attempt returns `already: true` without changing the job or counting another loss. A first lost report after a silence timeout confirms the same loss. |
| `PUT /api/jobs/:id/files?machine=&attempt=&at=&of=` | worker | the kept files, one .tar.gz, in pieces: `at` is where this one starts, `of` the whole size → `{ have }`, the bytes the server holds, where the next one starts. With no `at` and `of` the body is the whole file. |
| `POST /api/machines/:name/on`, `/off`, `/off?now=1` | open (a JSON request) | the switches. An off machine still runs its runner's CI holds, nothing else. `--now` stops and requeues what runs there, never a gate, a CI hold, a mobile build or a pinned job. → `{ name, on, keeps }`: `keeps` names what an off `--now` keeps running. |
| `POST /api/machines/:name/github` | open (a JSON request) | starts that machine's GitHub login, as the tile's **Log in to GitHub** does: no token, like the other switches (#100). 409 unless the machine is online and its login can start (`login`, `repo`, `workflow`). The device code shows only while the login is pending, and only in the form `XXXX-XXXX`. → `{ requested: true }`. |
| `GET /api/state?lane=&machine=&kind=` | open | the machines (with their limits: `cores` held of `budget`, `browsers` of `browserMax`), the lanes (paused, running, waiting), what runs (with each log's last line), what waits (in planned order, with places; a paused lane's jobs last), the 50 newest ended jobs that match the filters, and every value each filter can take. Each running and waiting job says `canCancel` (and, when false, `cancelWhy`: the refusal's own words) and each lane `pausable`, so the page shows only the buttons that work, and says why where one does not; `offNowKeeps` is what an off `--now` keeps running. |
| `GET /api/view?lane=&machine=&kind=&since=` | open | Display values, server time and version. A matching version returns 304 without a body. |
| `GET /?lane=&machine=&kind=` | open | the page (`page.mjs`), see [The page](page.md) |

**Jobs and runs.** Every claim is a new attempt, and only the current attempt's beats and results count.
- A machine silent for 90 s loses its jobs. That clock starts again when the server starts, so a server restart loses nothing.
- A lost job is requeued; if it is lost a second time, it fails.
- A gate, a CI hold, a mobile build or a pinned job is never requeued: it waits as `lost` until its worker says whether it still runs.
- A requeued job whose old worker comes back before anyone else took it goes on as the original. If someone else took it, the old copy is told to stop.
- A port block stays taken until the worker says its run is dead.
