# @replit/codemirror-vim-core 0.1.0, Lens-patched (review candidate)

Upstream: `@replit/codemirror-vim-core@0.1.0` (MIT, see `LICENSE.upstream`), the core used by
`@replit/codemirror-vim@6.4.0`. The exact upstream tarball, its integrity, the patch and the
output hashes are in `provenance.json`.

The patch (`vim-core-0.1.0-system-registers.patch`) refuses the system clipboard registers
`"+` and `"*` on every route before any effect, and removes vim's two `navigator.clipboard`
calls. That covers keys, mappings, macros, dot-repeat, `:normal`, Visual and block Visual,
search, the `:` prompt, Ex `:yank`/`:put`/`:delete`, insert Ctrl-R and the register API.
A refused command changes no text, register, cursor, selection, search, history, undo or
repeat state, and shows a message. The one documented exception is a directly entered Ex
line: like any entered line, it is kept in the `:` command-line history (and entering
Ex from Visual leaves Visual). A register-prefixed `:` prompt keeps nothing.

- `build.sh` rebuilds the patched tarball from the integrity-checked upstream release and
  checks that it matches the committed `replit-codemirror-vim-core-0.1.0-lens.tgz` and
  `provenance.json` byte for byte. `build.sh --write` regenerates them.
- Install: `package.json` `overrides` points the adapter's core at the committed tarball, and
  the lockfile pins its integrity. This added core package declares no install scripts (a
  claim about this package only, not the whole dependency tree). Only `npm ci` against
  `package-lock.json` applies the override; pnpm ignores npm `overrides`.
- `node vendor/codemirror-vim-core/verify.mjs [root]` (Node only, so it works on Linux, macOS
  and Windows) checks an installed tree: the lockfile pin, an npm install, the adapter
  resolving to the patched `vim.js` (and not the stock one), one copy each of the core,
  `@codemirror/state` and `@codemirror/view`, and no install scripts in the core package.
- Tests: `npx vitest run --config vendor/codemirror-vim-core/vitest.config.ts`.

Status: a packaging candidate on a review branch only. Vim is not wired into the editor and no
setting exists. It is not for main until it is reviewed.
