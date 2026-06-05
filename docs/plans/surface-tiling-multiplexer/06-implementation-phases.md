---
date: 2026-06-05
status: draft
topic: Phased implementation plan for the tiling multiplexer
---

# 06 - Implementation Phases

## Phase 0 - Baseline And Guardrails

Tasks:

- [ ] Record current workbench layout owners.
- [ ] Record current `WindowPort` slot and floating callers.
- [ ] Record current Explorer, Context, bottom dock, and chat mount paths.
- [ ] Add architecture check stubs for forbidden imports and feature-owned
      splitters.
- [ ] Keep the prototype screenshots as reference artifacts.

Exit gate:

- current behavior is documented,
- no implementation begins without owner files listed.

## Phase 1 - Protocol And Reducer

Tasks:

- [ ] Add surface, tile, region, layout, floating, and maximize types.
- [ ] Add pure reducer operations.
- [ ] Add invariant enforcement.
- [ ] Add reducer unit tests.

Exit gate:

- reducer tests pass,
- `main` invariant cannot fail in tests,
- `closeRegion("main")` is not exposed.

## Phase 2 - LayoutPort And Persistence

Tasks:

- [ ] Add `LayoutPort`.
- [ ] Add layout store/provider.
- [ ] Add default layout.
- [ ] Add v1 persistence key for tiling layout.
- [ ] Add migration from old slot state.
- [ ] Add low-frequency persistence for drag updates.

Exit gate:

- reload restores layout,
- old state migrates into new state,
- layout persistence contains no stream text or file content.

## Phase 3 - Generic Renderer

Tasks:

- [ ] Add `TiledRegion`.
- [ ] Add `TileFrame`.
- [ ] Add `SplitHandle`.
- [ ] Add `RegionFrame`.
- [ ] Add `MaximizedSurfaceLayer`.
- [ ] Wire renderer to mocked `LayoutPort`.
- [ ] Add smoke test hooks.

Exit gate:

- mock layout renders main/right/bottom,
- close leaf fills sibling,
- split drag changes only active split,
- no feature components are imported by generic renderer.

## Phase 4 - Surface Registry

Tasks:

- [ ] Add surface contribution registry.
- [ ] Add surface resolver.
- [ ] Register Chat, Explorer, Context, shell, events, token timeline.
- [ ] Add extension registration path.
- [ ] Replace pane-list mounting with surface resolution where possible.

Exit gate:

- native surfaces render from `SurfaceInstance`,
- extension surface can target main, right, or bottom,
- generic renderer does not import feature components.

## Phase 5 - Feature Integration

Tasks:

- [ ] Convert chat tiles to surface instances.
- [ ] Keep one retained chat surface implementation.
- [ ] Keep chat streaming/session runtime outside layout state.
- [ ] Convert Explorer to a right-pane surface.
- [ ] Keep file tree inside Explorer.
- [ ] Convert Context to a right-pane surface.
- [ ] Convert bottom dock surfaces to registry surfaces.

Exit gate:

- two chat surfaces can render at once,
- right pane tiles Explorer and Context,
- bottom dock tiles shell/events,
- file tree remains attached to Explorer.

## Phase 6 - Floating, Native, Maximize

Tasks:

- [ ] Add floating surface overlay API.
- [ ] Keep old floating API as compatibility.
- [ ] Add native surface window API.
- [ ] Implement maximize and restore.
- [ ] Validate maximize respects left rail boundary.
- [ ] Validate right header behavior in maximize mode.

Exit gate:

- floating close does not mutate tiled layout,
- native surface window opens,
- maximized right surface occupies correct bounds,
- restore returns previous layout.

## Phase 7 - Deletion And Hardening

Tasks:

- [ ] Delete slot-array primary layout behavior.
- [ ] Delete feature-owned splitters.
- [ ] Delete generic renderer feature assumptions.
- [ ] Delete obsolete floating structural path.
- [ ] Delete stale CSS and hardcoded values introduced during experiments.
- [ ] Run browser smoke matrix.
- [ ] Run build and architecture checks.

Exit gate:

- all validation matrix items pass,
- removal ledger is complete,
- prototype behavior has app equivalents,
- old behavior is deleted or isolated as named compatibility.
