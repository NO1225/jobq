#!/usr/bin/env bash
set +e +o pipefail # the runner starts its hooks with bash -e
# The Actions runner's job-completed hook (ACTIONS_RUNNER_HOOK_JOB_COMPLETED): gives the CI job's
# hold in jobq back. Always exits 0: the CI job's result is its own. jobq down changes nothing: the
# hold's process (jobq-ci-hold.sh) ends with the CI job's Runner.Worker, and the worker reports it.
dir="${JOBQ_CI_DIR:-$HOME/.jobq-ci}"
envfile=${JOBQ_ENV:-/etc/jobq/env} # JOBQ_URL, from the installer
# shellcheck disable=SC1090
[ -r "$envfile" ] && . "$envfile"
url="${JOBQ_URL:-}"
[ -n "$url" ] || { exit 0; }
tokfile="${JOBQ_CI_TOKEN_FILE:-$HOME/.jobq-ci-token}"
idfile="$dir/hold-${RUNNER_NAME:-runner}.id"
id=$(cat "$idfile" 2>/dev/null) || exit 0
rm -f "$idfile"
[[ "$id" =~ ^[0-9]+$ ]] || exit 0
# The token goes in a header read from stdin: never in a command line (ps shows those).
printf 'x-jobq-token: %s\n' "$(cat "$tokfile" 2>/dev/null)" |
  curl -s -o /dev/null --max-time 15 -X POST -H 'content-type: application/json' -H @- -d '{}' "$url/api/jobs/$id/cancel" || true
exit 0
