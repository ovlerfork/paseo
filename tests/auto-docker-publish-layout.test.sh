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

assert_prepare_contains '            git am --3way --committer-date-is-author-date "$patch"'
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
if ! sed -n '/^  build-macos:/,/^  build-macos-dmg:/p' "${workflow_file}" | grep -Fqx '    runs-on: ubuntu-24.04'; then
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
if ! sed -n '/^  build-macos-dmg:/,$p' "${workflow_file}" | grep -Fq -- '--platform macos_dmg --artifacts'; then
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

assert_prepare_contains "        if: steps.publish.outputs.value == 'true' && steps.upstream_ref.outputs.publish_clients == 'true'"

# Each apply step picks the patch series from the upstream tree it checked out.
patch_check_file="$(dirname "${workflow_file}")/patch-check.yml"
series_root="${metadata_source}/series"
for series in cur main pre-0.20.3; do
  mkdir -p "${series_root}/patchset/patches/${series}"
  : >"${series_root}/patchset/patches/${series}/0001-${series}.patch"
done
mkdir -p "${series_root}/release-tree/packages/server/src/server" "${series_root}/older-release-tree" \
  "${series_root}/main-tree/packages/app/src/components/sidebar"
printf 'function resolveDescriptorProjectFields(\n' \
  >"${series_root}/release-tree/packages/server/src/server/workspace-directory.ts"
: >"${series_root}/main-tree/packages/app/src/components/sidebar/workspaces-section-header.tsx"
for file in "${workflow_file}" "${patch_check_file}"; do
  apply_script="$(awk '
    $0 == "      - name: Apply patches" { in_step = 1; next }
    in_step && $0 == "        run: |" { in_run = 1; next }
    in_run && (/^          / || /^$/) { sub(/^          /, ""); print; next }
    in_run { exit }
  ' "${file}")"
  for case in release-tree:cur older-release-tree:pre-0.20.3 main-tree:main; do
    tree="${case%:*}"
    series="${case#*:}"
    applied="$(
      cd "${series_root}/${tree}"
      git() { if [[ "$1" == am ]]; then printf 'git am %s\n' "${!#}"; fi; }
      export -f git
      GITHUB_OUTPUT="${metadata_output}" bash -c "${apply_script}"
    )"
    if ! grep -Fqx "Patch series: patches/${series}" <<<"${applied}" \
      || ! grep -Fqx "git am ../patchset/patches/${series}/0001-${series}.patch" <<<"${applied}" \
      || [[ "$(grep -c '^git am ' <<<"${applied}")" != 1 ]]; then
      printf '%s must apply patches/%s to the %s\n' "$(basename "${file}")" "${series}" "${tree}" >&2
      exit 1
    fi
  done
done
for series in cur main pre-0.20.3; do
  if ! grep -Fqx "          PATCH_DIR=patches/${series} bash scripts/check-no-upstream-refs.sh" "${patch_check_file}"; then
    printf 'patch check must sanitize patches/%s\n' "${series}" >&2
    exit 1
  fi
done
printf 'patch series selection tests passed\n'
