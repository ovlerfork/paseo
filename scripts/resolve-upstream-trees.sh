#!/usr/bin/env bash
# Resolve the upstream trees that the patch series is checked against: the main slot (upstream
# main, or MAIN_REF), the newest stable release and the newest prerelease (GitHub's prerelease
# flag, not a draft). A tree whose commit an earlier slot already covers is left out.
#
# Usage: MAIN_REF=<ref> GH_TOKEN=<token> resolve-upstream-trees.sh
#
# Writes `trees`, a matrix include list with slot, label, ref and sha, to $GITHUB_OUTPUT, so a job
# can use it with fromJSON(needs.<job>.outputs.trees), and a table of the trees to
# $GITHUB_STEP_SUMMARY.
set -euo pipefail

MAIN_REF="${MAIN_REF:-main}"
releases="$(gh api --paginate 'repos/getpaseo/paseo/releases?per_page=100' | jq --slurp '[.[][] | select(.draft | not)]')"
stable="$(jq -r '[.[] | select(.prerelease | not)] | max_by(.published_at) | .tag_name // empty' <<<"${releases}")"
prerelease="$(jq -r '[.[] | select(.prerelease)] | max_by(.published_at) | .tag_name // empty' <<<"${releases}")"
if [[ -z "${stable}" ]]; then
  echo "::error::No published upstream stable release was found."
  exit 1
fi

trees='[]'
seen=' '
add_tree() {
  local slot="$1" label="$2" ref="$3" sha
  sha="$(gh api "repos/getpaseo/paseo/commits/${ref}" --jq .sha)"
  if [[ "${seen}" == *" ${sha} "* ]]; then
    echo "::notice::${label} (${ref}) is commit ${sha}, which is already covered; skipped."
    return 0
  fi
  seen+="${sha} "
  trees="$(jq -c --arg slot "${slot}" --arg label "${label}" --arg ref "${ref}" --arg sha "${sha}" \
    '. + [{slot: $slot, label: $label, ref: $ref, sha: $sha}]' <<<"${trees}")"
  printf '| %s | %s | %s | `%s` |\n' "${slot}" "${label}" "${ref}" "${sha}" >>"${GITHUB_STEP_SUMMARY}"
}

printf '### Upstream trees\n\n| slot | tree | ref | commit |\n|---|---|---|---|\n' >>"${GITHUB_STEP_SUMMARY}"
if [[ "${MAIN_REF}" == main ]]; then
  add_tree main main "${MAIN_REF}"
else
  add_tree main "ref ${MAIN_REF}" "${MAIN_REF}"
fi
add_tree stable "stable ${stable}" "${stable}"
if [[ -n "${prerelease}" ]]; then
  add_tree prerelease "prerelease ${prerelease}" "${prerelease}"
else
  echo "::notice::No published upstream prerelease was found."
fi
jq -r '.[] | "\(.slot): \(.label) -> \(.sha)"' <<<"${trees}"
echo "trees={\"include\":${trees}}" >>"${GITHUB_OUTPUT}"
