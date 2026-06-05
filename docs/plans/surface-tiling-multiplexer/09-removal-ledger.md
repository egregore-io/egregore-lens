---
date: 2026-06-05
status: draft
topic: Removal ledger for the tiling multiplexer
---

# 09 - Removal Ledger

## Remove After Replacement Gates

| Delete target | Replacement owner | Gate |
| --- | --- | --- |
| `WindowPort.slots` as primary layout truth | `LayoutPort.state.regions` | app renders from v1 tiling layout and reload restores |
| workbench slot-array close and order behavior | tile reducer | close, split, fill, and restore smoke tests pass |
| feature-owned splitters | `TiledRegion` and `SplitHandle` | main, right, and bottom split resizing pass |
| generic renderer knowledge of Explorer or Context | surface registry and resolver | Explorer and Context resolve from `SurfaceInstance` |
| chrome-owned region close behavior | `LayoutPort.closeRegion` and `restoreRegion` | left, right, and bottom close/restore pass |
| structural `floatPane` behavior | floating overlay API and `LayoutPort` docking | floating close and dock smoke tests pass |
| pane-only native popout path | native surface window API | native surface window opens and old callers migrate |
| experimental CSS/layout fixes from pre-migration work | foundation tokens and layout components | visual smoke tests pass |

## Keep Temporarily

- existing floating pane API while old callers remain,
- existing native pane window API while native surface windows land,
- existing pane contribution registry while it maps to surface contributions,
- Explorer internal preview/tree split state,
- chat transcript virtualization and session runtime.

## Do Not Delete

- retained Codex chat surface implementation,
- Explorer file tree behavior,
- Context Explorer behavior,
- theme tokens,
- extension contribution entry points.

## Final Nuke Gate

- `main` cannot close,
- `main` always has a chat surface,
- right and bottom regions tile and restore,
- Explorer file tree remains inside Explorer,
- floating overlays are not structural layout,
- native windows are containers,
- build passes,
- architecture checks pass,
- browser smoke passes.
