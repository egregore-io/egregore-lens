---
date: 2026-06-05
status: implemented
topic: Mapping of prototype contract behaviors to their app equivalents
prototype: prototypes/window-multiplexing-prototype.html
---

# Prototype → App Equivalents

Each behavior from the prototype contract (`00-index.md` "Prototype Contract")
mapped to its implemented app equivalent and the test that proves it.

| Prototype behavior | App equivalent | Proof |
| --- | --- | --- |
| one `main` region exists forever | `defaultRegionLayout("main")` always present; `WorkbenchLayoutState.regions.main` is non-optional | reducer test "default layout satisfies the main invariant" |
| `main` cannot be closed | no `closeRegion("main")` overload (`LayoutPort` uses `OptionalRegionId`); arch check forbids `closeRegion("main")` | type system + `check-ui-architecture` |
| secondary main tiles can close | secondary chats get `close-leaf` policy; `closeSurface` collapses | reducer test "closing a secondary main tile collapses to the surviving sibling" |
| closing any closable tile collapses its parent split | `closeLeaf()` replaces the parent split with the surviving sibling | reducer tests (secondary close, context close, bottom close) |
| the surviving sibling fills the available space | `closeLeaf` returns the sibling subtree directly | "sibling (root) fills main" assertion |
| the right pane can tile Explorer and Context | `createDefaultLayout` builds a `right` column split of explorer+context | "default right region tiles Explorer and Context" |
| Explorer owns file preview, tabs, status, filter, tree | Explorer is one `SurfaceInstance` (kind `explorer`) rendered by the existing `ExplorerSurface` via the surface→pane bridge | `surfacePaneBridge` + registry test |
| the file tree is inside Explorer, not a global pane | no `explorer-tree`/`file-tree` surface kind exists; tree stays inside the Explorer component | `SurfaceKind` union (no tree kind) |
| bottom dock is a drawer-like tileable region | `regions.bottom` is an optional tileable region; `restoreRegion("bottom")` builds a default shell tree | "opening a closed bottom region creates a default tree; splitting + closing collapses" |
| floating panes are separate from tiled layout | `FloatingOverlay[]` lives in `state.floating`, never in `RegionLayout.tree`; `removeUnreferencedSurfaces` honors floating refs | type model + GC test |
| native windows are containers, not layout truth | native windows handled by `WindowPort` (compat); `LayoutPort` owns structural tiling | architecture isolation markers |
| split / resize | `splitSurface`, `resizeSplit` (ratios, normalized) | "split main creates two leaves", "resizeSplit updates only the targeted split and normalizes" |
| restore region | `restoreRegion` returns `previousTree` | "closeRegion preserves the tree and restoreRegion brings it back" |
| maximize / restore | `maximizeSurface` snapshots region; `restoreMaximizedSurface` restores + GCs | "maximize snapshots the region and restore clears it", orphan-GC test |

## Browser smoke

The behaviors above are proven at the reducer/unit level (37 passing tests) and
the production build integrates them (`npm run build`). The interactive browser
smoke matrix (`08-validation-matrix.md`, widths 1440/1280/1024/768) is driven
through the flag-gated tiled path at `/?tiling=1` by
`tests/smoke/tiling-smoke.spec.ts`. Layout operations (split/close/fill/resize/
maximize) are pure client-side `LayoutPort` commands and do not require the
Python backend, so the smoke can run against `npm run dev` alone.
