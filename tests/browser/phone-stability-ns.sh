#!/bin/sh
# run a phone gate (phone-stability.mjs, or the script named as argument) in a private user, network and mount
# namespace: loopback only, a fresh HOME/NEXUS_HOME, nothing from ~/.nexus.
# tc netem on that loopback is how the gate drops and slows real packets.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
# Browsers stay where Playwright installed them for the real HOME.
PLAYWRIGHT_BROWSERS_PATH=${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}
export PLAYWRIGHT_BROWSERS_PATH
exec unshare --user --map-root-user --net --mount sh -c '
  set -eu
  ip link set lo up
  home=$(mktemp -d "${TMPDIR:-/tmp}/lens-phone-stability-home.XXXXXX")
  trap "rm -rf \"$home\"" EXIT INT TERM
  export HOME="$home" NEXUS_HOME="$home/.nexus" XDG_CONFIG_HOME="$home/.config" \
    XDG_CACHE_HOME="$home/.cache" XDG_STATE_HOME="$home/.local/state"
  node "$1/$2"
' sh "$here" "${1:-phone-stability.mjs}"
