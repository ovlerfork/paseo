#!/usr/bin/env bash
# Checks the server patch that the Docker-only fallback applies: every series has it, and the
# main project group storage patch still adds the same schema line.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
line='groupName: z.string().nullable().optional(),'

for series in main pre-0.20.3; do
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

grep -Fq "+  ${line}" "${root}"/patches/main/0014-*.patch || {
  printf 'the project group storage patch no longer adds the line the docker-only patch adds\n' >&2
  exit 1
}

printf 'docker-only patch tests passed\n'
