#!/usr/bin/env bash
# Rebuild the Lens-patched @replit/codemirror-vim-core 0.1.0 tarball from the
# exact upstream release, reproducibly, and check it against provenance.json.
#   build.sh           rebuild into a temp dir and verify; changes nothing
#   build.sh --write   rebuild and (re)write the tarball and provenance.json
# Nothing here runs at install time; the lockfile pins the built tarball.
set -euo pipefail
V="$(cd "$(dirname "$0")" && pwd -P)"
UPSTREAM_SPEC="@replit/codemirror-vim-core@0.1.0"
UPSTREAM_INTEGRITY="sha512-1i6EBKpcNfDKvTmTh6N6g9lL6udD5t+uFNh4JCqozRnVlvUGOps7h/QzS2ne4zcvPUjvApKpmcP7Grc3fNbZiQ=="
PATCH="$V/vim-core-0.1.0-system-registers.patch"
OUT_NAME="replit-codemirror-vim-core-0.1.0-lens.tgz"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
(cd "$work" && npm pack "$UPSTREAM_SPEC" --silent >/dev/null)
up="$work/replit-codemirror-vim-core-0.1.0.tgz"
got="sha512-$(openssl dgst -sha512 -binary "$up" | base64 -w0)"
[[ "$got" == "$UPSTREAM_INTEGRITY" ]] || { echo "build.sh: upstream integrity mismatch: $got" >&2; exit 3; }
mkdir "$work/src" && tar -xzf "$up" -C "$work/src"
grep -q "^MIT License" "$work/src/package/LICENSE" || { echo "build.sh: MIT notice missing" >&2; exit 3; }
upvim="$(sha256sum "$work/src/package/vim.js" | cut -d' ' -f1)"
(cd "$work/src/package" && patch -p1 --dry-run --silent < "$PATCH" && patch -p1 --silent < "$PATCH" && patch -p1 -R --dry-run --silent < "$PATCH")
grep -q "navigator.clipboard" "$work/src/package/vim.js" && { echo "build.sh: a clipboard call remains" >&2; exit 3; }
outvim="$(sha256sum "$work/src/package/vim.js" | cut -d' ' -f1)"
(cd "$work/src/package" && npm pack --silent --pack-destination "$work" >/dev/null)
mv "$work/replit-codemirror-vim-core-0.1.0.tgz" "$work/$OUT_NAME"
outint="sha512-$(openssl dgst -sha512 -binary "$work/$OUT_NAME" | base64 -w0)"
patchsha="$(sha256sum "$PATCH" | cut -d' ' -f1)"
json=$(printf '{\n  "upstream": { "spec": "%s", "tarball": "https://registry.npmjs.org/@replit/codemirror-vim-core/-/codemirror-vim-core-0.1.0.tgz", "integrity": "%s", "vimJsSha256": "%s", "license": "MIT" },\n  "patch": { "file": "vim-core-0.1.0-system-registers.patch", "sha256": "%s" },\n  "output": { "tarball": "%s", "integrity": "%s", "vimJsSha256": "%s" }\n}\n' \
  "$UPSTREAM_SPEC" "$UPSTREAM_INTEGRITY" "$upvim" "$patchsha" "$OUT_NAME" "$outint" "$outvim")
if [[ "${1:-}" == "--write" ]]; then
  cp "$work/$OUT_NAME" "$V/$OUT_NAME"; printf '%s' "$json" > "$V/provenance.json"
  echo "build.sh: wrote $OUT_NAME ($outint), vim.js $outvim"
else
  printf '%s' "$json" | cmp -s - "$V/provenance.json" || { echo "build.sh: rebuild differs from provenance.json" >&2; exit 4; }
  cmp -s "$work/$OUT_NAME" "$V/$OUT_NAME" || { echo "build.sh: rebuilt tarball differs from the committed one" >&2; exit 4; }
  echo "build.sh: reproducible: $OUT_NAME $outint, vim.js $outvim"
fi
