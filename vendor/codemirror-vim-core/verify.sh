#!/usr/bin/env bash
# Verify an installed tree uses exactly the Lens-patched vim core:
#   verify.sh [project-root]   (default: the repository this file is in)
# Checks the lockfile pin, the installed vim.js hash, that the real
# @replit/codemirror-vim adapter resolves to it, one copy of the core, state and
# view, and that the core declares no install-time scripts.
set -euo pipefail
V="$(cd "$(dirname "$0")" && pwd -P)"
P="$(cd "${1:-$V/../..}" && pwd -P)"
prov() { node -p "require('$V/provenance.json').$1"; }
lockint="$(node -p "require('$P/package-lock.json').packages['node_modules/@replit/codemirror-vim-core'].integrity")"
[[ "$lockint" == "$(prov output.integrity)" ]] || { echo "verify.sh: lockfile pins $lockint, not the built tarball" >&2; exit 4; }
core="$P/node_modules/@replit/codemirror-vim-core"
sha="$(sha256sum "$core/vim.js" | cut -d' ' -f1)"
[[ "$sha" == "$(prov output.vimJsSha256)" ]] || { echo "verify.sh: installed vim.js is $sha (stock is $(prov upstream.vimJsSha256))" >&2; exit 4; }
resolved="$(cd "$P/node_modules/@replit/codemirror-vim" && node --input-type=module -e "console.log(new URL(import.meta.resolve('@replit/codemirror-vim-core')).pathname)")"
[[ "$(realpath "$resolved")" == "$(realpath "$core/vim.js")" ]] || { echo "verify.sh: the adapter resolves $resolved" >&2; exit 4; }
for name in @replit/codemirror-vim-core @codemirror/state @codemirror/view; do
  n="$(find "$P/node_modules" -name package.json -path "*/${name}/package.json" -not -path "*/test/*" | wc -l)"
  [[ "$n" == 1 ]] || { echo "verify.sh: $n copies of $name" >&2; exit 4; }
done
node -e "const s=require('$core/package.json').scripts||{};for(const k of ['preinstall','install','postinstall','prepare'])if(s[k]){console.error('verify.sh: install script '+k);process.exit(4)}"
echo "verify.sh: OK, patched core $sha, adapter -> $resolved, lockfile $lockint"
