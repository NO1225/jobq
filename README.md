# jobq

**One job queue for the few machines you own.** You say what to run and what it needs. jobq picks the machine that will be done with it first, runs it there, and brings back the log, the exit code and the files.

It is for a person or a small team whose builds and tests are too heavy for the computer they type on, and who have a second one (a Linux box, a Windows PC, a Mac) that could help. Scripts and AI agents that share those machines send their jobs the same way, so they stop getting in each other's way.

![The page of jobq: four machines, four running jobs with their progress, and the waiting jobs with where and when each will likely run](docs/page.png)

*The page, with made-up jobs and machines.*

## What it does

- **A job is a pushed commit and one command.** Each run gets a clean checkout of exactly that commit, never your half-edited files.
- **You never name a machine.** A job says what it needs: cores, minutes, a browser, a GPU, an OS, a secret. Each machine finds out by itself what it can offer.
- **It plans ahead.** From what jobs like yours took before, it works out where and when every waiting job will run, and says why one is still waiting.
- **Your computer stays yours.** Each machine has a limit of cores that jobs may take together, and a machine can be switched off for a while with one click.
- **Projects take turns.** Jobs come in lanes, one for each person, project or agent. One busy lane cannot push the others out.
- **One page shows it all:** the machines, what runs, what waits, and how the last jobs ended.

jobq itself is plain Node 24 with nothing to install: no packages, no database server, no build step. The database is the SQLite that comes with Node.

## Try it on one machine

You need [Node 24](https://nodejs.org), git and bash (on Windows: Git Bash). Nothing here needs an administrator. Everything goes into the cloned folder, `~/.jobq` and `~/.jobq-token`.

**1. Get it, and write its two settings files and two keys.** Paste this whole block:

```bash
git clone https://github.com/NO1225/jobq.git && cd jobq
mkdir -p local/data ~/.jobq

cat > local/config.json <<'END'
{
  "tokens": [
    { "name": "me", "role": "submit" },
    { "name": "box", "role": "worker", "machine": "box" }
  ],
  "machines": [
    { "name": "box", "os": "linux", "budget": 2 }
  ]
}
END

cat > local/worker.json <<'END'
{
  "machine": "box",
  "url": "http://127.0.0.1:8800",
  "tokenFile": "~/.jobq/worker-token",
  "home": "~/.jobq/worker",
  "runner": "plain"
}
END

newkey() { node -p 'crypto.randomBytes(32).toString("hex")'; }
newkey > ~/.jobq-token
newkey > ~/.jobq/worker-token
echo "{ \"me\": \"$(cat ~/.jobq-token)\", \"box\": \"$(cat ~/.jobq/worker-token)\" }" > local/data/tokens.json
chmod 600 ~/.jobq-token ~/.jobq/worker-token local/data/tokens.json
```

`box` is this machine's name in jobq, and `budget` is how many cores jobs may use together. There are two keys (jobq calls them tokens): `me` may send jobs, and `box` may run them. `"runner": "plain"` runs a job as an ordinary program.

- **On a Mac,** change `"os": "linux"` to `"os": "mac"` in `local/config.json`.
- **On Windows,** change it to `"os": "windows"`, and add a line to `local/worker.json` after the first `{`:
  `"bash": "C:/Program Files/Git/usr/bin/bash.exe",`

**2. Start the server,** and leave it running:

```bash
node server.mjs
```

It is ready when it says `jobq listening on 127.0.0.1:8800`.

**3. Start the worker** in a second terminal, in the same folder:

```bash
node worker.mjs local/worker.json
```

It is ready when it says `worker for box (plain) on http://127.0.0.1:8800`. At its first start it may download GitHub's tool `gh` into `~/.jobq`.

**4. Send a job** from a third terminal, in the same folder. A new machine starts switched off, so that nothing runs there before you say so. Switch it on first:

```bash
node jobq.mjs machine on box
node jobq.mjs submit --lane me --kind unit --cores 1 --minutes 1 --wait -- 'node --version && ls'
```

It prints the job's number, waits, and shows the end of the log. Open <http://127.0.0.1:8800/> to see the page.

- **What ran there?** A job belongs to the project whose folder you stand in, here jobq itself. So `ls` lists jobq's own files, from a fresh copy of GitHub's.
- **npm installs some packages first.** They are only for jobq's own tests, and the warnings are harmless.
- **The first job of a project takes a few seconds longer,** because jobq copies the project from GitHub.
- **Where jobq prints a command** such as `jobq log 1 -f`, type `node jobq.mjs log 1 -f`.

**Your own project:** go to its folder, commit and push, and send a job from there, with the path to jobq's folder (here `~/jobq`):

```bash
node ~/jobq/jobq.mjs submit --lane me --kind unit --cores 2 --minutes 5 --wait -- 'npm test'
```

- **Packages:** where jobq finds a `package-lock.json` or `pnpm-lock.yaml`, it installs them first. Any other install step belongs in the command: `'npm install && npm test'`.
- **`--lane`** is whose turn it is: any short name. **`--kind`** is the sort of work: `check`, `unit`, `spec`, `build`, `measure`, `gate` or `mobile` (`unit` is fine for a start). Jobs of one kind are compared with each other.
- **`--cores` and `--minutes`** are your own guess, not a limit of time. After a few runs jobq goes by what it measured. `--max 30` stops a job after 30 minutes.

`node jobq.mjs help` has every option.

**To remove it,** stop both programs and delete the cloned folder, `~/.jobq` and `~/.jobq-token`. npm and `gh` keep small files of their own in your home folder, as they always do.

## More machines

[Setting up machines](docs/install.md) shows how to add a second machine and how to run the server and the workers as services that start by themselves. On a Mac alone, `jobq init` does all of it.

## What it cannot do

- **It does not protect you from the code it runs.** A job runs as the worker's user and can read what that user can read. Send only code you trust, and never let strangers send jobs.
- **Its page has no login.** Sending a job needs a key, but whoever can open the page can read the logs, cancel jobs and switch machines off. It listens on your own machine only, until you tell it otherwise. Then use a private network (a VPN or your home network), never the open internet.
- **Commits come from GitHub.** Work you have not pushed cannot run. For a private repo, log in on the server's machine with GitHub's own tool: `gh auth login`.
- **It is made for a few machines,** not for a data centre. There is one server, and while it is down nothing new starts. Running jobs go on and report when it is back.
- **It gives no help with one job on many machines.** A job runs on one machine. To split a test suite, send its parts as jobs of their own.

What is planned but not there yet stands at the end of [Working on jobq](docs/development.md#not-yet).

## Read more

| Page | What is in it |
|---|---|
| [The planner](docs/planner.md) | how it decides where and when a job runs, and learns what a job takes |
| [The server](docs/server.md) | its settings, its data, its log, and a message when it stands still |
| [The API](docs/api.md) | every route |
| [The page](docs/page.md) | what each part of the page shows |
| [The command line](docs/cli.md) | `jobq submit` and the other commands |
| [The worker](docs/worker.md) | a machine's settings, its limits, logs and kept files |
| [Setting up machines](docs/install.md) | services, GitHub logins, temperatures, GitHub Actions runners |
| [Working on jobq](docs/development.md) | how it fits together, what each file is, the tests |

These pages are exact and long: they were written for the people and agents who work on jobq every day.

## Licence

jobq is under the [MIT licence](LICENSE). The file `lit-html.js` is not ours: it has its own licence, BSD-3-Clause, in [lit-html.LICENSE](lit-html.LICENSE).
