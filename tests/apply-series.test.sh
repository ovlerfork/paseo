#!/usr/bin/env bash
# Tests scripts/apply-series.sh against throwaway git repositories.
set -euo pipefail

script="$(cd "$(dirname "$0")/.." && pwd)/scripts/apply-series.sh"
ws="$(mktemp -d)"
trap 'rm -rf "${ws}"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  [[ -f "${ws}/log" ]] && sed 's/^/  | /' "${ws}/log" >&2
  exit 1
}

# Builder repo: patches are made against its single commit, then dropped again.
builder="${ws}/builder"
git init -q "${builder}"
resolver=packages/server/src/server/workspace-directory.ts
mkdir -p "${builder}/docker" "${builder}/docs" "$(dirname "${builder}/${resolver}")"
for f in app.txt server.txt docker/Dockerfile docs/docker.md; do echo original >"${builder}/${f}"; done
echo "function resolveDescriptorProjectFields" >"${builder}/${resolver}"
git -C "${builder}" add -A
git -C "${builder}" commit -q -m base

# mkpatch <series-dir> <patch-name> <file> <content> [<file> <content>...]
mkpatch() {
  local dir="$1" name="$2"
  shift 2
  mkdir -p "${dir}"
  while (($#)); do
    mkdir -p "$(dirname "${builder}/$1")"
    echo "$2" >"${builder}/$1"
    shift 2
  done
  git -C "${builder}" add -A
  git -C "${builder}" commit -q -m "${name}"
  git -C "${builder}" format-patch -1 --stdout >"${dir}/${name}.patch"
  git -C "${builder}" reset -q --hard HEAD~1
}

# new_target <name> [<file> ...]: a clone of the builder base where the listed files then diverge.
new_target() {
  local name="$1"
  target="${ws}/${name}"
  git clone -q "${builder}" "${target}"
  shift
  local f
  for f in "$@"; do
    echo diverged >"${target}/${f}"
    git -C "${target}" commit -q -am "diverge ${f}"
  done
}

# run_series <patchset-dir>: runs the script in ${target}; sets status, and out_file for outputs.
run_series() {
  out_file="${ws}/github-output"
  : >"${out_file}"
  status=0
  (cd "${target}" && GITHUB_OUTPUT="${out_file}" bash "${script}" "$1") >"${ws}/log" 2>&1 || status=$?
}

out() { sed -n "s/^$1=//p" "${out_file}" | tail -n 1; }

expect_eq() { [[ "$2" == "$3" ]] || fail "$1: expected '$3', got '$2'"; }

has_file() { [[ -e "${target}/$1" ]]; }

# --- (a) every patch applies: full scope
ps="${ws}/ps-a"
mkpatch "${ps}/patches/main" 0001-docker docker/Dockerfile docker-new
mkpatch "${ps}/patches/main" 0002-app app.txt app-new
mkpatch "${ps}/patches/main/docker-only" 0001-server server.txt server-new
new_target a
run_series "${ps}"
expect_eq "a: exit status" "${status}" 0
expect_eq "a: scope" "$(out scope)" full
expect_eq "a: applied" "$(out applied)" 2
expect_eq "a: failed_patch" "$(out failed_patch)" ""
expect_eq "a: app change present" "$(cat "${target}/app.txt")" app-new
expect_eq "a: docker-only patch not applied in the full run" "$(cat "${target}/server.txt")" original

# --- (b) an app patch fails: Docker patches only, exit 0
ps="${ws}/ps-b"
mkpatch "${ps}/patches/main" 0001-docker docker/Dockerfile docker-new
mkpatch "${ps}/patches/main" 0002-app app.txt app-new
mkpatch "${ps}/patches/main" 0003-docs docs/docker.md docs-new
mkpatch "${ps}/patches/main/docker-only" 0001-server server.txt server-new
new_target b app.txt
run_series "${ps}"
expect_eq "b: exit status" "${status}" 0
expect_eq "b: scope" "$(out scope)" docker
expect_eq "b: failed_patch" "$(out failed_patch)" 0002-app.patch
expect_eq "b: applied" "$(out applied)" 3
expect_eq "b: docker-only change present" "$(cat "${target}/server.txt")" server-new
expect_eq "b: Docker change present" "$(cat "${target}/docker/Dockerfile")" docker-new
expect_eq "b: docs change present" "$(cat "${target}/docs/docker.md")" docs-new
expect_eq "b: app file untouched" "$(cat "${target}/app.txt")" diverged
[[ -z "$(git -C "${target}" status --porcelain)" ]] || fail "b: tree not clean"
[[ ! -d "${target}/.git/rebase-apply" ]] || fail "b: git am left a session behind"
expect_eq "b: commits on top of base" "$(git -C "${target}" rev-list --count HEAD)" 5

# --- (b2) the docker-only patch fails in the retry: exit 1 naming it, like a Docker patch
ps="${ws}/ps-b2"
mkpatch "${ps}/patches/main" 0001-docker docker/Dockerfile docker-new
mkpatch "${ps}/patches/main" 0002-app app.txt app-new
mkpatch "${ps}/patches/main/docker-only" 0001-server server.txt server-new
new_target b2 app.txt server.txt
run_series "${ps}"
expect_eq "b2: exit status" "${status}" 1
expect_eq "b2: failed_patch" "$(out failed_patch)" 0001-server.patch
expect_eq "b2: scope unset" "$(out scope)" ""
grep -q '::error::Docker patch 0001-server.patch does not apply' "${ws}/log" || fail "b2: error annotation missing"

# --- (c) a Docker patch fails in the full run: exit 1 and no fallback
ps="${ws}/ps-c"
mkpatch "${ps}/patches/main" 0001-docker docker/Dockerfile docker-new
mkpatch "${ps}/patches/main" 0002-app app.txt app-new
new_target c docker/Dockerfile
run_series "${ps}"
expect_eq "c: exit status" "${status}" 1
expect_eq "c: failed_patch" "$(out failed_patch)" 0001-docker.patch
expect_eq "c: scope unset" "$(out scope)" ""
grep -q '::error::Docker patch 0001-docker.patch does not apply' "${ws}/log" || fail "c: error annotation missing"

# --- (d) an app patch fails, then a Docker patch fails in the retry: names the Docker patch
ps="${ws}/ps-d"
mkpatch "${ps}/patches/main" 0001-app app.txt app-new
mkpatch "${ps}/patches/main" 0002-docker docker/Dockerfile docker-new
new_target d app.txt docker/Dockerfile
run_series "${ps}"
expect_eq "d: exit status" "${status}" 1
expect_eq "d: failed_patch" "$(out failed_patch)" 0002-docker.patch
expect_eq "d: scope unset" "$(out scope)" ""

# --- (d2) an app patch fails and the series has no Docker patch: exit 1
ps="${ws}/ps-d2"
mkpatch "${ps}/patches/main" 0001-app app.txt app-new
new_target d2 app.txt
run_series "${ps}"
expect_eq "d2: exit status" "${status}" 1
expect_eq "d2: failed_patch" "$(out failed_patch)" 0001-app.patch
expect_eq "d2: scope unset" "$(out scope)" ""

# --- (g) the app patch fails but has an alt/ variant that applies: full scope
ps="${ws}/ps-g"
mkpatch "${ps}/patches/main" 0001-docker docker/Dockerfile docker-new
mkpatch "${ps}/patches/main" 0002-app app.txt app-new
mkpatch "${ps}/patches/main/alt" 0002-app server.txt server-alt
new_target g app.txt
base_count="$(git -C "${target}" rev-list --count HEAD)"
run_series "${ps}"
expect_eq "g: exit status" "${status}" 0
expect_eq "g: scope" "$(out scope)" full
expect_eq "g: applied" "$(out applied)" 2
expect_eq "g: failed_patch" "$(out failed_patch)" ""
expect_eq "g: alt change present" "$(cat "${target}/server.txt")" server-alt
expect_eq "g: main patch not applied" "$(cat "${target}/app.txt")" diverged
expect_eq "g: Docker change present" "$(cat "${target}/docker/Dockerfile")" docker-new
grep -q 'Applied the alt/ variant of 0002-app.patch' "${ws}/log" || fail "g: log does not say the alt variant was applied"
[[ -z "$(git -C "${target}" status --porcelain)" ]] || fail "g: tree not clean"
[[ ! -d "${target}/.git/rebase-apply" ]] || fail "g: git am left a session behind"
expect_eq "g: commits on top of base" "$(git -C "${target}" rev-list --count HEAD)" $((base_count + 2))

# --- (g2) the app patch applies: the alt/ variant is not used
new_target g2
run_series "${ps}"
expect_eq "g2: exit status" "${status}" 0
expect_eq "g2: scope" "$(out scope)" full
expect_eq "g2: applied" "$(out applied)" 2
expect_eq "g2: main patch applied" "$(cat "${target}/app.txt")" app-new
expect_eq "g2: alt change absent" "$(cat "${target}/server.txt")" original
! grep -q 'alt/' "${ws}/log" || fail "g2: log mentions alt/"

# --- (g3) the app patch and its alt/ variant both fail: Docker patches only
new_target g3 app.txt server.txt
run_series "${ps}"
expect_eq "g3: exit status" "${status}" 0
expect_eq "g3: scope" "$(out scope)" docker
expect_eq "g3: failed_patch" "$(out failed_patch)" 0002-app.patch
expect_eq "g3: applied" "$(out applied)" 1
expect_eq "g3: Docker change present" "$(cat "${target}/docker/Dockerfile")" docker-new
expect_eq "g3: server file untouched" "$(cat "${target}/server.txt")" diverged
expect_eq "g3: app file untouched" "$(cat "${target}/app.txt")" diverged
[[ -z "$(git -C "${target}" status --porcelain)" ]] || fail "g3: tree not clean"
[[ ! -d "${target}/.git/rebase-apply" ]] || fail "g3: git am left a session behind"

# --- (g4) a Docker patch fails while an alt/ variant exists for another patch: exit 1 as before
new_target g4 docker/Dockerfile
run_series "${ps}"
expect_eq "g4: exit status" "${status}" 1
expect_eq "g4: failed_patch" "$(out failed_patch)" 0001-docker.patch
expect_eq "g4: scope unset" "$(out scope)" ""
grep -q '::error::Docker patch 0001-docker.patch does not apply' "${ws}/log" || fail "g4: error annotation missing"

# --- (e) series selection from the upstream tree
sidebar=packages/app/src/components/sidebar
# expect_series <name> <series> [-r|-o|<file> ...]: tree = base (v0.20.x layout: resolver present, no sidebar header file or workspaces dir), with -r removing the
# resolver file, -o replacing it by one without the resolver function, and each file added empty.
expect_series() {
  local name="$1" want="$2" f
  shift 2
  new_target "sel-${name}"
  while (($#)); do
    case "$1" in
      -r) git -C "${target}" rm -q "${resolver}" ;;
      -o)
        echo "function somethingElse" >"${target}/${resolver}"
        git -C "${target}" add "${resolver}"
        ;;
      *)
        mkdir -p "$(dirname "${target}/$1")"
        : >"${target}/$1"
        git -C "${target}" add "$1"
        ;;
    esac
    shift
  done
  git -C "${target}" commit -q --allow-empty -m "tree ${name}"
  ps="${ws}/ps-sel-${name}"
  mkdir -p "${ps}/patches/main" "${ps}/patches/pre-0.20.3"
  run_series "${ps}"
  expect_eq "e ${name}: exit status" "${status}" 0
  expect_eq "e ${name}: series" "$(out series)" "patches/${want}"
}
expect_series v0.20.x main
expect_series release-header main "${sidebar}/workspaces-section-header.tsx"
expect_series main-dir main "${sidebar}/workspaces/index.tsx"
expect_series pre-0.20.3 pre-0.20.3 -o
expect_series pre-0.20.3-no-resolver-file pre-0.20.3 -r
expect_series main-dir-and-header main "${sidebar}/workspaces/index.tsx" "${sidebar}/workspaces-section-header.tsx"

# --- (f) Docker patch classification
ps="${ws}/ps-f"
mkpatch "${ps}/patches/main" 0001-app app.txt app-new
mkpatch "${ps}/patches/main" 0002-docker docker/new.txt docker-new
mkpatch "${ps}/patches/main" 0003-docs docs/docker.md docs-new
mkpatch "${ps}/patches/main" 0004-mixed docker/mixed.txt mixed-new other/mixed.txt mixed-new
mkpatch "${ps}/patches/main" 0005-lookalike docker-extra/file.txt lookalike-new
mkpatch "${ps}/patches/main" 0006-other-docs docs/other.md other-new
new_target f app.txt
run_series "${ps}"
expect_eq "f: exit status" "${status}" 0
expect_eq "f: scope" "$(out scope)" docker
expect_eq "f: applied" "$(out applied)" 2
has_file docker/new.txt || fail "f: docker/ patch not applied"
expect_eq "f: docs/docker.md" "$(cat "${target}/docs/docker.md")" docs-new
for f in docker/mixed.txt other/mixed.txt docker-extra/file.txt docs/other.md; do
  ! has_file "${f}" || fail "f: ${f} came from a patch that is not a Docker patch"
done

# --- (h) upstream changed a line near the second patch of a file: git am cannot merge that by itself
lines() { seq 1 20 | sed "$1"; }
git -C "${builder}" checkout -q -b merge-base-tests
lines '' >"${builder}/list.txt"
git -C "${builder}" add -A
git -C "${builder}" commit -q -m list
recorded="$(git -C "${builder}" rev-parse HEAD)"
ps="${ws}/ps-h"
mkdir -p "${ps}/patches/main"
lines 's/^2$/two/' >"${builder}/list.txt"
git -C "${builder}" commit -q -am first
lines 's/^2$/two/;s/^10$/ten/' >"${builder}/list.txt"
git -C "${builder}" commit -q -am second
git -C "${builder}" format-patch -q --no-numbered -o "${ps}/patches/main" HEAD~2
git -C "${builder}" reset -q --hard "${recorded}"

# new_moved_target <name> <sed script>: upstream after the recorded commit, without the builder's
# unreachable objects.
new_moved_target() {
  target="${ws}/$1"
  git clone -q --no-local "${builder}" "${target}"
  lines "$2" >"${target}/list.txt"
  git -C "${target}" commit -q -am "upstream moves on"
}

new_moved_target h1 's/^12$/twelve/'
run_series "${ps}"
expect_eq "h1: without upstream-base the series stops" "${status}" 1
expect_eq "h1: failed_patch" "$(out failed_patch)" 0002-second.patch

echo "${recorded}" >"${ps}/patches/main/upstream-base"
new_moved_target h2 's/^12$/twelve/'
# A relative path, as the workflows pass it.
run_series ../ps-h
expect_eq "h2: exit status" "${status}" 0
expect_eq "h2: scope" "$(out scope)" full
expect_eq "h2: applied" "$(out applied)" 2
expect_eq "h2: merged content" "$(cat "${target}/list.txt")" "$(lines 's/^2$/two/;s/^10$/ten/;s/^12$/twelve/')"
expect_eq "h2: commit subject kept" "$(git -C "${target}" log -1 --format=%s)" second
expect_eq "h2: only the source worktree is left" "$(git -C "${target}" worktree list | wc -l)" 1
first_head="$(git -C "${target}" rev-parse HEAD)"
git -C "${target}" reset -q --hard HEAD~2
sleep 1
run_series ../ps-h
expect_eq "h2: the same input gives the same commit" "$(git -C "${target}" rev-parse HEAD)" "${first_head}"

new_moved_target h3 's/^10$/diez/'
run_series "${ps}"
expect_eq "h3: an overlapping change still stops the series" "${status}" 1
expect_eq "h3: failed_patch" "$(out failed_patch)" 0002-second.patch
[[ -z "$(git -C "${target}" status --porcelain)" ]] || fail "h3: tree not clean"
[[ ! -e "${target}/.git/CHERRY_PICK_HEAD" ]] || fail "h3: cherry-pick left a session behind"

echo 0000000000000000000000000000000000000001 >"${ps}/patches/main/upstream-base"
new_moved_target h4 's/^12$/twelve/'
run_series "${ps}"
expect_eq "h4: an unknown upstream-base merges nothing" "${status}" 1
grep -q 'which this checkout does not have' "${ws}/log" || fail "h4: warning missing"

printf 'apply-series tests passed\n'
