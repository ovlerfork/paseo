#!/usr/bin/env bash
# Tests scripts/report-patch-failures.sh with a gh that records what it is asked to do.
set -euo pipefail

script="$(cd "$(dirname "$0")/.." && pwd)/scripts/report-patch-failures.sh"
ws="$(mktemp -d)"
trap 'rm -rf "${ws}"' EXIT

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

# One issue at most: its title, body and state are files in ${ws}/issue.
mkdir -p "${ws}/bin"
cat >"${ws}/bin/gh" <<'GH'
#!/usr/bin/env bash
issue="${FAKE_ISSUE}"
command="$2"
echo "${command}" >>"${issue}.calls"
body=""
while (($#)); do
  case "$1" in
    --body) body="$2" ;;
    --title) echo "$2" >"${issue}.title" ;;
  esac
  shift
done
case "${command}" in
  list) if [[ -e "${issue}.open" ]]; then echo 7; fi ;;
  view) cat "${issue}.body" ;;
  create) printf '%s\n' "${body}" >"${issue}.body"; : >"${issue}.open" ;;
  edit) printf '%s\n' "${body}" >"${issue}.body" ;;
  comment) printf '%s\n' "${body}" >>"${issue}.comments" ;;
  close) rm "${issue}.open" ;;
esac
GH
chmod +x "${ws}/bin/gh"

# report <apply result> [<tree|sha|patch> ...]: one artifact directory per line.
report() {
  local result="$1" line n=0
  shift
  rm -rf "${ws}/results" "${ws}/issue.calls"
  mkdir -p "${ws}/results"
  for line in "$@"; do
    n=$((n + 1))
    mkdir -p "${ws}/results/patch-conflict-${n}"
    echo "${line}" >"${ws}/results/patch-conflict-${n}/failure"
  done
  PATH="${ws}/bin:${PATH}" FAKE_ISSUE="${ws}/issue" MENTION=someone RUN_URL=https://example.invalid/run \
    bash "${script}" "${ws}/results" "${result}"
}

calls() { tr '\n' ' ' <"${ws}/issue.calls"; }

report success
[[ "$(calls)" == "list " ]] || fail "nothing failed and no issue: $(calls)"

report failure
[[ "$(calls)" == "list " ]] || fail "a failure that names no patch must not open an issue: $(calls)"

report failure 'main|aaaaaaaaaaaa|0032-a.patch'
[[ "$(calls)" == "list create " ]] || fail "first failure: $(calls)"
grep -q '^@someone ' "${ws}/issue.body" || fail "the new issue does not mention the owner"
grep -q '0032-a.patch' "${ws}/issue.body" || fail "the new issue does not name the patch"

report failure 'main|bbbbbbbbbbbb|0032-a.patch' 'nightly|cccccccccccc|0032-a.patch'
[[ "$(calls)" == "list view edit " ]] || fail "the same patch again must not notify: $(calls)"

report failure 'main|bbbbbbbbbbbb|0039-b.patch'
[[ "$(calls)" == "list view comment edit " ]] || fail "another patch must notify: $(calls)"
grep -q '^@someone .*0039-b.patch' "${ws}/issue.comments" || fail "the comment does not mention the owner and the patch"

report failure
[[ "$(calls)" == "list " ]] || fail "a failure that names no patch must not close the issue: $(calls)"

report success
[[ "$(calls)" == "list close " ]] || fail "everything applies again: $(calls)"

# download-artifact puts a single artifact's files straight into the results directory.
rm -rf "${ws}/results" "${ws}/issue.calls"
mkdir -p "${ws}/results"
echo 'main|aaaaaaaaaaaa|0032-a.patch' >"${ws}/results/failure"
PATH="${ws}/bin:${PATH}" FAKE_ISSUE="${ws}/issue" MENTION=someone RUN_URL=https://example.invalid/run \
  bash "${script}" "${ws}/results" failure
[[ "$(calls)" == "list create " ]] || fail "a single artifact: $(calls)"

printf 'report-patch-failures tests passed\n'
