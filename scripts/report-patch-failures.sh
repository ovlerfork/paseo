#!/usr/bin/env bash
# Tell the owner which patches do not apply to upstream, in one open issue of this repository.
# A run that Upstream Sync starts belongs to github-actions[bot], so GitHub tells nobody that it
# failed. The issue is opened, or commented on when other patches fail than it names, with a
# mention of the owner; it is closed when every tree applies in full.
#
# Usage: report-patch-failures.sh <results-dir> <result of the apply jobs>
#
# Each file named failure under <results-dir> holds one line per tree that the full series does not apply to:
# "<tree>|<upstream commit>|<patch>". Needs GH_TOKEN and GH_REPO for gh, MENTION (the login to
# tell) and RUN_URL.
set -euo pipefail

results="${1:?usage: report-patch-failures.sh <results-dir> <result>}"
apply_result="${2:?usage: report-patch-failures.sh <results-dir> <result>}"
title="补丁打不上上游"

# download-artifact gives each artifact its own directory, but not when only one matches.
mkdir -p "${results}"
mapfile -t files < <(find "${results}" -type f -name failure | LC_ALL=C sort)

number="$(gh issue list --state open --limit 100 --json number,title \
  --jq "[.[] | select(.title == \"${title}\")][0].number // empty")"

if ((${#files[@]} == 0)); then
  # A run that failed without naming a patch says nothing about the series.
  if [[ -n "${number}" && "${apply_result}" == success ]]; then
    gh issue close "${number}" --comment "补丁系列已经能完整打上：${RUN_URL}"
  fi
  exit 0
fi

patches="$(cut -d'|' -f3 "${files[@]}" | LC_ALL=C sort -u)"
# The patches the issue already tells about, so that a new run with the same ones stays quiet.
marker="<!-- failed: $(tr '\n' ' ' <<<"${patches}")-->"
body="@${MENTION} 下面的补丁打不上上游。从这些上游版本暂时构建不出带全部补丁的镜像和客户端，:dev、:prerelease 这类标签也不会换成缺补丁的镜像：

$(awk -F'|' '{ printf "- %s（`%s`）：`%s`\n", $1, substr($2, 1, 9), $3 }' "${files[@]}")

运行记录：${RUN_URL}

${marker}"

if [[ -z "${number}" ]]; then
  gh issue create --title "${title}" --body "${body}"
  exit 0
fi

if [[ "$(gh issue view "${number}" --json body --jq .body)" != *"${marker}"* ]]; then
  # An edit notifies nobody; the comment does.
  gh issue comment "${number}" --body "@${MENTION} 打不上的补丁变了：$(tr '\n' ' ' <<<"${patches}")
${RUN_URL}"
fi
gh issue edit "${number}" --body "${body}"
