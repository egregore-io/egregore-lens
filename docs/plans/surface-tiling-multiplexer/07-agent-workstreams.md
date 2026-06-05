---
date: 2026-06-05
status: draft
topic: Parallel agent workstreams for the tiling multiplexer
---

# 07 - Agent Workstreams

## Coordination

Agent A lands first. Agents B, C, D, G, and H can work after Agent A has stable
types. Agents E and F integrate features after the port, renderer, and registry
contracts exist.

No agent should edit another agent's owner files except for declared shared
contracts.

## Agent A - Protocol And Reducer

Owner files:

```text
src/ui/workbench/protocol/*
src/ui/workbench/protocol/__tests__/layoutReducer.test.ts
```

Tasks:

- [ ] Define core types.
- [ ] Implement pure reducer operations.
- [ ] Implement invariant enforcement.
- [ ] Add reducer tests for close, split, restore, maximize, and main safety.

Gate:

- reducer tests pass,
- no React imports.

## Agent B - LayoutPort And Store

Owner files:

```text
src/ports/layout/*
src/stores/workbench/layout/*
```

Tasks:

- [ ] Add `LayoutPort`.
- [ ] Add store/provider.
- [ ] Add persistence.
- [ ] Add legacy migration.
- [ ] Add drag persistence debounce.

Gate:

- reload restores v1 tiling layout,
- old slot state migrates.

## Agent C - Renderer

Owner files:

```text
src/ui/workbench/layout/*
src/ui/workbench/chrome/WorkbenchShell.tsx
```

Tasks:

- [ ] Render recursive tile trees.
- [ ] Add tile chrome.
- [ ] Add split handles.
- [ ] Add region frames.
- [ ] Add maximize layer.

Gate:

- mock layout visually closes and fills,
- no feature imports.

## Agent D - Surface Registry

Owner files:

```text
src/ui/workbench/surfaces/*
src/ui/workbench/views/register.ts
```

Tasks:

- [ ] Add contribution registry.
- [ ] Add resolver.
- [ ] Register native Lens surfaces.
- [ ] Add extension registration path.

Gate:

- Chat, Explorer, Context, shell, and events render from `SurfaceInstance`.

## Agent E - Chat Integration

Owner files:

```text
src/ui/features/chat/*
src/ports/chat/*
src/stores/session/sessions/runtime/*
```

Tasks:

- [ ] Bind chat surface to session or draft id.
- [ ] Add split chat commands.
- [ ] Keep stream state outside layout.
- [ ] Validate multiple chats.

Gate:

- two chats render independently,
- streaming in one chat does not reorder another.

## Agent F - Explorer, Context, Bottom Integration

Owner files:

```text
src/ui/features/explorer/*
src/ui/features/context-explorer/*
src/stores/workbench/explorer/*
src/ui/features/bottom-dock/*
```

Tasks:

- [ ] Make Explorer one surface.
- [ ] Keep file tree inside Explorer.
- [ ] Make Context one surface.
- [ ] Make bottom dock surfaces registry-based.

Gate:

- Explorer and Context tile and close correctly,
- file tree remains scrollable and attached.

## Agent G - Floating And Native

Owner files:

```text
src/ports/windows/*
src/stores/workbench/windows/*
src/ui/workbench/layout/FloatingWindowLayer.tsx
src/ui/workbench/chrome/NativePaneWindow.tsx
electron/main.cjs
electron/preload.cjs
src/types/electron.d.ts
```

Tasks:

- [ ] Add floating surface overlay command.
- [ ] Add native surface window command.
- [ ] Keep compatibility for old floating callers.
- [ ] Wire dock back through `LayoutPort`.

Gate:

- floating and native windows do not become layout truth.

## Agent H - Validation And Deletion

Owner files:

```text
scripts/check-ui-architecture.mjs
scripts/check-ui-styles.mjs
internal/debug-screenshots/*
docs/plans/surface-tiling-multiplexer/*
```

Tasks:

- [ ] Add architecture checks.
- [ ] Add browser smoke probes.
- [ ] Add screenshot capture checklist.
- [ ] Track deletion gates.

Gate:

- build, architecture checks, reducer tests, and browser smoke pass.
