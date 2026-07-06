# Branching and builds — start here

`main` is the integration branch. As of `957c235` it is **certified**: `tsc --noEmit`
clean, the full vitest suite green (1249 tests / 237 files), and the Electron
prealpha bundle builds, launches, and renders end-to-end. Branch from `main`;
land back onto `main` through your gate owner.

## Start a lane

```bash
git fetch egregore-io
git switch -c <you>/<topic> egregore-io/main
```

- One lane per topic; lowercase-hyphenated names (`liv/brief-track-a`).
- Prefer a worktree over switching the shared checkout:
  `git worktree add ../lens-<topic> <you>/<topic>` — and remove it when the
  lane lands (`git worktree remove ../lens-<topic>`). Removing a worktree
  never deletes the branch.
- Never commit through the shared checkout at `~/Projects/egregore-lens`
  without checking `git status` first — other writers keep WIP there.
  Commit ONLY your own files.

## Before you hand off (the gate baseline)

```bash
npx tsc --noEmit          # must be clean
npx vitest run            # must be green — 1249 tests as of 957c235
npm run check:ui-styles && npm run check:ui-architecture
```

The full CI equivalent is `npm run test:ci`. A lane that lowers the baseline
does not merge.

**Commit complete units.** The blank-screen prealpha and the four fix-up
commits under `957c235` all trace to one cause: commits that depended on
files left uncommitted in the shared checkout. If your change needs a new
file, the commit that uses it includes it.

## Dev run

```bash
npm run electron:dev                 # vite + electron, dev logging
npm run tauri:dev                    # tauri variant
```

Useful env: `LENS_DEV_PORT`, `LENS_DATA_HOME` (isolate your data),
`LENS_REMOTE_DEBUG_PORT` (CDP for driving the app),
`LENS_ENABLE_AUXILIARIES=1`.

## Stable build (packaged)

```bash
npm run electron:prealpha
# → dist-electron/egregore-lens-electron-prealpha-linux-x64/
./dist-electron/egregore-lens-electron-prealpha-linux-x64/run-egregore-lens
```

- Self-contained Electron dir; the launcher finds the repo `.venv` at
  `../../.venv` — set `LENS_PYTHON` or `VIRTUAL_ENV` if you move the bundle.
- Dev flavor: sourcemaps + unminified + data/interaction/renderer logging
  compiled in. `build-manifest.json` inside records version and flags.
- `vite.config.ts` must keep `base: "./"` — absolute asset paths render a
  blank window under `file://`. If you see a blank screen, check the built
  `dist/index.html` asset paths first.

## Where things live

- Design system tokens/rules: `DESIGN.md`, `src/ui/design/`
- Architecture: `docs/architecture.md`; contracts: `docs/contracts/`
- Wireframes and specs (untracked by convention): `internal/design/`
- Coordination: the nexus bus; gate owners review before merge.
