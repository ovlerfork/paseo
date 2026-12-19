#!/usr/bin/env bash
# Checks the server patch that the Docker-only fallback applies: every series has it, and the
# cur and main project group storage patches still add the same schema line.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
line='groupName: z.string().nullable().optional(),'

for series in cur main pre-0.20.3; do
  patch="$(printf '%s\n' "${root}/patches/${series}/docker-only/"*.patch)"
  [[ -f "${patch}" && "$(wc -l <<<"${patch}")" -eq 1 ]] || {
    printf '%s needs exactly one docker-only patch\n' "${series}" >&2
    exit 1
  }
  grep -Fq "+  ${line}" "${patch}" || {
    printf '%s docker-only patch does not add the group name schema line\n' "${series}" >&2
    exit 1
  }
done

for series in cur main; do
  grep -Fq "+  ${line}" "${root}/patches/${series}"/0014-*.patch || {
    printf '%s project group storage patch no longer adds the line the docker-only patch adds\n' "${series}" >&2
    exit 1
  }
done

printf 'docker-only patch tests passed\n'
