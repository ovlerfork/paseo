#!/usr/bin/env bash
# Checks that App Checks tells failures the patches cause from failures upstream has without them:
# runs scripts/run-app-checks.sh on stand-in trees whose node, npm and npx print typecheck errors
# and write vitest JSON reports, then scripts/summarize-app-checks.sh on the results.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

mkdir -p "${work}/bin"
cat >"${work}/bin/npm" <<'STUB'
#!/usr/bin/env bash
if [[ "$1 $2" == 'run build:app-deps' ]]; then exit "${STUB_BUILD_EXIT:-0}"; fi
if [[ "$1 $2 $3" == 'run build --workspace=@getpaseo/server' ]]; then exit "${STUB_SERVER_BUILD_EXIT:-0}"; fi
if [[ "$1" == run && "$2" == typecheck* ]]; then
  case "$2 $3" in
    'typecheck --workspace=@getpaseo/app') errors="${STUB_TSC:-}" ;;
    'typecheck --workspace=@getpaseo/desktop') errors="${STUB_TSC_DESKTOP:-}" ;;
    'typecheck:server '*) errors="${STUB_TSC_SERVER:-}" ;;
    *) echo "unexpected typecheck: $*" >&2; exit 2 ;;
  esac
  printf '> typecheck\n> tsgo --noEmit --pretty false\n\n'
  printf '%s\n' "${errors}" | sed 's/\\n/\n/g'
  [[ -z "${errors}" ]]
  exit
fi
exit 0
STUB
cat >"${work}/bin/npx" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
# `node -p` resolves vitest; `node <vitest> run ...` writes the report in STUB_<PROJECT><shard>. A
# browser run without a shard is the rerun of failed files, which reads STUB_BROWSER. Names listed
# in STUB_NO_REPORT (browser1, browser) write no report; STUB_LOG gets the file arguments of each run.
cat >"${work}/bin/node" <<'STUB'
#!/usr/bin/env bash
case "$1" in
  scripts/npm-retry.mjs) exit 0 ;;
  -p) echo /stub/vitest.mjs; exit 0 ;;
esac
shift 2
project='' shard='' out=''
for arg; do
  case "${arg}" in
    --shard=*) shard="${arg#--shard=}"; shard="${shard%/*}" ;;
    --outputFile.json=*) out="${arg#--outputFile.json=}" ;;
    unit|browser) project="${arg}" ;;
  esac
done
if [[ -n "${STUB_LOG:-}" ]]; then
  files=()
  for arg; do [[ "${arg}" == -* || "${arg}" == unit || "${arg}" == browser ]] || files+=("${arg}"); done
  echo "${project}${shard} ${files[*]}" >>"${STUB_LOG}"
fi
case " ${STUB_NO_REPORT:-} " in *" ${project}${shard} "*) exit 1 ;; esac
var="STUB_${project^^}${shard}"
empty='{"testResults":[]}'
sed "s|@APP@|${PWD}|g" <<<"${!var:-${empty}}" >"${out}"
grep -q '"failed"' "${out}" && exit 1
exit 0
STUB
chmod +x "${work}/bin/"*

report() { # status file:fullName:status ...
  local file name status results=''
  for entry; do
    IFS=: read -r file name status <<<"${entry}"
    results+="{\"name\":\"@APP@/${file}\",\"status\":\"${status}\",\"assertionResults\":"
    if [[ -n "${name}" ]]; then
      results+="[{\"fullName\":\"${name}\",\"status\":\"${status}\"}]},"
    else
      results+="[]},"
    fi
  done
  printf '{"testResults":[%s]}' "${results%,}"
}

results_root="${work}/results"
run_tree() { # variant, then VAR=value settings for the stubs
  local variant="$1"
  shift
  mkdir -p "${work}/${variant}/packages/app"
  (
    cd "${work}/${variant}"
    env PATH="${work}/bin:${PATH}" "$@" bash "${root}/scripts/run-app-checks.sh" "${results_root}/app-checks-stable-${variant}"
  ) >/dev/null
}

# Upstream has one type error in each typecheck and one failing unit test; the patches move each
# type error to another line and add a type error to each typecheck, a failing unit test and a
# browser test file that does not load.
run_tree unpatched \
  STUB_TSC='src/a.ts(10,5): error TS2322: Type string is not assignable to type number.' \
  STUB_TSC_SERVER='src/server/s.ts(7,1): error TS2345: Argument is not assignable.' \
  STUB_TSC_DESKTOP='src/main/d.ts(9,2): error TS2339: Property x does not exist.' \
  STUB_UNIT="$(report 'src/a.test.ts:a works:passed' 'src/b.test.ts:b keeps order:failed')" \
  STUB_BROWSER1="$(report 'src/c.browser.test.tsx:c renders:passed')"
run_tree patched \
  STUB_TSC='src/a.ts(14,5): error TS2322: Type string is not assignable to type number.\nsrc/new.ts(3,1): error TS2304: Cannot find name x.\n  continuation line(1,1): not an error' \
  STUB_TSC_SERVER='src/server/s.ts(8,1): error TS2345: Argument is not assignable.\nsrc/server/project-groups.ts(2,3): error TS2551: Property y does not exist.' \
  STUB_TSC_DESKTOP='src/main/d.ts(11,2): error TS2339: Property x does not exist.\nsrc/main/new.ts(1,1): error TS2307: Cannot find module z.' \
  STUB_UNIT="$(report 'src/a.test.ts:a works:failed' 'src/b.test.ts:b keeps order:failed')" \
  STUB_BROWSER2="$(report 'src/d.browser.test.tsx::failed')"

results="${work}/results/app-checks-stable-patched"
[[ "$(cat "${results}/typecheck.failures")" == $'src/a.ts: error TS2322: Type string is not assignable to type number.\nsrc/new.ts: error TS2304: Cannot find name x.' ]] ||
  fail "typecheck failures must leave out line numbers: $(cat "${results}/typecheck.failures")"
[[ "$(cat "${results}/typecheck-server.failures")" == $'src/server/project-groups.ts: error TS2551: Property y does not exist.\nsrc/server/s.ts: error TS2345: Argument is not assignable.' ]] ||
  fail "server typecheck failures must leave out line numbers: $(cat "${results}/typecheck-server.failures")"
[[ "$(cat "${results}/typecheck-desktop.failures")" == $'src/main/d.ts: error TS2339: Property x does not exist.\nsrc/main/new.ts: error TS2307: Cannot find module z.' ]] ||
  fail "desktop typecheck failures must leave out line numbers: $(cat "${results}/typecheck-desktop.failures")"
[[ "$(cat "${results}/browser.failures")" == 'src/d.browser.test.tsx: did not run' ]] ||
  fail "browser failures must name the file relative to packages/app: $(cat "${results}/browser.failures")"
[[ ! -s "${results}/setup.failures" ]] || fail 'setup must pass'

# A tree whose build fails records the step and runs no check.
run_tree build-failed STUB_BUILD_EXIT=1
[[ "$(cat "${work}/results/app-checks-stable-build-failed/setup.failures")" == 'build:app-deps failed' ]] ||
  fail 'a failed build must be recorded'
[[ ! -e "${work}/results/app-checks-stable-build-failed/typecheck.failures" ]] || fail 'checks must not run after a failed build'
rm -r "${work}/results/app-checks-stable-build-failed"

# A failed server build is recorded and leaves out the two typechecks that need it; the others run.
run_tree server-build-failed STUB_SERVER_BUILD_EXIT=1
failed_dir="${work}/results/app-checks-stable-server-build-failed"
[[ "$(cat "${failed_dir}/setup.failures")" == 'build the server failed' ]] || fail 'a failed server build must be recorded'
[[ -e "${failed_dir}/typecheck.failures" && -e "${failed_dir}/unit.failures" ]] || fail 'the other checks must still run'
[[ ! -e "${failed_dir}/typecheck-server.failures" && ! -e "${failed_dir}/typecheck-desktop.failures" ]] ||
  fail 'the server and desktop typechecks must not run after a failed server build'
rm -r "${failed_dir}"

mkdir -p "${work}/results/app-checks-main-patched" "${work}/results/app-checks-main-unpatched"
echo '0022-feat-message-link-open-location.patch does not apply, only the Docker patches do' >"${work}/results/app-checks-main-patched/skipped"
trees='{"include":[{"slot":"main","label":"main"},{"slot":"stable","label":"stable v0.22.1"}]}'

if output="$(GITHUB_STEP_SUMMARY="${work}/summary.md" bash "${root}/scripts/summarize-app-checks.sh" "${work}/results" "${trees}")"; then
  fail 'the run must fail when the patches cause a failure'
fi
summary="$(cat "${work}/summary.md")"
for part in \
  '| main | all | skipped: 0022-feat-message-link-open-location.patch does not apply, only the Docker patches do | | |' \
  '| stable v0.22.1 | app typecheck | 2 failed | 1 failed | 1 |' \
  '| stable v0.22.1 | server typecheck | 2 failed | 1 failed | 1 |' \
  '| stable v0.22.1 | desktop typecheck | 2 failed | 1 failed | 1 |' \
  '| stable v0.22.1 | unit tests | 2 failed | 1 failed | 1 |' \
  '| stable v0.22.1 | browser tests | 1 failed | 0 failed | 1 |' \
  '| stable v0.22.1 | install and build | 0 failed | 0 failed | 0 |'; do
  [[ "${summary}" == *"${part}"* ]] || fail "summary is missing: ${part}"
done
for part in \
  '::notice title=App checks on main::Skipped: 0022-feat-message-link-open-location.patch' \
  '::error title=App checks on stable v0.22.1::Caused by the patches, app typecheck: src/new.ts: error TS2304: Cannot find name x.' \
  '::error title=App checks on stable v0.22.1::Caused by the patches, server typecheck: src/server/project-groups.ts: error TS2551' \
  '::error title=App checks on stable v0.22.1::Caused by the patches, desktop typecheck: src/main/new.ts: error TS2307' \
  "::warning title=App checks on stable v0.22.1::Upstream's own, server typecheck: 1 failures" \
  "::warning title=App checks on stable v0.22.1::Upstream's own, desktop typecheck: 1 failures" \
  '::error title=App checks on stable v0.22.1::Caused by the patches, unit tests: src/a.test.ts > a works' \
  "::warning title=App checks on stable v0.22.1::Upstream's own, unit tests: 1 failures"; do
  [[ "${output}" == *"${part}"* ]] || fail "annotations are missing: ${part}"
done
for part in 'src/b.test.ts > b keeps order' 'TS2322' 'TS2345: Argument' 'TS2339'; do
  if grep -F '::error' <<<"${output}" | grep -Fq "${part}"; then
    fail "an upstream failure must not be an error: ${part}"
  fi
done

# Failures upstream has without the patches do not fail the run.
cp "${work}/results/app-checks-stable-unpatched/"*.failures "${work}/results/app-checks-stable-patched/"
GITHUB_STEP_SUMMARY=/dev/null bash "${root}/scripts/summarize-app-checks.sh" "${work}/results" "${trees}" >/dev/null ||
  fail 'upstream failures alone must not fail the run'

# A checked tree without results fails the run.
rm -r "${work}/results/app-checks-stable-patched"
if GITHUB_STEP_SUMMARY=/dev/null bash "${root}/scripts/summarize-app-checks.sh" "${work}/results" "${trees}" >/dev/null; then
  fail 'a tree without results must fail the run'
fi

# A browser test file that fails is run once more. The scenarios below give the patched tree one
# failing browser test (the unpatched tree passes unless the scenario says otherwise) and set what
# the rerun reports: STUB_BROWSER is the report of the unsharded rerun.
stable_tree='{"include":[{"slot":"stable","label":"stable v0.22.1"}]}'
held_fail="$(report 'src/h.browser.test.tsx:h holds a row:failed')"
held_pass="$(report 'src/h.browser.test.tsx:h holds a row:passed')"
scenario() { # name, patched settings...; leaves the summary in ${summary_out} and its status in ${summary_status}
  local name="$1"
  shift
  results_root="${work}/scenario-${name}"
  run_tree unpatched
  run_tree patched "$@"
  summary_status=0
  summary_out="$(GITHUB_STEP_SUMMARY="${work}/summary-${name}.md" bash "${root}/scripts/summarize-app-checks.sh" "${results_root}" "${stable_tree}")" || summary_status=$?
  summary_md="$(cat "${work}/summary-${name}.md")"
  patched_dir="${results_root}/app-checks-stable-patched"
}

# Fails once and passes on the rerun: the run stays green and says so.
scenario recovers STUB_LOG="${work}/recovers.log" STUB_BROWSER1="${held_fail}" STUB_BROWSER="${held_pass}"
((summary_status == 0)) || fail 'a test that passes on rerun must not fail the run'
[[ ! -s "${patched_dir}/browser.failures" ]] || fail 'a test that passes on rerun is no failure'
[[ "$(cat "${patched_dir}/browser.rerun-passed")" == 'src/h.browser.test.tsx > h holds a row' ]] || fail 'the recovered test must be recorded'
[[ "$(cat "${work}/recovers.log")" == *$'browser src/h.browser.test.tsx' ]] || fail "only the failed file is rerun: $(cat "${work}/recovers.log")"
[[ "${summary_md}" == *'| stable v0.22.1 | browser tests | 0 failed (1 passed on rerun) | 0 failed | 0 |'* ]] || fail "the table must say a test passed on rerun: ${summary_md}"
[[ "${summary_md}" == *$'Failed once and passed on rerun, patched tree (1):\n\n```\nsrc/h.browser.test.tsx > h holds a row\n'* ]] ||
  fail "the run summary must list the test that passed on rerun: ${summary_md}"
[[ "${summary_out}" == *'::notice title=App checks on stable v0.22.1::Passed on rerun, browser tests, patched tree: 1 failed once'* ]] ||
  fail "a passed-on-rerun notice is missing: ${summary_out}"
[[ "${summary_out}" != *'::error'* ]] || fail "no error expected: ${summary_out}"

# Fails again on the rerun: still caused by the patches.
scenario fails-twice STUB_BROWSER1="${held_fail}" STUB_BROWSER="${held_fail}"
((summary_status != 0)) || fail 'a test that fails on the rerun too must fail the run'
[[ "$(cat "${patched_dir}/browser.failures")" == 'src/h.browser.test.tsx > h holds a row' ]] || fail 'the failure must stay'
[[ ! -e "${patched_dir}/browser.rerun-passed" ]] || fail 'nothing passed on rerun'
[[ "${summary_out}" == *'::error title=App checks on stable v0.22.1::Caused by the patches, browser tests: src/h.browser.test.tsx > h holds a row'* ]] ||
  fail "the failure must be caused by the patches: ${summary_out}"

# A failure upstream has too is upstream's own, whether or not the rerun passes.
results_root="${work}/scenario-unpatched-only"
run_tree unpatched STUB_BROWSER1="${held_fail}" STUB_BROWSER="${held_fail}"
run_tree patched
summary_out="$(GITHUB_STEP_SUMMARY=/dev/null bash "${root}/scripts/summarize-app-checks.sh" "${results_root}" "${stable_tree}")" ||
  fail 'a failure only the unpatched tree has must not fail the run'
[[ "${summary_out}" == *"::warning title=App checks on stable v0.22.1::Upstream's own, browser tests: 1 failures"* ]] ||
  fail "the unpatched failure must be a warning: ${summary_out}"
results_root="${work}/scenario-unpatched-recovers"
run_tree unpatched STUB_BROWSER1="${held_fail}" STUB_BROWSER="${held_pass}"
run_tree patched
summary_out="$(GITHUB_STEP_SUMMARY="${work}/summary-unpatched-recovers.md" bash "${root}/scripts/summarize-app-checks.sh" "${results_root}" "${stable_tree}")" ||
  fail 'a test that passes on rerun in the unpatched tree must not fail the run'
[[ "${summary_out}" == *'Passed on rerun, browser tests, unpatched tree: 1 failed once'* ]] || fail "the unpatched notice is missing: ${summary_out}"
[[ "$(cat "${work}/summary-unpatched-recovers.md")" == *'| stable v0.22.1 | browser tests | 0 failed | 0 failed (1 passed on rerun) | 0 |'* ]] ||
  fail 'the unpatched column must say a test passed on rerun'

# A failure that names no file is not rerun and stays, next to a recovered test.
scenario no-file STUB_LOG="${work}/no-file.log" STUB_NO_REPORT=browser2 STUB_BROWSER1="${held_fail}" STUB_BROWSER="${held_pass}"
[[ "$(cat "${patched_dir}/browser.failures")" == 'browser tests wrote no report' ]] || fail "a failure without a file must stay: $(cat "${patched_dir}/browser.failures")"
[[ "$(cat "${work}/no-file.log")" == *$'browser src/h.browser.test.tsx' && "$(cat "${work}/no-file.log")" != *wrote* ]] ||
  fail "only files are rerun: $(cat "${work}/no-file.log")"
((summary_status != 0)) || fail 'a failure without a file must still fail the run'

# A rerun that writes no report keeps the first failure.
scenario rerun-no-report STUB_NO_REPORT=browser STUB_BROWSER1="${held_fail}"
[[ "$(cat "${patched_dir}/browser.failures")" == 'src/h.browser.test.tsx > h holds a row' ]] ||
  fail "a rerun without a report must keep the failure: $(cat "${patched_dir}/browser.failures")"
[[ ! -e "${patched_dir}/browser.rerun-passed" ]] || fail 'nothing passed on rerun'
((summary_status != 0)) || fail 'a rerun without a report must not turn a failure green'

printf 'app checks tests passed\n'
