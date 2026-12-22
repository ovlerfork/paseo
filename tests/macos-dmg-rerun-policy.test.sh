#!/usr/bin/env bash
set -euo pipefail

policy_file="${POLICY_FILE:-$(dirname "$0")/../.github/workflows/macos-dmg-rerun-policy.sh}"
source "${policy_file}"

fixtures="$(mktemp -d)"
trap 'rm -rf "${fixtures}"' EXIT

# Stands in for `gh api <path>`; a path without a fixture is a failed request.
gh() {
  local path="${2%%\?*}"
  cat "${fixtures}/${path//\//_}"
}

runs() {
  local IFS=,
  printf '{"workflow_runs":[%s]}' "$*" >"${fixtures}/repos_o_r_actions_workflows_auto-docker-publish.yml_runs"
}

# args: id head conclusion attempt [status]
run() {
  printf '{"id":%s,"head_sha":"%s","conclusion":"%s","run_attempt":%s,"status":"%s"}' \
    "$1" "$2" "$3" "$4" "${5:-completed}"
}

jobs() {
  local id="$1"
  shift
  local IFS=,
  printf '{"jobs":[%s]}' "$*" >"${fixtures}/repos_o_r_actions_runs_${id}_jobs"
}

# args: id name conclusion step_count
job() {
  local steps='[]'
  if [[ "$4" != 0 ]]; then steps="[$4]"; fi
  printf '{"id":%s,"name":"%s","conclusion":"%s","steps":%s}' "$1" "$2" "$3" "${steps}"
}

annotation() {
  printf '[{"annotation_level":"failure","message":"%s"}]' "$2" >"${fixtures}/repos_o_r_check-runs_$1_annotations"
}

not_acquired="The job was not acquired by Runner of type hosted even after multiple attempts"

jobs 1 "$(job 10 prepare success 1)" "$(job 11 build-macos-dmg cancelled 0)" "$(job 12 report-docker-only skipped 0)"
annotation 11 "${not_acquired}"
jobs 2 "$(job 21 build-macos-dmg failure 1)"
annotation 21 "Process completed with exit code 1."
jobs 3 "$(job 31 build-macos-dmg cancelled 0)"
annotation 31 "The operation was canceled."
jobs 4 "$(job 41 build-macos-dmg cancelled 0)" "$(job 42 build-linux failure 1)"
annotation 41 "${not_acquired}"
jobs 5 "$(job 51 build-macos-dmg skipped 0)" "$(job 52 report-docker-only failure 1)"
jobs 6 "$(job 61 build-macos-dmg success 1)"
jobs 7 "$(job 71 build-macos-dmg cancelled 0)"
annotation 71 "${not_acquired}"

assert_dropped() {
  local expected="$1" name="$2" run_id="$3" status=0
  macos_dmg_rerun_dropped o/r "${run_id}" || status=$?
  if [[ "${status}" != "${expected}" ]]; then
    printf '%s failed: expected status %s, got %s\n' "${name}" "${expected}" "${status}" >&2
    exit 1
  fi
}

assert_dropped 0 "disk image job without a runner" 1
assert_dropped 1 "disk image job that ran and failed" 2
assert_dropped 1 "job without steps and without the runner annotation" 3
assert_dropped 1 "another job failed too" 4
assert_dropped 1 "Docker-only run" 5
assert_dropped 1 "green run" 6
assert_dropped 2 "failed job lookup" 99

assert_pick() {
  local expected="$1" name="$2" actual
  actual="$(macos_dmg_rerun_pick o/r head)"
  if [[ "${actual}" != "${expected}" ]]; then
    printf '%s failed: expected "%s", got "%s"\n' "${name}" "${expected}" "${actual}" >&2
    exit 1
  fi
}

runs "$(run 1 head failure 1)"
assert_pick 1 "dropped run of the head commit"
runs "$(run 1 older failure 1)"
assert_pick "" "dropped run of an older commit"
runs "$(run 1 head failure 9)"
assert_pick 1 "one attempt left"
runs "$(run 1 head failure 10)"
assert_pick "" "attempt cap reached"
runs "$(run 1 head cancelled 1)"
assert_pick "" "cancelled run"
runs "$(run 2 head failure 1)" "$(run 1 head failure 2)"
assert_pick 1 "real failure is passed over"
runs "$(run 7 head failure 3)" "$(run 1 head failure 2)"
assert_pick 1 "fewest attempts first"
runs "$(run 8 head "" 1 queued)" "$(run 1 head failure 1)"
assert_pick "" "another run is queued"
runs "$(run 8 older "" 2 in_progress)" "$(run 1 head failure 1)"
assert_pick "" "a run of an older commit is in progress"

runs "$(run 99 head failure 1)" "$(run 1 head failure 2)"
if macos_dmg_rerun_pick o/r head >/dev/null 2>&1; then
  echo "failed job lookup must fail the pick" >&2
  exit 1
fi

echo "macOS disk image rerun policy tests passed"
