#!/usr/bin/env bash

# Whether a mod is named in a list separated by commas and/or whitespace.
mod_publish_is_named() {
  local agent="$1"
  local mods="$2"
  local name
  for name in ${mods//,/ }; do
    if [[ "${name}" == "${agent}" ]]; then
      return 0
    fi
  done
  return 1
}

# Prints "true" when the mod image should be built, "false" when it is skipped.
#   event_name:  github.event_name (schedule or workflow_dispatch)
#   agent:       the mod name
#   mods:        the dispatch input; names (comma or space separated) of the only mods to build; empty = none named
#   skip_exists: "true" when the image tag that marks this mod version as published already exists
# A scheduled run, or a dispatch that names no mods, builds only what is not published yet.
# A dispatch that names mods builds exactly those, even if published, and skips every other mod.
mod_publish_should_build() {
  local event_name="$1"
  local agent="$2"
  local mods="$3"
  local skip_exists="$4"

  if [[ "${event_name}" != "schedule" && -n "${mods//[[:space:],]/}" ]]; then
    if mod_publish_is_named "${agent}" "${mods}"; then
      echo true
    else
      echo false
    fi
  elif [[ "${skip_exists}" == "true" ]]; then
    echo false
  else
    echo true
  fi
}
