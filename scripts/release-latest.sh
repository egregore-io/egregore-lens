#!/usr/bin/env bash
# Bump the version, build the AppImage, and point lens-latest at it.
#
#   scripts/release-latest.sh          # patch bump (default)
#   scripts/release-latest.sh minor    # or: major | patch
#
# Steps: core security suites -> version bump -> commit "vX.Y.Z" -> npm run build (tsc + vite)
# -> npm run electron:appimage -> lens-latest symlink. Fails loud at the
# first broken step; nothing is committed unless the bump succeeded.
set -euo pipefail

cd "$(dirname "$0")/.."

LEVEL="${1:-patch}"
case "$LEVEL" in
  patch|minor|major) ;;
  *) echo "usage: $0 [patch|minor|major]" >&2; exit 2 ;;
esac

if ! git diff --quiet package.json; then
  echo "package.json has uncommitted changes — commit or stash first." >&2
  exit 1
fi

echo "==> Lens release security gate"
node scripts/check-release-security.mjs

VERSION="$(npm version "$LEVEL" --no-git-tag-version | tr -d v)"
echo "==> version $VERSION"

git add package.json
git commit -q -m "v$VERSION"

echo "==> npm run build"
npm run build

echo "==> npm run electron:appimage"
npm run electron:appimage

APPIMAGE="dist-electron/Egregore_Lens-$VERSION-prealpha-linux-x86_64.AppImage"
if [[ ! -f "$APPIMAGE" ]]; then
  echo "expected AppImage not found: $APPIMAGE" >&2
  exit 1
fi

ln -sfn "$APPIMAGE" lens-latest
echo "==> lens-latest -> $APPIMAGE"
