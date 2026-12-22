#!/usr/bin/env bash

# Selects the Fork Release Build run to re-run because GitHub never gave its macOS disk image
# job a runner. Needs gh and jq. A failed API call returns 2.

# Attempts a run may reach, counting its first one and re-runs made by hand.
macos_dmg_rerun_max_attempts=10

# Succeeds when every job of the run's latest attempt that did not pass is build-macos-dmg,
# ran no step and was not acquired by a runner.
macos_dmg_rerun_dropped() {
  local repo="$1"
  local run_id="$2"
  local jobs job_ids job_id annotations

  jobs="$(gh api "repos/${repo}/actions/runs/${run_id}/jobs?filter=latest&per_page=100")" || return 2
  job_ids="$(jq -r '
    [.jobs[] | select(.conclusion != "success" and .conclusion != "skipped")]
    | select(all(.[]; .name == "build-macos-dmg" and (.steps | length) == 0))
    | .[].id
  ' <<<"${jobs}")" || return 2
  [[ -n "${job_ids}" ]] || return 1

  for job_id in ${job_ids}; do
    annotations="$(gh api "repos/${repo}/check-runs/${job_id}/annotations")" || return 2
    jq -e 'any(.[]; .message // "" | contains("was not acquired by Runner of type hosted"))' \
      <<<"${annotations}" >/dev/null || return 1
  done
}

# Prints the id of the one run to re-run now, or nothing. Only runs of the given commit qualify.
# While any Fork Release Build run is unfinished nothing is picked: another queued run of the same
# concurrency group would cancel the one already waiting.
macos_dmg_rerun_pick() {
  local repo="$1"
  local head_sha="$2"
  local runs run_ids run_id status

  runs="$(gh api "repos/${repo}/actions/workflows/auto-docker-publish.yml/runs?per_page=100")" || return 2
  # Fewest attempts first, so that several dropped runs take turns.
  run_ids="$(jq -r --arg head_sha "${head_sha}" --argjson max "${macos_dmg_rerun_max_attempts}" '
    .workflow_runs
    | select(all(.[]; .status == "completed"))
    | map(select(.head_sha == $head_sha and .conclusion == "failure" and .run_attempt < $max))
    | sort_by(.run_attempt, -.id)
    | .[].id
  ' <<<"${runs}")" || return 2

  for run_id in ${run_ids}; do
    status=0
    macos_dmg_rerun_dropped "${repo}" "${run_id}" || status=$?
    if [[ "${status}" == 0 ]]; then
      printf '%s\n' "${run_id}"
      return 0
    fi
    [[ "${status}" == 1 ]] || return "${status}"
  done
}
