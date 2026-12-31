#!/usr/bin/env bash
# Apply the patch series that matches the upstream tree in the current directory.
#
# Usage: apply-series.sh <patchset-dir>
#
# The series is chosen from the upstream tree, then applied in order with git am --3way.
# --3way cannot merge by itself once upstream has changed a file a patch touches: the blobs the
# patch names are then in no commit ("could not build fake ancestor"), so a changed line near a
# patch is enough to stop it. <series>/upstream-base names the upstream commit the series was
# written against. A patch that does not apply is replayed on that commit, after the patches
# before it, and merged from there, so only changes that really overlap stop the series. The
# source checkout needs that commit; without it, or without the file, nothing is merged.
# Docker patches change only docker/ and docs/docker.md. When any other patch does not
# apply, the tree is reset to the upstream commit and only the Docker patches are applied,
# followed by the patches in <series>/docker-only/ (server changes the daemon needs to keep
# its saved data), so Docker images can still be built while the app and desktop patches
# need work. The docker-only patches are never part of the full run.
#
# A series may carry a variant of a patch as <series>/alt/<same file name>, for an upstream
# tree whose anchors differ from the ones the main patch was written against (for example a
# release that predates a change on upstream main). It is tried only when the main patch does
# not apply; the merge from upstream-base comes after it.
#
# Writes series, scope (full or docker), applied and failed_patch to $GITHUB_OUTPUT when it
# is set. Exits non-zero only when a Docker patch does not apply. When PATCH_ARTIFACTS_DIR is
# set, the first failing patch, its conflicted files and the tree status are saved there.
set -euo pipefail

# Absolute: replay_series reads the patches from another directory.
patchset="$(cd "${1:?usage: apply-series.sh <patchset-dir>}" && pwd)"
output="${GITHUB_OUTPUT:-/dev/null}"

# Trees without resolveDescriptorProjectFields (before v0.20.3) use the pre-0.20.3 series;
# every other tree uses the main series. A tree that the main series does not fully apply to
# (an older release) falls back to the Docker-only run.
series=patches/main
if [[ ! -d packages/app/src/components/sidebar/workspaces ]] &&
  ! grep -qs 'function resolveDescriptorProjectFields' packages/server/src/server/workspace-directory.ts; then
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

# The series as commits on the upstream commit it was written against: REPLAYED[<patch name>] is
# the commit of that patch. Filled the first time a patch does not apply. It stops at the first
# patch that does not apply there either, so the patches after it are not merged.
declare -A REPLAYED=()
replay_done=""
replay_series() {
  [[ -z "${replay_done}" ]] || return 0
  replay_done=true
  local recorded tree patch log
  recorded="$(cat "${patchset}/${series}/upstream-base" 2>/dev/null)" || return 0
  if ! git cat-file -e "${recorded}^{commit}" 2>/dev/null; then
    echo "::warning::${series}/upstream-base names ${recorded}, which this checkout does not have."
    return 0
  fi
  tree="$(mktemp -d)"
  git worktree add --quiet --detach "${tree}" "${recorded}"
  for patch in "${patches[@]}"; do
    if ! log="$(git -C "${tree}" am --quiet --3way --committer-date-is-author-date "${patch}" 2>&1)"; then
      echo "${log}"
      echo "::warning::$(basename "${patch}") does not apply to ${series}/upstream-base (${recorded})."
      break
    fi
    REPLAYED["$(basename "${patch}")"]="$(git -C "${tree}" rev-parse HEAD)"
  done
  git worktree remove --force "${tree}"
}

# Merge the named patch into HEAD from the upstream commit the series was written against.
merge_from_base() {
  replay_series
  local commit="${REPLAYED[$1]:-}"
  [[ -n "${commit}" ]] || return 1
  if ! GIT_COMMITTER_DATE="$(git log -1 --format=%aD "${commit}")" git cherry-pick "${commit}"; then
    git cherry-pick --abort || true
    return 1
  fi
}

# Apply one patch: as it is, then its variant in <its directory>/alt/, then merged from the
# upstream commit the series was written against.
apply_patch() {
  local patch="$1" name alt
  name="$(basename "${patch}")"
  git am --3way --committer-date-is-author-date "${patch}" && return 0
  save_conflict
  git am --abort || true
  alt="$(dirname "${patch}")/alt/${name}"
  if [[ -f "${alt}" ]]; then
    echo "==== ${name} does not apply; trying the variant in alt/ ===="
    if git am --3way --committer-date-is-author-date "${alt}"; then
      echo "Applied the alt/ variant of ${name}."
      return 0
    fi
    git am --abort || true
  fi
  echo "==== ${name} does not apply; merging it from the upstream commit it was written against ===="
  merge_from_base "${name}" || return 1
  echo "Merged ${name}."
}

# Apply the given patches in order; on the first failure, set FAILED and stop.
FAILED=""
APPLIED=0
apply_patches() {
  local patch
  APPLIED=0
  for patch in "$@"; do
    echo "==== Applying: $(basename "${patch}") ===="
    if ! apply_patch "${patch}"; then
      FAILED="$(basename "${patch}")"
      return 1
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
