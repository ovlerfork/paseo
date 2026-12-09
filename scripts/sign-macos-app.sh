#!/usr/bin/env bash
# Sign a macOS app bundle ad hoc with rcodesign, then check that every Mach-O
# file in it carries an ad-hoc signature without the hardened runtime or a team.
set -euo pipefail

app="${1:?usage: sign-macos-app.sh <path/to/App.app>}"

rcodesign sign "${app}"

checked=0
while IFS= read -r -d '' file; do
  if ! file -b "${file}" | grep -q '^Mach-O'; then
    continue
  fi
  info="$(rcodesign print-signature-info "${file}")"
  flags="$(grep -E '^[[:space:]-]*flags: ' <<<"${info}" || true)"
  if [[ -z "${flags}" ]] \
    || grep -qv 'ADHOC' <<<"${flags}" \
    || grep -q 'RUNTIME' <<<"${flags}" \
    || grep -q 'team_name:' <<<"${info}"; then
    printf 'Unexpected signature on %s:\n%s\n' "${file#"${app}/"}" "${info}" >&2
    exit 1
  fi
  checked=$((checked + 1))
done < <(find "${app}" -type f -print0)

if [[ "${checked}" -eq 0 ]]; then
  printf 'No Mach-O files found in %s\n' "${app}" >&2
  exit 1
fi
printf 'Signed %d Mach-O file(s) ad hoc in %s\n' "${checked}" "${app}"
