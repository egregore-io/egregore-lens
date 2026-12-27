#!/usr/bin/env bash
# Bump the version, build the AppImage, and point lens-latest at it.
#
#   scripts/release-latest.sh          # patch bump (default)
#   scripts/release-latest.sh minor    # or: major | patch
#
# Steps: version bump -> commit "vX.Y.Z" -> core security suites -> npm run build
# -> npm run electron:appimage -> verify the same source -> lens-latest symlink.
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ ${LENS_TRIAL_BUILD:-} == 1 ]]; then
  echo "Trial builds cannot be published." >&2
  exit 1
fi

LEVEL="${1:-patch}"
case "$LEVEL" in
  patch|minor|major) ;;
  *) echo "usage: $0 [patch|minor|major]" >&2; exit 2 ;;
esac

if [[ -n $(git status --porcelain) ]]; then
  echo "Lens release requires a clean checkout." >&2
  exit 1
fi

VERSION="$(npm version "$LEVEL" --no-git-tag-version | tr -d v)"
echo "==> version $VERSION"

git add package.json package-lock.json
git commit -q -m "v$VERSION"

release_check=$(mktemp -d)
trap 'rm -rf -- "$release_check"' EXIT
receipt=$release_check/security.json
echo "==> Lens release security gate"
node scripts/check-release-security.mjs --receipt "$receipt"

npm run test:history-gate

echo "==> npm run build"
npm run build

echo "==> npm run electron:appimage"
npm run electron:appimage
node scripts/check-release-security.mjs --verify-receipt "$receipt"

APPIMAGE="dist-electron/Egregore_Lens-$VERSION-prealpha-linux-x86_64.AppImage"
if [[ ! -f "$APPIMAGE" ]]; then
  echo "expected AppImage not found: $APPIMAGE" >&2
  exit 1
fi

ln -sfn "$APPIMAGE" lens-latest
echo "==> lens-latest -> $APPIMAGE"
