#!/usr/bin/env bash
set +e +o pipefail # the runner starts its hooks with bash -e: a failed step here must not fail the CI job
# The Actions runner's job-started hook (ACTIONS_RUNNER_HOOK_JOB_STARTED): a CI job waits for its
# place in jobq like every other heavy job, then holds 6 cores (a "ci" hold the server builds,
# pinned to this runner's machine) until jobq-ci-done.sh gives it back. There is no fallback:
# - jobq does not answer (a PC restart): it asks again every JOBQ_CI_RETRY s, saying so each minute;
# - the machine's worker is silent for JOBQ_CI_SILENT s (5 min), or JOBQ_CI_MAX_WAIT s (3 h) pass:
#   it gives the hold back, and the CI job runs without one (never hung until its own timeout);
# - jobq refuses the hold, or the hold ends before it runs: the CI job runs.
# Off in jobq does not stop it: an off machine still runs its own runner's CI holds.
# A hold left by a CI job that ran no end hook is superseded by this one (same key: ci-<runner>).
dir="${JOBQ_CI_DIR:-$HOME/.jobq-ci}"
envfile=${JOBQ_ENV:-/etc/jobq/env} # JOBQ_URL, from the installer
# shellcheck disable=SC1090
[ -r "$envfile" ] && . "$envfile"
url="${JOBQ_URL:-}"
[ -n "$url" ] || { echo "no JOBQ_URL (set it in $envfile): the CI job runs without a hold"; exit 0; }
tokfile="${JOBQ_CI_TOKEN_FILE:-$HOME/.jobq-ci-token}"
poll="${JOBQ_CI_POLL:-5}"
retry="${JOBQ_CI_RETRY:-15}"
silent_max="${JOBQ_CI_SILENT:-300}"
maxwait="${JOBQ_CI_MAX_WAIT:-10800}"
# A bad value means the default: whole seconds, at least 1 for the waits (no tight loop), no
# leading 0 (octal to bash) and few digits (19 wrap below 0).
[[ "$poll" =~ ^[1-9][0-9]{0,4}$ ]] || poll=5
[[ "$retry" =~ ^[1-9][0-9]{0,4}$ ]] || retry=15
[[ "$silent_max" =~ ^[1-9][0-9]{0,5}$ ]] || silent_max=300
[[ "$maxwait" =~ ^(0|[1-9][0-9]{0,6})$ ]] || maxwait=10800
runner="${RUNNER_NAME:-runner}"
mkdir -p "$dir" 2>/dev/null || { echo "cannot use $dir: the CI job runs without a hold"; exit 0; }
answer="$dir/answer-$runner"
trap 'rm -f "$answer"' EXIT
# call <curl args>: prints the HTTP code (000: no answer); the answer's body is in $answer. The
# token goes in a header read from stdin: never in a command line (ps shows those).
call() { printf 'x-jobq-token: %s\n' "$(cat "$tokfile" 2>/dev/null)" | curl -s -o "$answer" -w '%{http_code}' --max-time 15 -H 'content-type: application/json' -H @- "$@"; }
# Extended regexes only: \? is GNU's, and a Mac's grep and sed read it as a plain ? (#329).
field() { grep -oE "\"$1\":\"?[a-z0-9]*" "$answer" 2>/dev/null | head -1 | sed -E 's/.*:"?//'; }
said=-60
down() { (( SECONDS - said >= 60 )) && { echo "jobq at $url does not answer ($1); asking again"; said=$SECONDS; }; }
end=$((SECONDS + maxwait))

repo="${GITHUB_REPOSITORY##*/}"
req=$(printf '{"runner":"%s","repo":"%s","job":"%s"}' "$runner" "${repo:-ci}" "${GITHUB_JOB:-job}")
# SECONDS can tick during setup. A positive wait buys one attempt even then.
first=1
id=""
while [ -z "$id" ]; do
  (( maxwait > 0 && (first || SECONDS < end) )) || { echo "no answer from jobq after $maxwait s: the CI job runs without a hold"; exit 0; }
  first=0
  code=$(call -X POST -d "$req" "$url/api/ci/hold")
  case "$code" in
    201)
      late=$((SECONDS >= end))
      id=$(field id); [ -n "$id" ] || { echo "jobq gave no hold id: the CI job runs without a hold"; exit 0; } ;;
    000 | 5??)
      down "$code"
      left=$((end - SECONDS))
      (( left > 0 )) && sleep "$((retry < left ? retry : left))" ;;
    *) echo "jobq refused the hold ($code $(grep -o '"error":"[^"]*"' "$answer" 2>/dev/null)): the CI job runs without one"; exit 0 ;;
  esac
done
give_back() { call -X POST -d '{}' "$url/api/jobs/$id/cancel" >/dev/null; }
if ! { echo "$id" > "$dir/hold-$runner.id"; } 2>/dev/null; then
  give_back
  echo "cannot keep the hold's id in $dir: hold #$id given back, the CI job runs without one"; exit 0
fi
if (( late )); then
  give_back
  echo "hold #$id came after the deadline: given back, the CI job runs without one"; exit 0
fi
echo "Waiting for a place in jobq (hold #$id)..."
said=-60
while (( SECONDS < end )); do
  code=$(call "$url/api/jobs/$id")
  case "$code" in
    200)
      state=$(field state)
      case "$state" in
        running | stopping) echo "hold #$id runs: the CI job goes on"; exit 0 ;;
        done | failed | cancelled | lost) echo "hold #$id was $state before it ran: the CI job goes on"; exit 0 ;;
      esac
      ms=$(field machineSilentMs)
      if [ -n "$ms" ] && (( ms >= silent_max * 1000 )); then
        give_back
        echo "the machine's jobq worker has been silent for $((ms / 60000)) min (is jobq-worker running?): hold #$id given back, the CI job runs without one"; exit 0
      fi ;;
    000 | 5??) down "$code" ;;
    *) echo "jobq answered $code for hold #$id: the CI job runs without it"; exit 0 ;;
  esac
  sleep "$poll"
done
give_back
echo "no place in jobq after $maxwait s: hold #$id given back, the CI job runs without one"
exit 0
