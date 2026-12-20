#!/usr/bin/env bash
# Compare the app check results of each upstream tree with and without the patch series.
#
# Usage: summarize-app-checks.sh <results-dir> <trees-json>
#
# <results-dir> holds one directory per check job, app-checks-<slot>-patched and
# app-checks-<slot>-unpatched, each written by run-app-checks.sh, or holding a `skipped` file
# with the reason the tree was not checked. <trees-json> is the resolved tree list
# ({"include": [{slot, label, ...}]}).
#
# A failure in the patched tree that the unpatched tree does not have is caused by the patches;
# failures the unpatched tree has are upstream's own and are only reported. Tests that failed at
# first and passed when run-app-checks.sh ran their file again (<check>.rerun-passed) are not
# failures: they are not counted, and are reported with a notice and a listing. Writes a Markdown
# report to $GITHUB_STEP_SUMMARY (stdout when unset) and annotations to stdout. Exits non-zero
# when the patches cause a failure or a checked tree has no results.
set -euo pipefail

dir="${1:?usage: summarize-app-checks.sh <results-dir> <trees-json>}"
trees_json="${2:?usage: summarize-app-checks.sh <results-dir> <trees-json>}"
summary="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
checks=(setup typecheck typecheck-server typecheck-desktop unit browser)
declare -A check_label=(
  [setup]='install and build' [typecheck]='app typecheck' [typecheck-server]='server typecheck'
  [typecheck-desktop]='desktop typecheck' [unit]='unit tests' [browser]='browser tests'
)
max_listed=100
failed=0
details=''

count() { grep -c . "$1" || true; }
# Markdown table cells and annotation text stay on one line and keep their pipes and percent signs.
cell() { sed 's/|/\\|/g' <<<"$1"; }
annotation() { sed 's/%/%25/g' <<<"$1"; }
title() { sed -e 's/%/%25/g' -e 's/:/%3A/g' -e 's/,/%2C/g' <<<"App checks on $1"; }

listing() {
  local heading="$1" file="$2" total
  total="$(count "${file}")"
  ((total > 0)) || return 0
  printf '\n%s (%s):\n\n```\n' "${heading}" "${total}"
  head -n "${max_listed}" "${file}"
  ((total <= max_listed)) || printf '... %s more\n' "$((total - max_listed))"
  printf '```\n'
}

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

{
  printf '### App checks\n\n'
  printf 'Failures the unpatched tree also has are upstream'"'"'s own: they are reported here and do not fail the run.\n\n'
  printf '| tree | check | patched | unpatched | caused by the patches |\n|---|---|---|---|---|\n'
} >>"${summary}"

while IFS=$'\t' read -r slot label; do
  patched="${dir}/app-checks-${slot}-patched"
  unpatched="${dir}/app-checks-${slot}-unpatched"
  if [[ -f "${patched}/skipped" ]]; then
    reason="$(head -n 1 "${patched}/skipped")"
    printf '| %s | all | skipped: %s | | |\n' "$(cell "${label}")" "$(cell "${reason}")" >>"${summary}"
    echo "::notice title=$(title "${label}")::$(annotation "Skipped: ${reason}")"
    continue
  fi
  if [[ ! -f "${patched}/setup.failures" ]]; then
    printf '| %s | all | no results | | |\n' "$(cell "${label}")" >>"${summary}"
    echo "::error title=$(title "${label}")::The patched tree has no app check results."
    failed=1
    continue
  fi
  for check in "${checks[@]}"; do
    what="${check_label[${check}]}"
    patched_file="${patched}/${check}.failures"
    unpatched_file="${unpatched}/${check}.failures"
    if [[ ! -f "${patched_file}" ]]; then
      printf '| %s | %s | not run | | |\n' "$(cell "${label}")" "${what}" >>"${summary}"
      continue
    fi
    LC_ALL=C sort -u "${patched_file}" >"${tmp}/patched"
    if [[ -f "${unpatched_file}" ]]; then
      LC_ALL=C sort -u "${unpatched_file}" >"${tmp}/unpatched"
      unpatched_cell="$(count "${tmp}/unpatched") failed"
    else
      # Without a baseline nothing can be called upstream's own.
      : >"${tmp}/unpatched"
      unpatched_cell='not run'
    fi
    LC_ALL=C comm -23 "${tmp}/patched" "${tmp}/unpatched" >"${tmp}/caused"
    # Tests that passed on rerun in each tree, and the table text that says so.
    patched_cell="$(count "${tmp}/patched") failed"
    for variant in patched unpatched; do
      rerun_file="${dir}/app-checks-${slot}-${variant}/${check}.rerun-passed"
      : >"${tmp}/rerun-${variant}"
      [[ -f "${rerun_file}" ]] && LC_ALL=C sort -u "${rerun_file}" >"${tmp}/rerun-${variant}"
      rerun_count="$(count "${tmp}/rerun-${variant}")"
      ((rerun_count > 0)) || continue
      [[ "${variant}" == patched ]] && patched_cell+=" (${rerun_count} passed on rerun)"
      [[ "${variant}" == unpatched && "${unpatched_cell}" != 'not run' ]] && unpatched_cell+=" (${rerun_count} passed on rerun)"
      echo "::notice title=$(title "${label}")::Passed on rerun, ${what}, ${variant} tree: ${rerun_count} failed once and passed when run again; see the run summary."
    done
    caused="$(count "${tmp}/caused")"
    own="$(count "${tmp}/unpatched")"
    printf '| %s | %s | %s | %s | %s |\n' "$(cell "${label}")" "${what}" \
      "${patched_cell}" "${unpatched_cell}" "${caused}" >>"${summary}"
    if ((caused > 0)); then
      failed=1
      head -n 20 "${tmp}/caused" | while IFS= read -r failure; do
        echo "::error title=$(title "${label}")::$(annotation "Caused by the patches, ${what}: ${failure}")"
      done
    fi
    if ((own > 0)); then
      echo "::warning title=$(title "${label}")::Upstream's own, ${what}: ${own} failures without the patches too; see the run summary."
    fi
    if ((caused + own + $(count "${tmp}/rerun-patched") + $(count "${tmp}/rerun-unpatched") > 0)); then
      details+="$(
        printf '\n#### %s: %s\n' "${label}" "${what}"
        listing 'Caused by the patches' "${tmp}/caused"
        listing "Upstream's own, failing without the patches too" "${tmp}/unpatched"
        listing 'Failed once and passed on rerun, patched tree' "${tmp}/rerun-patched"
        listing 'Failed once and passed on rerun, unpatched tree' "${tmp}/rerun-unpatched"
      )"$'\n'
    fi
  done
done < <(jq -r '.include[] | [.slot, .label] | @tsv' <<<"${trees_json}")

printf '%s' "${details}" >>"${summary}"
exit "${failed}"
