#!/usr/bin/env bash
# Apply the patch series that matches the upstream tree in the current directory.
#
# Usage: apply-series.sh <patchset-dir>
#
# The series is chosen from the upstream tree, then applied in order with git am --3way.
# Docker patches change only docker/ and docs/docker.md. When any other patch does not
# apply, the tree is reset to the upstream commit and only the Docker patches are applied,
# followed by the patches in <series>/docker-only/ (server changes the daemon needs to keep
# its saved data), so Docker images can still be built while the app and desktop patches
# need work. The docker-only patches are never part of the full run.
#
# A series may carry a variant of a patch as <series>/alt/<same file name>, for an upstream
# tree whose anchors differ from the ones the main patch was written against (for example a
# release that predates a change on upstream main). It is tried only when the main patch does
# not apply; if the variant fails too, the patch counts as failed.
#
# Writes series, scope (full or docker), applied and failed_patch to $GITHUB_OUTPUT when it
# is set. Exits non-zero only when a Docker patch does not apply. When PATCH_ARTIFACTS_DIR is
# set, the first failing patch, its conflicted files and the tree status are saved there.
set -euo pipefail

patchset="${1:?usage: apply-series.sh <patchset-dir>}"
output="${GITHUB_OUTPUT:-/dev/null}"

# Upstream main replaced the sidebar header file with a workspaces/ directory: main series.
# Releases that still have the header file use the release series; trees without
# resolveDescriptorProjectFields (before v0.20.3) use the pre-0.20.3 series.
# v0.20.x trees (neither sidebar layout, resolver present) have no series of their own;
# they get the release series and fall back to the Docker-only run when it does not apply.
series=patches/cur
if [[ -d packages/app/src/components/sidebar/workspaces ]]; then
  series=patches/main
elif [[ -f packages/app/src/components/sidebar/workspaces-section-header.tsx ]]; then
  series=patches/cur
elif ! grep -qs 'function resolveDescriptorProjectFields' packages/server/src/server/workspace-directory.ts; then
  series=patches/pre-0.20.3
fi
echo "Patch series: ${series}"
echo "series=${series}" >>"${output}"

# A patch is a Docker patch when every path it changes is under docker/ or is docs/docker.md.
is_docker_patch() {
  awk '/^diff --git a\// {
    for (i = 3; i <= 4; i++) {
      path = substr($i, 3)
      if (path !~ /^docker\// && path != "docs/docker.md") other = 1
    }
  }
  END { exit other }' "$1"
}

save_conflict() {
  [[ -n "${PATCH_ARTIFACTS_DIR:-}" ]] || return 0
  mkdir -p "${PATCH_ARTIFACTS_DIR}"
  git am --show-current-patch >"${PATCH_ARTIFACTS_DIR}/failed-patch.patch" 2>/dev/null || true
  git diff --name-only --diff-filter=U >"${PATCH_ARTIFACTS_DIR}/conflict-files.txt" 2>/dev/null || true
  git status --short >"${PATCH_ARTIFACTS_DIR}/git-status.txt" || true
}

# Apply the given patches in order; on the first failure, set FAILED and stop. A patch that
# does not apply is retried from <its directory>/alt/<same name> when that file exists.
FAILED=""
APPLIED=0
apply_patches() {
  local patch alt
  APPLIED=0
  for patch in "$@"; do
    echo "==== Applying: $(basename "${patch}") ===="
    if ! git am --3way --committer-date-is-author-date "${patch}"; then
      FAILED="$(basename "${patch}")"
      save_conflict
      git am --abort || true
      alt="$(dirname "${patch}")/alt/$(basename "${patch}")"
      [[ -f "${alt}" ]] || return 1
      echo "==== ${FAILED} does not apply; trying the variant in alt/ ===="
      if ! git am --3way --committer-date-is-author-date "${alt}"; then
        git am --abort || true
        return 1
      fi
      echo "Applied the alt/ variant of ${FAILED}."
      FAILED=""
    fi
    APPLIED=$((APPLIED + 1))
  done
}

shopt -s nullglob
patches=("${patchset}/${series}"/*.patch)
base="$(git rev-parse HEAD)"

if apply_patches "${patches[@]}"; then
  echo "scope=full" >>"${output}"
  echo "applied=${APPLIED}" >>"${output}"
  echo "Applied ${APPLIED} patch(es)."
  exit 0
fi

failed_app_patch="${FAILED}"
if is_docker_patch "${patchset}/${series}/${FAILED}"; then
  echo "failed_patch=${FAILED}" >>"${output}"
  echo "::error::Docker patch ${FAILED} does not apply."
  exit 1
fi

echo "::warning::${FAILED} does not apply; continuing with the Docker patches only."
git reset --hard --quiet "${base}"
docker_patches=()
for patch in "${patches[@]}"; do
  if is_docker_patch "${patch}"; then
    docker_patches+=("${patch}")
  fi
done
if [[ ${#docker_patches[@]} -eq 0 ]]; then
  echo "failed_patch=${failed_app_patch}" >>"${output}"
  echo "::error::${patchset}/${series} has no Docker patches to fall back to."
  exit 1
fi
docker_patches+=("${patchset}/${series}"/docker-only/*.patch)
if ! apply_patches "${docker_patches[@]}"; then
  echo "failed_patch=${FAILED}" >>"${output}"
  echo "::error::Docker patch ${FAILED} does not apply."
  exit 1
fi
echo "failed_patch=${failed_app_patch}" >>"${output}"
echo "scope=docker" >>"${output}"
echo "applied=${APPLIED}" >>"${output}"
echo "Applied ${APPLIED} Docker and docker-only patch(es); ${failed_app_patch} and the other app and desktop patches were left out."
