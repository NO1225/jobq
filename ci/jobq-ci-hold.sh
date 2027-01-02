#!/usr/bin/env bash
# jobq-ci-hold.sh <repo> <job>: a CI hold's process (the server's ci.cmd), run by the machine's jobq
# worker. It holds the hold's cores while the CI job runs, and ends, so the worker ends the hold:
# - once its runner has no Runner.Worker (a cancelled CI job runs no done hook); checked at once,
#   then every JOBQ_CI_HOLD_EVERY s (15);
# - after 6 h at most (a job's own limit).
# Its runner: the folder in JOBQ_CI_RUNNER_DIR (/etc/jobq/env), so another runner on the machine
# never keeps this one's hold. A process named Runner.Worker counts when
# - it was started as <dir>/bin/Runner.Worker or <dir>/bin.<version>/Runner.Worker (a self-updated
#   runner's bin is a link to bin.<version>): by name, so it works when the worker's user cannot
#   read the runner's home or the process's /proc/<pid>/exe (another user's);
# - or its executable is the file <dir>/bin/Runner.Worker resolves to (links, a relative start),
#   when the worker's user can read both.
# JOBQ_PROC (default /proc) is for the tests only: a process table of their own. A table that is
# not there fails the hold loudly; it would otherwise end every hold at its first check.
envfile=${JOBQ_ENV:-/etc/jobq/env}
# shellcheck disable=SC1090
[ -r "$envfile" ] && . "$envfile"
runner_dir=${JOBQ_CI_RUNNER_DIR:-}
[ -n "$runner_dir" ] || { echo "jobq-ci-hold: no JOBQ_CI_RUNNER_DIR (set it in $envfile)" >&2; exit 1; }
dir=${runner_dir%/}
every=${JOBQ_CI_HOLD_EVERY:-15}
[[ "$every" =~ ^[1-9][0-9]{0,4}$ ]] || every=15
proc=${JOBQ_PROC:-/proc} # the process table
[ -d "$proc" ] || { echo "jobq-ci-hold: no process table at $proc" >&2; exit 1; }
# Some process is this runner's Runner.Worker (from /proc: argv[0] any user's, exe the worker's own).
working() {
  local f a real
  real=$(readlink -e "$dir/bin/Runner.Worker" 2>/dev/null) # each check: an update moves the link
  for f in "$proc"/[0-9]*/cmdline; do
    IFS= read -r -d '' a 2>/dev/null < "$f" || continue # gone since the listing: not an error (#94)
    [[ ${a##*/} == Runner.Worker ]] || continue
    [[ $a == "$dir"/* && ${a#"$dir"/} =~ ^bin(\.[^/]+)?/Runner\.Worker$ ]] && return 0
    [[ -n $real && $(readlink -e "${f%/cmdline}/exe" 2>/dev/null) == "$real" ]] && return 0
  done
  return 1
}
end=$((SECONDS + 21600))
while working; do
  (( SECONDS < end )) || { echo "jobq-ci-hold: 6 h: the hold ends"; exit 0; }
  sleep "$every"
done
echo "jobq-ci-hold: no Runner.Worker of $dir runs: the hold ends"
exit 0
