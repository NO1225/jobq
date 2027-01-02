# The command line

`jobq submit` and the other commands.

[README](../README.md) · [The planner](planner.md) · [The server](server.md) · [The API](api.md) · [The page](page.md) · **The command line** · [The worker](worker.md) · [Setting up machines](install.md) · [Working on jobq](development.md)

*These pages were one long page once: "below", "above" and "see …" may mean a part that now stands on another of them. Numbers like #123 come from the private repo where jobq was first written. They only mark why a rule is there.*

## The CLI
```
jobq submit --lane bugs --kind spec --needs browser --cores 3 --minutes 10 --key my-branch -- npx playwright test -c tests/e2e a.spec.ts
jobq status | log <id> [-f] | wait <id> [--out dir] | cancel <id> | machine on|off <name> [--now]
jobq machine probe <name> --lane ops --cores 1 --minutes 2 -- 'ffmpeg -version && ffprobe -version'
jobq install|uninstall <machine> [--cli] [--dry-run]
jobq init <machine> [--listen host:port] [--budget N] [--dry-run]
```
- **Server and token:** `JOBQ_URL` (default `http://127.0.0.1:8800`), and `JOBQ_TOKEN_FILE` (default `~/.jobq-token`, a `submit` token).
- **Its size:** `--cores` and `--minutes` are required, your own estimate of its peak cores and its minutes. Once the command's shape has some history, it replaces the minutes and may lower the cores, never raise them (#396).
- **What it runs:** the commit (default HEAD) of the folder's GitHub origin. It never runs the working tree, so push first.
- **`--wip` (#321):** runs the working tree as it is, with no commit or push of yours. Its tracked changes, staged or not, and new files git does not ignore become a throwaway commit on HEAD, made in an index of its own (your branch, index and files stay as they were); a clean tree is HEAD itself. It is pushed to its own ref on origin (`refs/jobq/wip/…`), which is deleted once the queue has the commit. Not with `--sha`. It names the new (untracked) files it sends to origin, and refuses, before pushing anything, those whose names look like secrets (`.env*`, `*.pem`, `*.key`, `id_*`, `credentials*`): add them to `.gitignore`, or send them with `--wip-all`.
- **The command:** one argument after `--` is taken as a shell command as it is; several are quoted and joined. A command over 8000 characters is refused: put a long script in a file in the commit and run it by path.
- **Exit codes:**
  - once the job is queued, `--wait` and `wait` exit only with the job's own code, or 143 when it was cancelled or superseded, or 75 when it ended `no-commit` (queued, but its commit never came, #240); a 2 then came from the job;
  - before that, jobq's own codes: 75 means not queued (the queue did not answer for 90 s: a submit tries again while a restart lasts, #362; or it refused the job), and 2 means a wrong command line (an unknown option too).
- **A pair (#47):** a build, then a test on its outputs on the same machine. `--id-file` gives the first job's id while `--wait` follows it:
  ```
  jobq submit --lane bugs --kind build --cores 8 --minutes 10 --id-file /tmp/b.id --wait -- 'tools/build.sh && cp -r dist "${JOBQ_PAIR:?}/"' &
  until [ -s /tmp/b.id ] || ! kill -0 $! 2>/dev/null; do sleep 1; done; b=$(cat /tmp/b.id)
  jobq submit --lane bugs --kind spec --needs browser --cores 3 --minutes 10 --after $b --same-machine $b --wait -- 'cp -r "${JOBQ_PAIR:?}/dist" . && npx playwright test'
  ```
  - Every job has a `$JOBQ_PAIR` folder (`/pair` inside a docker runner's container).
  - Use `${JOBQ_PAIR:?}`: on a worker too old to set it, it stops the job, where `$JOBQ_PAIR/` would be `/`.
  - The folder is kept while a job of its pair waits or runs. So submit the follower while the first still waits or runs: a first that ended before its follower was submitted took its folder with it.
- **A down server:** `--wait` retries every call (log, job, kept files) through a server restart, and says so once. `jobq log` pages to the end of a long log.
