#!/usr/bin/env bash
set -euo pipefail

policy_file="${POLICY_FILE:-$(dirname "$0")/../.github/workflows/mod-publish-policy.sh}"
source "${policy_file}"

assert_build() {
  local expected="$1" name="$2"
  shift 2
  local actual
  actual="$(mod_publish_should_build "$@")"
  if [[ "${actual}" != "${expected}" ]]; then
    printf '%s failed: expected %s, got %s\n' "${name}" "${expected}" "${actual}" >&2
    exit 1
  fi
}

# args: event agent mods skip_exists
assert_build false "schedule, tag exists" schedule codex "" true
assert_build true "schedule, tag missing" schedule codex "" false
assert_build false "dispatch empty, tag exists" workflow_dispatch codex "" true
assert_build true "dispatch empty, tag missing" workflow_dispatch codex "" false
assert_build true "dispatch named, tag exists" workflow_dispatch claude-code "claude-code" true
assert_build true "dispatch named, tag missing" workflow_dispatch claude-code "claude-code" false
assert_build false "dispatch other named, tag exists" workflow_dispatch codex "claude-code" true
assert_build false "dispatch other named, tag missing" workflow_dispatch codex "claude-code" false
assert_build true "comma separated" workflow_dispatch pi "claude-code,pi,codex" true
assert_build true "space separated" workflow_dispatch codex "claude-code pi codex" true
assert_build true "comma and space separated" workflow_dispatch pi "claude-code, pi" true
assert_build false "name is not a prefix match" workflow_dispatch amp "amp-acp" false
assert_build false "separators only counts as empty" workflow_dispatch codex " , " true
assert_build true "separators only counts as empty, tag missing" workflow_dispatch codex " , " false
assert_build false "schedule ignores mods" schedule codex "claude-code" true

echo "publish-mods policy tests passed"
