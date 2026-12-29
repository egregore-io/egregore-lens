# AGENTS.md

> Generated from `egregore-docs/lens/technical/style-guide/` — change it there, not here.

Working manual for coding agents in `egregore-lens` (`0.1.18`, paired with Nexus `0.3.7` per `nexus-version-lock.json`).

Never add `Co-Authored-By`, tool, model, or session attribution trailers to git commits.

## Core rule

Lens projects, organizes, and controls Nexus runtime state. Lens must not invent a second runtime.

Truth ladder (move down for presentation, up for truth):

1. Nexus runtime semantics (agents, sessions, PACT, tools, hooks, queues).
2. Nexus durable artifacts (traces, recorded history, events).
3. Lens shell and bridge adapters (`electron/`, `src/runtime/`).
4. Lens persistent product state (`lens.db`, Action Board, layouts).
5. UI projections (React state, Zustand stores, virtual chat rows).

## Core invariants

1. **No competing execution authority.** Nexus owns execution, queues, locks, and delivery.
2. **No current-tab authority.** A turn belongs to the session that started it; switching tabs never moves or steals execution ownership.
3. **Events are facts; caches are shadows.** Display caches never become model context or override recorded facts.
4. **No fake plugins.** Real plugin affordances require real persisted state and manifest wiring.
5. **Build new host features in TypeScript (`src/host/`).** The Python host (`src-tauri/src-python/lens/`) is retiring behind build-time flags in `electron/coreFeatureSwitches.cjs` (all five default to `false`).
6. **No fallback writes after takeover.** Once a TypeScript host switch owns a domain, Python never writes back to legacy files; `core_takeover_marks` (`src/host/coreTakeover.ts`) tracks fingerprints while legacy files stay untouched for rollback.
7. **Keep payloads bounded.** `src/host/pluginStore.ts` enforces `SLICE` (`512 KiB`), `MAX_BYTES` (`16 MiB`), and query limit `1..2000` (default `500`).
8. **Preserve profile snapshots.** Saved profiles are presets; sessions keep applied snapshots.
9. **Stay smooth by design.** Animate only `transform` and `opacity`; attach working indicators to root `data-beat` (`src/ui/design/motion/beat.ts`); signal transitions via `beginMovement` (`src/ui/workbench/routing/panelDragSignals.ts`); avoid open-ended `:has()` (`src/app/styles/hasSelectors.test.ts`).

## Where a change belongs

Ask: "Would a headless Nexus runtime need this to be true?" If yes, it belongs in `egregore-nexus`.

| Change | Owner |
| --- | --- |
| Identity, routing, delivery, queues, PACT, hooks, harness adapters | `egregore-nexus` |
| Windows, menus, GPU recovery, PTY host, Nexus supervision, IPC allow-list, mobile peer | `electron/` |
| Live socket and renderer-callable bridge allow-lists | `electron/bridgeLiveHost.cjs`, `src/host/bridgeLive.ts` |
| Durable product domains (projects, settings, look, discussions, needs-you, files, logs, search) | `src/host/` |
| IPC transport and runtime adapters | `src/runtime/` |
| Workbench layout, panes, tabs, rails, headers, overlays, contracts | `src/ui/workbench/` |
| Chat, composer, comments, settings pages, terminal panes | `src/ui/features/`, `src/ui/terminal/` |
| Design tokens, foundations, primitives, patterns, motion | `src/ui/design/` |
| Built-in plugin UIs (Action Board, projects dashboard, wiki) | `src/ui/extensions/` (via `src/ui/extensions/host.ts`) |
| Bundled plugin manifests and backends | `plugins/` |
| Legacy Python fixes only (retiring) | `src-tauri/src-python/lens/` |
| Static architecture, style, boundary, and release gates | `scripts/` |

## Enforced boundaries

- `electron/preload.cjs`: explicit renderer-to-main IPC allow-list.
- `electron/bridgeLiveHost.cjs`: `ALLOWED_REQUEST_METHODS` and `ALLOWED_CORE_QUERIES`; bridge never holds the operator signing key.
- `scripts/check-runtime-boundary.mjs`: only `src/runtime/` imports `@/lib/ipc` or `@/transport/bridge/*`. Raw helpers are closed-list only (`src/plugin/runtime/backendInvoke.ts` and its test).
- `scripts/check-ui-architecture.mjs`: `src/ui/features/` never imports raw bridge/transport; `src/ui/extensions/` (except `src/ui/extensions/host.ts`) never imports `@/stores`, `@/ui/features`, `@/transport`, or `@/lib/ipc`.
- `scripts/check-plugin-data-boundary.mjs`: in the retiring Python layer, only `src-tauri/src-python/lens/plugin/data/engine.py` owns raw SQLite for plugin data.
- `scripts/generate-plugin-schema.mjs --check`: keeps `src/plugin/schema/generated.ts` aligned with `src/plugin/schema/lens-plugin-manifest.schema.json`.
- `npm run check:tokens`: keeps generated blocks in `src/ui/design/foundations/*.css` aligned with `src/ui/design/tokens/tokenRegistry.ts`.

## Commands

```bash
npm run build                    # case collisions + mentions + tsc + vite + host bundle
npm run check:gates              # all 6 static gates independently
npm run test:ci                  # tsc + vitest + tokens/styles/arch/schema + render + playwright
npm run test:renderer-perf       # renderer perf, rail layout, phone stability gates
node scripts/check-hot-paths.cjs # synchronous hot-path gate
node --test electron/*.test.cjs  # Electron shell tests
./scripts/test-python            # Python plugin and retiring host tests
```

## Working practices

- One concern per branch on GitHub (`<type>/<slug>`, for example `fix/composer-typing`), targeting `nightly`. Never push directly to `main` or `nightly`.
- Never include internal tracker IDs or references in GitHub branch names, pull request titles or descriptions, commit messages, comments, code, or file names (tests for chip rendering may use small synthetic numbers 1–99 only).
- Preserve unrelated dirty worktree changes. Do not commit `dist/`, `target/`, `node_modules/`, `__pycache__/`, `.pytest_cache/`, or local data dirs.
- Never launch dev or test builds against live `LENS_DATA_HOME`, live `NEXUS_HOME`, or port `4100`.
- On shared developer machines, run builds and tests in a container or on a machine of their own.
- Interactive elements ship with a behavior test that fails without the change.
- Keep `AGENTS.md` and `egregore-docs/lens/technical/style-guide/` in sync by editing the style guide first.
- Launch subagents. Output only the modified or requested code block. Do not provide line-by-line explanations, setup guides, introductory, concluding remarks, or markdown commentary unless explicitly asked. Adopt an ultra-concise, high-density communication style.

## Review checklist

- Right repo and layer?
- Nexus stays execution authority (no current-tab ownership, no cache as context truth)?
- `npm run check:gates` green (IPC, runtime, UI, plugin-data, schema boundaries)?
- Behavior test fails without the change?
- `tokens`, `plugin-schema`, and `case-collisions` green where relevant?
- For layout, rail, scroll, or chat-list changes: `npm run test:renderer-perf` and `scripts/check-hot-paths.cjs` green?
