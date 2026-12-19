#!/usr/bin/env bash
set -euo pipefail

workflow_file="${WORKFLOW_FILE:-$(dirname "$0")/../.github/workflows/auto-docker-publish.yml}"
prepare_job="$(sed -n '/^  prepare:/,/^  publish-ready-draft:/p' "${workflow_file}")"
source_identity_step="$(sed -n '/^      - name: Record pre-sanitization source SHA/,/^      - name: Sanitize generated branch/p' <<<"${prepare_job}")"
source_job="$(sed -n '/^  publish-source-image:/,/^  build-linux:/p' "${workflow_file}")"

assert_prepare_contains() {
  local expected="$1"
  if ! grep -Fqx "${expected}" <<<"${prepare_job}"; then
    printf 'prepare workflow is missing: %s\n' "${expected}" >&2
    exit 1
  fi
}

assert_job_contains() {
  local expected="$1"
  if ! grep -Fqx "${expected}" <<<"${source_job}"; then
    printf 'workflow layout is missing: %s\n' "${expected}" >&2
    exit 1
  fi
}

assert_job_not_contains() {
  local unexpected="$1"
  if grep -Fqx "${unexpected}" <<<"${source_job}"; then
    printf 'workflow layout must not contain: %s\n' "${unexpected}" >&2
    exit 1
  fi
}

if ! grep -Fqx '      patchset_sha: ${{ steps.patchset.outputs.sha }}' <<<"${prepare_job}"; then
  printf 'prepare must expose the checked-out patchset SHA\n' >&2
  exit 1
fi

assert_prepare_contains "          ref: \${{ github.event_name == 'workflow_dispatch' && inputs.publish_mode == 'dev' && inputs.patchset_ref || 'patchset' }}"
assert_prepare_contains '        id: source_identity'
assert_prepare_contains '      - name: Sanitize generated branch'
assert_prepare_contains '      - name: Resolve upstream source ref'
assert_prepare_contains '        id: upstream_ref'
assert_prepare_contains "          ref: \${{ steps.upstream_ref.outputs.ref }}"
assert_prepare_contains '          EVENT_NAME: ${{ github.event_name }}'
assert_prepare_contains '            publish_mode=prerelease'
assert_prepare_contains '            publish_mode=dev'
assert_prepare_contains '          elif [[ "${publish_mode}" == "dev" ]]; then'
assert_prepare_contains '            upstream_ref=main'
assert_prepare_contains '          elif [[ "${publish_mode}" == "prerelease" ]]; then'
assert_prepare_contains '          PUBLISH_MODE: ${{ steps.upstream_ref.outputs.publish_mode }}'
assert_prepare_contains '          version="${source_version}"'

assert_equals() {
  local expected="$1"
  local actual="$2"
  local name="$3"
  if [[ "${actual}" != "${expected}" ]]; then
    printf '%s failed: expected %s, got %s\n' "${name}" "${expected}" "${actual}" >&2
    exit 1
  fi
}

metadata_script="$(sed -n '/^      - name: Resolve metadata$/,/^      - name: Create immutable release source tag$/p' "${workflow_file}" | sed -n '/^        run: |$/,/^$/ { /^          / { s/^          //; p; } }')"
metadata_source="$(mktemp -d)"
metadata_output="${metadata_source}/output"
trap 'rm -rf "${metadata_source}"' EXIT
printf '{"version":"1.2.3"}\n' >"${metadata_source}/package.json"
git -C "${metadata_source}" init --quiet
git -C "${metadata_source}" config user.name test
git -C "${metadata_source}" config user.email test@example.invalid
git -C "${metadata_source}" add package.json
git -C "${metadata_source}" commit --quiet -m source

run_metadata() {
  local input_version="$1"
  : >"${metadata_output}"
  (
    cd "${metadata_source}"
    GITHUB_OUTPUT="${metadata_output}" \
      INPUT_PASEO_VERSION="${input_version}" \
      PUBLISH_MODE="${2:-release}" \
      REPO_OWNER=Example \
      UPSTREAM_SHA=upstream-sha \
      SOURCE_SHA=51f02260a \
      bash -c "${metadata_script}"
  )
}

run_metadata ''
assert_equals 'version=1.2.3' "$(grep -Fx 'version=1.2.3' "${metadata_output}")" \
  'empty paseo_version uses source package version'
run_metadata 1.2.3
assert_equals 'version=1.2.3' "$(grep -Fx 'version=1.2.3' "${metadata_output}")" \
  'matching paseo_version is accepted'
if run_metadata 9.9.9 >/dev/null 2>&1; then
  printf 'mismatched paseo_version must fail metadata resolution\n' >&2
  exit 1
fi

run_metadata '' release
assert_equals 'release_channel=latest' "$(grep '^release_channel=' "${metadata_output}")" 'stable updater channel'
assert_equals 'release_tag=v1.2.3+source.51f02260a' "$(grep '^release_tag=' "${metadata_output}")" 'stable source tag uses build metadata'
printf '{"version":"1.2.4-beta.1"}\n' >"${metadata_source}/package.json"
run_metadata '' prerelease
assert_equals 'release_channel=beta' "$(grep '^release_channel=' "${metadata_output}")" 'upstream Beta updater channel'
assert_equals 'release_tag=v1.2.4-beta.1-source-51f02260a-prerelease' "$(grep '^release_tag=' "${metadata_output}")" 'upstream Beta source tag'
run_metadata '' dev
assert_equals 'release_channel=dev' "$(grep '^release_channel=' "${metadata_output}")" 'main development updater channel'
assert_equals 'release_tag=v1.2.4-dev.source-51f02260a' "$(grep '^release_tag=' "${metadata_output}")" 'main development source tag has its own prerelease channel'

assert_prepare_contains "        if: steps.upstream_ref.outputs.clients_only != 'true' && (steps.meta.outputs.publish_mode == 'dev' || steps.meta.outputs.publish_mode == 'prerelease')"
assert_prepare_contains '          SOURCE_SHA: ${{ steps.meta.outputs.source_sha }}'
assert_prepare_contains '          mapfile -t immutable_tags < <(docker_publish_immutable_tags "${PUBLISH_MODE}" "${RESOLVED_VERSION}" "${SOURCE_SHA}" "${UPSTREAM_SHA}")'
if ! grep -Fxq '          - prerelease' "${workflow_file}"; then
  printf 'workflow dispatch must expose prerelease publish mode\n' >&2
  exit 1
fi
if ! grep -Fqx '        default: ""' "${workflow_file}"; then
  printf 'workflow dispatch must allow prerelease resolution without an upstream ref\n' >&2
  exit 1
fi
if ! grep -Fqx "            upstream_ref=\"\$(gh api --paginate 'repos/getpaseo/paseo/releases?per_page=100' | jq --slurp -r '[.[][] | select(.draft | not)] | max_by(.published_at).tag_name')\"" "${workflow_file}"; then
  printf 'workflow must resolve the latest published upstream release or prerelease dynamically\n' >&2
  exit 1
fi
if ! grep -Fqx "            upstream_ref=\"\$(gh api --paginate 'repos/getpaseo/paseo/releases?per_page=100' | jq --slurp -r '[.[][] | select((.prerelease | not) and (.draft | not))] | max_by(.published_at).tag_name')\"" "${workflow_file}"; then
  printf 'workflow must resolve the latest published upstream stable release dynamically\n' >&2
  exit 1
fi

newer_prerelease_pages='[{"tag_name":"v0.5.0","prerelease":false,"draft":false,"published_at":"2026-08-01T00:00:00Z"},{"tag_name":"v0.6.0-beta.1","prerelease":true,"draft":false,"published_at":"2026-08-02T00:00:00Z"}]'
release_pages='[{"tag_name":"v0.5.0","prerelease":false,"draft":false,"published_at":"2026-08-01T00:00:00Z"},{"tag_name":"v0.6.0-beta.1","prerelease":true,"draft":false,"published_at":"2026-08-02T00:00:00Z"},{"tag_name":"v0.6.0","prerelease":false,"draft":false,"published_at":"2026-08-03T00:00:00Z"},{"tag_name":"v0.7.0-beta.1","prerelease":true,"draft":true,"published_at":"2026-08-04T00:00:00Z"}]'
assert_equals v0.6.0-beta.1 \
  "$(printf '%s\n' "${newer_prerelease_pages}" | jq --slurp -r '[.[][] | select(.draft | not)] | max_by(.published_at).tag_name')" \
  "prerelease source selects a newer prerelease over an older stable release"
assert_equals v0.6.0 \
  "$(printf '%s\n' "${release_pages}" | jq --slurp -r '[.[][] | select(.draft | not)] | max_by(.published_at).tag_name')" \
  "prerelease source selects a newer stable release over an older prerelease"
assert_equals v0.6.0 \
  "$(printf '%s\n' "${release_pages}" | jq --slurp -r '[.[][] | select((.prerelease | not) and (.draft | not))] | max_by(.published_at).tag_name')" \
  "release source selects the newest non-draft stable release"
if grep -Fq 'gh api --paginate --slurp' "${workflow_file}"; then
  printf 'workflow must not combine unsupported gh api --paginate --slurp flags\n' >&2
  exit 1
fi
if grep -Fq 'publish_mode="${version}"' "${workflow_file}"; then
  printf 'workflow must select publish mode from the upstream ref policy, not package metadata\n' >&2
  exit 1
fi
if ! grep -Fqx '        run: echo "sha=$(git rev-parse --short HEAD)" >> "$GITHUB_OUTPUT"' <<<"${source_identity_step}"; then
  printf 'source identity must record the abbreviated post-patch SHA before sanitation\n' >&2
  exit 1
fi

assert_prepare_contains '          bash ../patchset/scripts/apply-series.sh ../patchset'
assert_prepare_contains '              commit_date="$(git show -s --format=%aI HEAD)"'
assert_prepare_contains '              GIT_AUTHOR_DATE="${commit_date}" GIT_COMMITTER_DATE="${commit_date}" \'

source_identity_line="$(grep -nF -m1 '        id: source_identity' <<<"${prepare_job}" | cut -d: -f1)"
sanitization_line="$(grep -nF -m1 '      - name: Sanitize generated branch' <<<"${prepare_job}" | cut -d: -f1)"
if [[ -z "${source_identity_line}" || -z "${sanitization_line}" || "${source_identity_line}" -ge "${sanitization_line}" ]]; then
  printf 'source identity must be captured before generated-source sanitation\n' >&2
  exit 1
fi

assert_job_contains '          ref: ${{ needs.prepare.outputs.patched_sha }}'
assert_job_contains '          path: source'
assert_job_contains '          ref: ${{ needs.prepare.outputs.patchset_sha }}'
assert_job_contains '          path: policy'
assert_job_contains '          source "${GITHUB_WORKSPACE}/policy/.github/workflows/docker-publish-policy.sh"'
assert_job_contains '          context: source'
assert_job_contains '          file: source/docker/base/Dockerfile'
assert_job_not_contains '          source "${GITHUB_WORKSPACE}/.github/workflows/docker-publish-policy.sh"'
assert_job_not_contains '          path: source/policy'
assert_job_not_contains '          context: .'

printf 'auto docker publish checkout layout test passed\n'
assert_prepare_contains '      release_tag: ${{ steps.meta.outputs.release_tag }}'
assert_prepare_contains '          release_tag="v${version}-source-${source_sha}"'
assert_prepare_contains '            release_tag="v${version}+source.${source_sha}"'
assert_prepare_contains '          elif [[ "${PUBLISH_MODE}" != "release" ]]; then'
assert_prepare_contains '            release_tag="${release_tag}-${PUBLISH_MODE}"'
assert_prepare_contains '            release_channel=beta'
assert_prepare_contains '            release_channel=latest'
assert_prepare_contains '      - name: Create immutable release source tag'
assert_prepare_contains "        if: steps.publish.outputs.value == 'false'"
assert_prepare_contains '          name: patched-source'
assert_prepare_contains '          RELEASE_TAG: ${{ steps.meta.outputs.release_tag }}'
assert_prepare_contains '      linux_needed: ${{ steps.release_status.outputs.linux_needed }}'
assert_prepare_contains '      windows_needed: ${{ steps.release_status.outputs.windows_needed }}'
assert_prepare_contains '      macos_needed: ${{ steps.release_status.outputs.macos_needed }}'
assert_prepare_contains '      draft_ready: ${{ steps.release_status.outputs.draft_ready }}'
assert_prepare_contains '          python3 patchset/scripts/prepare-release-assets.py status \'
if [[ -f "$(dirname "${workflow_file}")/auto-desktop-build.yml" ]]; then
  printf 'desktop builds must run from the release workflow, not a separate source preparation workflow\n' >&2
  exit 1
fi
for job in build-linux build-windows build-macos; do
  job_body="$(sed -n "/^  ${job}:/,/^  [a-z].*:/p" "${workflow_file}")"
  if ! grep -Fqx '          ref: ${{ needs.prepare.outputs.patched_sha }}' <<<"${job_body}"; then
    printf '%s must build the same sanitized patched source as GHCR\n' "${job}" >&2
    exit 1
  fi
  if ! grep -Fqx '          name: patched-source' <<<"${job_body}"; then
    printf '%s must be able to build the dry-run source without a branch push\n' "${job}" >&2
    exit 1
  fi
  if ! grep -Fqx '      - name: Initialize Git metadata for a dry run' <<<"${job_body}" \
    || ! grep -Fqx "        if: needs.prepare.outputs.publish == 'false'" <<<"${job_body}" \
    || ! grep -Fqx '        run: git init --quiet' <<<"${job_body}"; then
    printf '%s must initialize isolated Git metadata before its dry-run npm lifecycle scripts\n' "${job}" >&2
    exit 1
  fi
done

job_condition() {
  local job="$1"
  awk -v job="${job}" '
    $0 ~ "^  " job ":" { in_job = 1; next }
    in_job && $0 ~ /^  [a-z][a-z-]*:/ { exit }
    in_job && /^    if:/ { in_condition = 1; sub(/^    if: ?/, ""); printf "%s ", $0; next }
    in_condition && /^      / { sub(/^      /, ""); printf "%s ", $0; next }
    in_condition { exit }
  ' "${workflow_file}"
}

for platform in linux windows macos; do
  condition="$(job_condition "build-${platform}")"
  for requirement in \
    "needs.prepare.outputs.${platform}_needed == 'true'" \
    "needs.prepare.outputs.publish == 'false'"; do
    if [[ "${condition}" != *"${requirement}"* ]]; then
      printf '%s must build when its own assets are incomplete: missing %s\n' "${platform}" "${requirement}" >&2
      exit 1
    fi
  done
done
macos_job="$(sed -n '/^  build-macos:/,$p' "${workflow_file}")"
if ! grep -Fqx '          NODE_OPTIONS: --max-old-space-size=4096' <<<"${macos_job}"; then
  printf 'macOS desktop build must raise the observed V8 old-space ceiling\n' >&2
  exit 1
fi
if ! grep -Fqx '    runs-on: ubuntu-24.04' <<<"$(sed -n '/^  build-macos:/,/^  build-macos-dmg:/p' "${workflow_file}")"; then
  printf 'the macOS app and its updater feed must be built without a macOS runner\n' >&2
  exit 1
fi
assert_prepare_contains '      macos_dmg_needed: ${{ steps.release_status.outputs.macos_dmg_needed }}'
dmg_condition="$(job_condition build-macos-dmg)"
for requirement in \
  "needs.prepare.outputs.publish_clients == 'true'" \
  "needs.prepare.outputs.macos_dmg_needed == 'true'" \
  "needs.prepare.outputs.publish == 'false'" \
  "needs.build-macos.result == 'skipped'"; do
  if [[ "${dmg_condition}" != *"${requirement}"* ]]; then
    printf 'macOS disk image job is missing guard: %s\n' "${requirement}" >&2
    exit 1
  fi
done
if ! grep -Fq -- '--platform macos_dmg --artifacts' <<<"$(sed -n '/^  build-macos-dmg:/,$p' "${workflow_file}")"; then
  printf 'macOS disk image job must publish only the disk image assets\n' >&2
  exit 1
fi

for platform in linux windows macos; do
  job_body="$(sed -n "/^  build-${platform}:/,/^  build-[a-z]*:/p" "${workflow_file}")"
  if ! grep -Fqx '      contents: write' <<<"${job_body}" \
    || ! grep -Fqx "      - name: Publish ${platform} client assets" <<<"${job_body}" \
    || ! grep -Fq -- "--platform ${platform} --artifacts" <<<"${job_body}"; then
    printf '%s must publish its own assets after its build\n' "${platform}" >&2
    exit 1
  fi
  publish_script="$(awk -v platform="${platform}" '
    $0 == "      - name: Publish " platform " client assets" { in_step = 1; next }
    in_step && $0 == "        run: |" { in_run = 1; next }
    in_run && /^          / { sub(/^          /, ""); print; next }
    in_run { exit }
  ' "${workflow_file}")"
  python() { printf '%s\n' "$@"; }
  export -f python
  for clients_only in false true; do
    invocation="$(CLIENTS_ONLY="${clients_only}" RELEASE_TAG=test VERSION=0.13.0 \
      RELEASE_CHANNEL=dev PUBLISH_MODE=dev UPSTREAM_SHA=upstream SOURCE_SHA=source \
      IMAGE_OWNER=example bash -c "${publish_script}")"
    if [[ "${invocation}" != *"--platform"$'\n'"${platform}"* ]]; then
      printf '%s publishing did not invoke its platform helper\n' "${platform}" >&2
      exit 1
    fi
    if [[ "${clients_only}" == true && "${invocation}" != *"--clients-only"* ]] \
      || [[ "${clients_only}" == false && "${invocation}" == *"--clients-only"* ]]; then
      printf '%s publishing has incorrect clients-only flag for %s\n' "${platform}" "${clients_only}" >&2
      exit 1
    fi
  done
done
if grep -Fq '  publish-release:' "${workflow_file}"; then
  printf 'release publication must not wait for all client build jobs\n' >&2
  exit 1
fi
draft_condition="$(job_condition publish-ready-draft)"
for requirement in \
  "needs.prepare.outputs.publish == 'true'" \
  "needs.prepare.outputs.publish_clients == 'true'" \
  "needs.prepare.outputs.draft_ready == 'true'"; do
  if [[ "${draft_condition}" != *"${requirement}"* ]]; then
    printf 'ready draft publication is missing guard: %s\n' "${requirement}" >&2
    exit 1
  fi
done
if ! grep -Fqx '        run: gh release edit "${RELEASE_TAG}" --draft=false --repo "${GITHUB_REPOSITORY}"' "${workflow_file}"; then
  printf 'ready draft must be published by CI without client rebuilds\n' >&2
  exit 1
fi

printf 'auto docker publish release workflow layout test passed\n'

updater_patch="$(dirname "${workflow_file}")/../../patches/cur/0013-fix-desktop-use-fork-github-releases.patch"
if ! grep -Fqx '+  owner: ovlerfork' "${updater_patch}"; then
  printf 'desktop updater patch must target the fork GitHub releases\n' >&2
  exit 1
fi

printf 'desktop updater release source test passed\n'

# Exercise the workflow resolver against stable, Beta, other prerelease, and draft releases.
resolver_script="$(sed -n '/^      - name: Resolve upstream source ref$/,/^      - name: Checkout upstream source$/p' "${workflow_file}" | awk '/^        run: \|$/ { in_run=1; next } in_run && /^          / { sub(/^          /, ""); print }')"
mkdir -p "${metadata_source}/bin"
cat >"${metadata_source}/bin/gh" <<'GH'
#!/usr/bin/env bash
printf '%s\n' '[{"tag_name":"v0.10.3","prerelease":false,"draft":false,"published_at":"2026-10-01"},{"tag_name":"v0.11.0-beta.1","prerelease":true,"draft":false,"published_at":"2026-10-02"},{"tag_name":"v0.11.0-rc.1","prerelease":true,"draft":false,"published_at":"2026-10-03"},{"tag_name":"v0.11.0-beta.2","prerelease":true,"draft":true,"published_at":"2026-10-04"}]'
GH
chmod +x "${metadata_source}/bin/gh"
for schedule in '17 1 * * *' '47 1 * * *' '47 */6 * * *'; do
  : >"${metadata_output}"
  PATH="${metadata_source}/bin:${PATH}" GITHUB_OUTPUT="${metadata_output}" \
    EVENT_NAME=schedule SCHEDULE="${schedule}" INPUT_PUBLISH_MODE='' INPUT_UPSTREAM_REF='' \
    bash -c "${resolver_script}"
  case "${schedule}" in
    '17 1 * * *') expected_ref=v0.10.3; expected_mode=release; clients_only=true; publish_clients=true ;;
    '47 1 * * *') expected_ref=v0.11.0-beta.1; expected_mode=prerelease; clients_only=true; publish_clients=true ;;
    '47 */6 * * *') expected_ref=v0.11.0-rc.1; expected_mode=prerelease; clients_only=false; publish_clients=false ;;
  esac
  assert_equals "ref=${expected_ref}" "$(grep '^ref=' "${metadata_output}")" "${schedule} upstream ref"
  assert_equals "publish_mode=${expected_mode}" "$(grep '^publish_mode=' "${metadata_output}")" "${schedule} publish mode"
  assert_equals "clients_only=${clients_only}" "$(grep '^clients_only=' "${metadata_output}")" "${schedule} publishing scope"
  assert_equals "publish_clients=${publish_clients}" "$(grep '^publish_clients=' "${metadata_output}")" "${schedule} client publishing"
done
for mode in release prerelease; do
  : >"${metadata_output}"
  PATH="${metadata_source}/bin:${PATH}" GITHUB_OUTPUT="${metadata_output}" \
    EVENT_NAME=workflow_dispatch SCHEDULE='' INPUT_CLIENTS_ONLY=true \
    INPUT_PUBLISH_MODE="${mode}" INPUT_UPSTREAM_REF='' bash -c "${resolver_script}"
  expected_ref=v0.10.3
  if [[ "${mode}" == prerelease ]]; then expected_ref=v0.11.0-beta.1; fi
  assert_equals "ref=${expected_ref}" "$(grep '^ref=' "${metadata_output}")" "manual client ${mode} upstream ref"
  assert_equals 'clients_only=true' "$(grep '^clients_only=' "${metadata_output}")" 'manual clients-only scope'
  assert_equals 'publish_clients=true' "$(grep '^publish_clients=' "${metadata_output}")" 'manual client publishing'
done
for job in publish-source-image; do
  condition="$(job_condition "${job}")"
  if [[ "${condition}" != *"needs.prepare.outputs.clients_only != 'true'"* ]]; then
    printf '%s must skip client-only schedules\n' "${job}" >&2
    exit 1
  fi
done
for job in build-linux build-windows build-macos; do
  job_body="$(sed -n "/^  ${job}:/,/^  [a-z].*:/p" "${workflow_file}")"
  if ! grep -Fq 'RELEASE_CHANNEL: ${{ needs.prepare.outputs.release_channel }}' <<<"${job_body}" \
    || ! grep -Fq -- '-c.publish.channel="${RELEASE_CHANNEL}"' <<<"${job_body}"; then
    printf '%s must generate updater metadata for the resolved release channel\n' "${job}" >&2
    exit 1
  fi
done
printf 'client release channel scheduling and build metadata tests passed\n'

# Docker polling must not occupy the hourly client lanes or publish their assets.
for job in build-linux build-windows build-macos; do
  condition="$(job_condition "${job}")"
  if [[ "${condition}" != *"needs.prepare.outputs.publish_clients == 'true'"* ]]; then
    printf '%s must only run when client publishing is enabled\n' "${job}" >&2
    exit 1
  fi
done
workflow_lock="$(sed -n '/^concurrency:/,/^env:/p' "${workflow_file}")"
prepare_lock="$(sed -n '/^    concurrency:/,/^    outputs:/p' <<<"${prepare_job}")"
for lock in "${workflow_lock}" "${prepare_lock}"; do
  if ! grep -Fq "github.event_name == 'schedule' && github.event.schedule" <<<"${lock}"; then
    printf 'workflow and prepare locks must separate scheduled Docker and client lanes\n' >&2
    exit 1
  fi
done


patch_check_file="$(dirname "${workflow_file}")/patch-check.yml"
repo_root="$(cd "$(dirname "${workflow_file}")/../.." && pwd)"

step_script() {
  awk -v name="      - name: $2" '
    $0 == name { in_step = 1; next }
    in_step && $0 == "        run: |" { in_run = 1; next }
    in_run && (/^          / || /^$/) { sub(/^          /, ""); print; next }
    in_run { exit }
  ' "$1"
}

step_condition() {
  awk -v name="      - name: $2" '
    $0 == name { in_step = 1; next }
    in_step && /^      - name: / { exit }
    in_step && /^        if: / { sub(/^        if: /, ""); print; exit }
  ' "$1"
}

step_line() {
  grep -nFx -m1 "      - name: $2" "$1" | cut -d: -f1
}

# Both workflows apply the series through the shared script. A Docker patch that does not
# apply fails the release build before any image; Patch Check records that nothing applied.
wiring_root="${metadata_source}/wiring"
mkdir -p "${wiring_root}/patchset/scripts" "${wiring_root}/source" "${wiring_root}/bin"
git -C "${wiring_root}/source" init --quiet
cat >"${wiring_root}/patchset/scripts/apply-series.sh" <<'STUB'
printf 'failed_patch=%s\n' "${STUB_FAILED_PATCH}" >>"${GITHUB_OUTPUT}"
if [[ "${STUB_SCOPE}" == none ]]; then exit 1; fi
printf 'scope=%s\n' "${STUB_SCOPE}" >>"${GITHUB_OUTPUT}"
STUB
run_apply() {
  local file="$1"
  local scope="$2"
  local script
  script="$(step_script "${file}" 'Apply patches')"
  : >"${metadata_output}"
  (
    cd "${wiring_root}/source"
    GITHUB_OUTPUT="${metadata_output}" STUB_SCOPE="${scope}" STUB_FAILED_PATCH=0003-docker.patch \
      bash -c "${script}"
  ) >/dev/null 2>&1
}
if run_apply "${workflow_file}" none; then
  printf 'the release build must stop when a Docker patch does not apply\n' >&2
  exit 1
fi
run_apply "${workflow_file}" docker
assert_equals 'scope=docker' "$(grep '^scope=' "${metadata_output}")" 'release build passes the applied scope on'
run_apply "${patch_check_file}" none
assert_equals 'scope=none' "$(grep '^scope=' "${metadata_output}")" 'patch check records that nothing applied'
run_apply "${patch_check_file}" docker
assert_equals 'scope=docker' "$(grep '^scope=' "${metadata_output}")" 'patch check keeps a Docker-only scope'

# Clients are published only from the full series; release images have no Docker-only fallback.
assert_prepare_contains '      publish_clients: ${{ steps.clients.outputs.value }}'
assert_prepare_contains '      scope: ${{ steps.apply.outputs.scope }}'
assert_prepare_contains '      failed_patch: ${{ steps.apply.outputs.failed_patch }}'
for step in 'Create immutable release source tag' 'Check fork release status'; do
  assert_equals "steps.publish.outputs.value == 'true' && steps.clients.outputs.value == 'true'" \
    "$(step_condition "${workflow_file}" "${step}")" "${step} follows the resolved client publishing"
done
if (( $(step_line "${workflow_file}" 'Resolve client publishing') > $(step_line "${workflow_file}" 'Update patched branch') )); then
  printf 'client publishing must be resolved before the patched branch is pushed\n' >&2
  exit 1
fi
clients_script="$(step_script "${workflow_file}" 'Resolve client publishing')"
run_clients() {
  : >"${metadata_output}"
  GITHUB_OUTPUT="${metadata_output}" FAILED_PATCH=0014-feat-sidebar.patch \
    SCOPE="$1" PUBLISH_MODE="$2" CLIENTS_ONLY="$3" PUBLISH_CLIENTS="$4" bash -c "${clients_script}"
}
run_clients full prerelease false false >/dev/null
assert_equals 'value=false' "$(grep '^value=' "${metadata_output}")" 'full series keeps the scheduled client choice'
run_clients full dev false true >/dev/null
assert_equals 'value=true' "$(grep '^value=' "${metadata_output}")" 'full series publishes clients'
for mode in dev prerelease; do
  annotation="$(run_clients docker "${mode}" false true)"
  assert_equals 'value=false' "$(grep '^value=' "${metadata_output}")" "Docker-only ${mode} build skips clients"
  for part in '0014-feat-sidebar.patch does not apply' 'app and desktop patches' 'skipping clients'; do
    if [[ "${annotation}" != *"${part}"* ]]; then
      printf 'Docker-only %s warning is missing: %s\n' "${mode}" "${part}" >&2
      exit 1
    fi
  done
done
if run_clients docker release false true >/dev/null 2>&1; then
  printf 'release builds must fail when any patch does not apply\n' >&2
  exit 1
fi
if run_clients docker prerelease true true >/dev/null 2>&1; then
  printf 'client-only builds must fail when any patch does not apply\n' >&2
  exit 1
fi

# A Docker-only image is skipped once an image of the same upstream commit or version exists.
mkdir -p "${wiring_root}/workspace"
ln -s "${repo_root}" "${wiring_root}/workspace/patchset"
ln -s "${repo_root}" "${wiring_root}/workspace/policy"
cat >"${wiring_root}/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$2" in
  users/*/packages/*) printf '%s\n' "${MOCK_TAGS}" ;;
  users/*) printf 'User\n' ;;
esac
GH
chmod +x "${wiring_root}/bin/gh"
status_script="$(step_script "${workflow_file}" 'Check source image status')"
run_status() {
  : >"${metadata_output}"
  PATH="${wiring_root}/bin:${PATH}" GITHUB_OUTPUT="${metadata_output}" GITHUB_WORKSPACE="${wiring_root}/workspace" \
    REPO_OWNER=example RESOLVED_VERSION=1.2.3 SOURCE_SHA=e7f8a9b UPSTREAM_SHA=upstream \
    SCOPE="$1" PUBLISH_MODE="$2" MOCK_TAGS="$3" bash -c "${status_script}" >/dev/null
  grep '^publish_source_images=' "${metadata_output}"
}
assert_equals 'publish_source_images=false' "$(run_status docker dev $'dev-upstream\ndev-upstream-ubuntu-sandbox')" \
  'Docker-only development build skips an upstream commit that has images'
assert_equals 'publish_source_images=false' "$(run_status docker dev 'dev-upstream')" \
  'Docker-only development build skips an upstream commit when either variant already has images'
assert_equals 'publish_source_images=true' "$(run_status full dev $'dev-upstream\ndev-upstream-ubuntu-sandbox')" \
  'full development build replaces a Docker-only image of the same upstream commit'
assert_equals 'publish_source_images=false' "$(run_status docker prerelease $'1.2.3\n1.2.3-ubuntu-sandbox')" \
  'Docker-only prerelease build skips a version that has full images'
assert_equals 'publish_source_images=false' "$(run_status docker prerelease $'prerelease-e7f8a9b\nprerelease-e7f8a9b-ubuntu-sandbox')" \
  'Docker-only prerelease build skips its own published source'
assert_equals 'publish_source_images=true' "$(run_status docker prerelease '')" \
  'Docker-only prerelease build publishes a new version'

# The image job takes its tags from the scope the source was built with.
tags_script="$(step_script "${workflow_file}" 'Compute tags')"
run_tags() {
  : >"${metadata_output}"
  GITHUB_OUTPUT="${metadata_output}" GITHUB_WORKSPACE="${wiring_root}/workspace" IMAGE_BASE=ghcr.io/example/paseo \
    RELEASE_MOVING_TAG=latest RESOLVED_VERSION=1.2.3 SOURCE_SHA=e7f8a9b UPSTREAM_SHA=upstream VARIANT='' \
    SCOPE="$1" PUBLISH_MODE="$2" bash -c "${tags_script}"
}
run_tags docker prerelease
if grep -Fqx 'ghcr.io/example/paseo:prerelease' "${metadata_output}" \
  || grep -Fqx 'ghcr.io/example/paseo:1.2.3' "${metadata_output}" \
  || ! grep -Fqx 'ghcr.io/example/paseo:prerelease-e7f8a9b' "${metadata_output}"; then
  printf 'Docker-only prerelease images must get only their source tags\n' >&2
  exit 1
fi
run_tags full prerelease
if ! grep -Fqx 'ghcr.io/example/paseo:prerelease' "${metadata_output}"; then
  printf 'full prerelease images must keep the shared prerelease tag\n' >&2
  exit 1
fi

# A Docker-only run ends red and names the patch that was left out.
report_condition="$(job_condition report-docker-only)"
for requirement in '!cancelled()' "needs.prepare.result == 'success'" "needs.prepare.outputs.scope == 'docker'"; do
  if [[ "${report_condition}" != *"${requirement}"* ]]; then
    printf 'Docker-only report is missing guard: %s\n' "${requirement}" >&2
    exit 1
  fi
done
if ! grep -Fqx '    needs: [prepare, publish-source-image]' <<<"$(sed -n '/^  report-docker-only:/,/^  [a-z].*:/p' "${workflow_file}")"; then
  printf 'Docker-only report must wait for the image job\n' >&2
  exit 1
fi
if report="$(FAILED_PATCH=0014-feat-sidebar.patch IMAGE_RESULT=success \
  bash -c "$(step_script "${workflow_file}" 'Report the patches left out')")"; then
  printf 'Docker-only report must fail the run\n' >&2
  exit 1
fi
for part in '::error::0014-feat-sidebar.patch does not apply' 'app and desktop patches' 'clients were skipped'; do
  if [[ "${report}" != *"${part}"* ]]; then
    printf 'Docker-only report is missing: %s\n' "${part}" >&2
    exit 1
  fi
done

# Patch Check dispatches development images from a Docker-only series and still fails.
assert_equals "matrix.slot == 'main' && steps.apply.outputs.scope != 'none' && inputs.publish_dev == true" \
  "$(step_condition "${patch_check_file}" 'Dispatch development image publish')" 'patch check development dispatch'
assert_equals "steps.apply.outputs.scope != 'full'" \
  "$(step_condition "${patch_check_file}" 'Fail on patch conflict')" 'patch check failure'
if (( $(step_line "${patch_check_file}" 'Dispatch development image publish') > $(step_line "${patch_check_file}" 'Fail on patch conflict') )); then
  printf 'patch check must dispatch development images before it fails\n' >&2
  exit 1
fi
if conflict="$(FAILED_PATCH=0014-feat-sidebar.patch SCOPE=docker TREE='stable v0.22.1' TREE_SHA=6f94d285b \
  bash -c "$(step_script "${patch_check_file}" 'Fail on patch conflict')")"; then
  printf 'patch check must fail on a Docker-only series\n' >&2
  exit 1
fi
if [[ "${conflict}" != *'::error::0014-feat-sidebar.patch does not apply to stable v0.22.1 (6f94d285b)'* ]]; then
  printf 'patch check failure must name the patch and the tree\n' >&2
  exit 1
fi
for check in 'Run patchset sanitizer' 'Validate shell scripts' 'Run publish policy tests'; do
  assert_equals "matrix.slot == 'main' && steps.apply.outputs.scope != 'none'" \
    "$(step_condition "${patch_check_file}" "${check}")" "patch check ${check} runs once"
done
if ! grep -Fqx '          name: patch-conflict-${{ matrix.slot }}' "${patch_check_file}"; then
  printf 'patch check conflict artifacts need a name per tree\n' >&2
  exit 1
fi
for series in cur main pre-0.20.3; do
  if ! grep -Fqx "          PATCH_DIR=patches/${series} bash scripts/check-no-upstream-refs.sh" "${patch_check_file}"; then
    printf 'patch check must sanitize patches/%s\n' "${series}" >&2
    exit 1
  fi
done
printf 'patch scope wiring tests passed\n'
