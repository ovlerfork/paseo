#!/usr/bin/env bash
# Run the app's checks on the upstream tree in the current directory the way upstream CI runs
# them: install, Playwright Chromium and build:app-deps, then the packages/app typecheck, the
# server and desktop typechecks (after building the server, which the desktop typecheck reads the
# types of) and the app's unit and browser test projects.
#
# Usage: run-app-checks.sh <results-dir>
#
# Each check's failures go to <results-dir>/<check>.failures, one per line, sorted, with line
# numbers left out, so the same failure has the same text in a patched and an unpatched tree:
#   setup          the install or build step that failed ("npm ci failed")
#   typecheck, typecheck-server, typecheck-desktop
#                  "<file>: error TSnnnn: <message>"; typecheck-server is the root typecheck:server
#                  (relay, protocol, client, builtin-plugins, server, cli), typecheck-desktop the
#                  desktop package's typecheck
#   unit, browser  "<test file> > <full test name>", or "<test file>: did not run" for a test
#                  file that failed as a whole
# A browser test file that fails is run once more on its own; browser.failures then lists what
# still fails, and browser.rerun-passed (written only when there is something to list) lists the
# tests that failed first and passed on the rerun. An empty .failures file means the check passed. When setup fails, the checks after it get no file; when the
# server build fails, setup.failures says so and the two typechecks that need it get no file.
# Check failures do not make the script fail; they are compared afterwards.
set -uo pipefail

results="${1:?usage: run-app-checks.sh <results-dir>}"
mkdir -p "${results}"
results="$(cd "${results}" && pwd)"
reports="$(mktemp -d)"
app_dir="${PWD}/packages/app"
export ONNXRUNTIME_NODE_INSTALL=skip

setup_step() {
  local name="$1" status
  shift
  echo "::group::${name}"
  "$@"
  status=$?
  echo "::endgroup::"
  if ((status != 0)); then
    echo "::warning::${name} failed with exit code ${status}."
    echo "${name} failed" >"${results}/setup.failures"
  fi
  return "${status}"
}

# Prints one failure per failed test in the vitest JSON reports given.
vitest_failures() {
  jq -r --arg root "${app_dir}/" '
    .testResults[]
    | (.name | ltrimstr($root)) as $file
    | [.assertionResults[] | select(.status == "failed") | "\($file) > \(.fullName)"] as $failed
    | if ($failed | length) > 0 then $failed[]
      elif .status == "failed" then "\($file): did not run"
      else empty end
  ' "$@"
}

record_tests() {
  local check="$1" status="$2" report list
  shift 2
  list="$(
    for report in "$@"; do
      if [[ ! -s "${report}" ]]; then
        echo "${check} tests wrote no report"
      elif ! vitest_failures "${report}"; then
        echo "${check} test report could not be read"
      fi
    done
  )"
  if ((status != 0)) && [[ -z "${list}" ]]; then
    list="${check} tests failed outside any test"
  fi
  if [[ -n "${list}" ]]; then
    LC_ALL=C sort -u <<<"${list}" >"${results}/${check}.failures"
  else
    : >"${results}/${check}.failures"
  fi
}

: >"${results}/setup.failures"
setup_step 'npm ci' node scripts/npm-retry.mjs ci &&
  setup_step 'Playwright Chromium install' npx playwright install chromium &&
  setup_step 'build:app-deps' npm run build:app-deps ||
  exit 0

# Runs "npm run <script> [args]" and records its type errors as <check>.failures.
typecheck() {
  local check="$1" status
  shift
  echo "::group::${check}"
  npm run "$@" 2>&1 | tee "${reports}/${check}.log"
  status="${PIPESTATUS[0]}"
  echo "::endgroup::"
  sed -nE -e 's/^(.+)\([0-9]+,[0-9]+\): (error TS[0-9]+: .*)$/\1: \2/p' -e 's/^(error TS[0-9]+: .*)$/\1/p' \
    "${reports}/${check}.log" | LC_ALL=C sort -u >"${results}/${check}.failures"
  if ((status != 0)) && [[ ! -s "${results}/${check}.failures" ]]; then
    echo "${check} failed without a TypeScript error" >"${results}/${check}.failures"
  fi
}

typecheck typecheck typecheck --workspace=@getpaseo/app -- --pretty false

# The desktop typecheck reads the server's declaration output, so a missing build would show up as
# "Cannot find module" in every tree. Without the build neither of the two checks is meaningful.
if setup_step 'build the server' npm run build --workspace=@getpaseo/server; then
  typecheck typecheck-server typecheck:server
  typecheck typecheck-desktop typecheck --workspace=@getpaseo/desktop -- --pretty false
fi

# Started like upstream's test runner starts it, from packages/app.
vitest() {
  (cd "${app_dir}" && node "$(node -p 'require("path").join(require("path").dirname(require.resolve("vitest/package.json")), "vitest.mjs")')" run "$@")
}

echo "::group::unit tests"
vitest --project unit --reporter=default --reporter=json --outputFile.json="${reports}/unit.json"
status=$?
echo "::endgroup::"
record_tests unit "${status}" "${reports}/unit.json"

# Like upstream's runner on CI: two browser shards at once, each with its own Vite cache, and
# Chromium's page garbage collection forced between test files.
echo "::group::browser tests"
pids=()
for shard in 1 2; do
  (
    export VITEST_CHROMIUM_GC_DISK_THRESHOLD_GB=Infinity
    PASEO_VITEST_CACHE_DIR="$(mktemp -d)"
    export PASEO_VITEST_CACHE_DIR
    vitest --project browser "--shard=${shard}/2" \
      --reporter=default --reporter=json --outputFile.json="${reports}/browser-${shard}.json" 2>&1 |
      sed -u "s|^|[browser ${shard}/2] |"
    exit "${PIPESTATUS[0]}"
  ) &
  pids+=("$!")
done
status=0
for pid in "${pids[@]}"; do
  wait "${pid}" || status=$?
done
echo "::endgroup::"
record_tests browser "${status}" "${reports}/browser-1.json" "${reports}/browser-2.json"

# A browser test that fails at random often passes when its file runs again, alone and without the
# other shard's load. Run the files that failed once more; only what fails again stays a failure.
# Failures that name no file ("browser tests wrote no report") are kept as they are, and so are the
# failures of a file the rerun did not run or whose rerun wrote no report.
file_of() { sed -nE -e 's/^([^ ]+) > .*/\1/p' -e 's/^([^ ]+): did not run$/\1/p' <<<"$1"; }
rerun_browser_failures() {
  local failures="${results}/browser.failures" rerun="${reports}/browser-rerun.json" files line file status
  local -A ran=()
  mapfile -t files < <(while IFS= read -r line; do file_of "${line}"; done <"${failures}" | LC_ALL=C sort -u)
  ((${#files[@]} > 0)) || return 0
  echo "::group::browser tests rerun"
  (
    export VITEST_CHROMIUM_GC_DISK_THRESHOLD_GB=Infinity
    PASEO_VITEST_CACHE_DIR="$(mktemp -d)"
    export PASEO_VITEST_CACHE_DIR
    vitest --project browser --reporter=default --reporter=json --outputFile.json="${rerun}" "${files[@]}"
  )
  status=$?
  echo "::endgroup::"
  if [[ ! -s "${rerun}" ]] || ! file="$(jq -r --arg root "${app_dir}/" '.testResults[].name | ltrimstr($root)' "${rerun}")"; then
    echo "::warning::The browser test rerun wrote no readable report; the first failures stay."
    return 0
  fi
  while IFS= read -r line; do [[ -z "${line}" ]] || ran["${line}"]=1; done <<<"${file}"
  local kept="${reports}/browser-kept" passed="${reports}/browser-passed"
  : >"${kept}"
  : >"${passed}"
  while IFS= read -r line; do
    file="$(file_of "${line}")"
    if [[ -n "${file}" && -n "${ran[${file}]:-}" ]]; then
      echo "${line}" >>"${passed}"
    else
      echo "${line}" >>"${kept}"
    fi
  done <"${failures}"
  # What fails again is a failure; whatever else the first run recorded and did not fail again passed.
  record_tests browser-rerun "${status}" "${rerun}"
  LC_ALL=C sort -u "${kept}" "${results}/browser-rerun.failures" >"${failures}"
  LC_ALL=C comm -23 <(LC_ALL=C sort -u "${passed}") "${results}/browser-rerun.failures" >"${reports}/browser-recovered"
  rm "${results}/browser-rerun.failures"
  if [[ -s "${reports}/browser-recovered" ]]; then
    cp "${reports}/browser-recovered" "${results}/browser.rerun-passed"
    echo "::notice::Passed on rerun: $(grep -c . "${reports}/browser-recovered") browser tests."
  fi
}
rerun_browser_failures
