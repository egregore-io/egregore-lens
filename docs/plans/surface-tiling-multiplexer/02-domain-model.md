---
date: 2026-06-05
status: draft
topic: Domain model for tiled regions and surface instances
---

# 02 - Domain Model

## Core Types

```ts
export type RegionId = "left" | "main" | "right" | "bottom";

export type SurfaceKind =
  | "chat"
  | "explorer"
  | "context"
  | "shell"
  | "events"
  | "token-timeline"
  | "tool-detail"
  | "settings"
  | "extension";

export type SurfaceClosePolicy =
  | "locked"
  | "replace-with-empty-chat"
  | "close-leaf"
  | "close-region-if-last";

export type SurfaceInstance = {
  id: string;
  kind: SurfaceKind;
  title: string;
  closePolicy: SurfaceClosePolicy;
  regionAffinity: RegionId;
  sessionId?: string;
  extensionId?: string;
  params?: Record<string, unknown>;
};
```

`SurfaceInstance` is a layout-level reference. It must not contain stream text,
file content, tool output, or feature-private state.

## Tile Tree

```ts
export type TileDirection = "row" | "column";

export type TileLeaf = {
  id: string;
  type: "leaf";
  surfaceId: string;
};

export type TileSplit = {
  id: string;
  type: "split";
  direction: TileDirection;
  children: [TileNode, TileNode];
  sizes: [number, number];
};

export type TileNode = TileLeaf | TileSplit;
```

Rules:

- `sizes` are ratios.
- `sizes[0] + sizes[1]` must normalize to `1`.
- Leaf ids and split ids are layout ids, not PACT ids.
- Surface ids identify mounted surfaces.
- The same live surface should not render in two tile leaves unless the surface
  declares a mirror mode.

## Region Layout

```ts
export type RegionCapabilities = {
  close: boolean;
  collapse: boolean;
  resize: boolean;
  tile: boolean;
};

export type RegionLayout = {
  id: RegionId;
  mode: "open" | "closed" | "collapsed";
  capabilities: RegionCapabilities;
  tree: TileNode | null;
  previousTree?: TileNode | null;
  activeSurfaceId: string | null;
  size: number;
};
```

`main.tree` must never be `null`.

## Workbench Layout State

```ts
export type WorkbenchLayoutState = {
  schemaVersion: 2;
  activeRegionId: RegionId;
  activeSurfaceId: string;
  regions: Record<RegionId, RegionLayout>;
  surfaces: Record<string, SurfaceInstance>;
  floating: FloatingOverlay[];
  maximized: MaximizedSurface | null;
};
```

## Reducer Operations

Implement these as pure functions first:

```ts
findSurfaceRegion(state, surfaceId)
findTilePath(tree, surfaceId)
findLeaf(tree, surfaceId)
splitLeaf(tree, surfaceId, direction, newLeaf, placement)
closeLeaf(tree, surfaceId)
replaceLeaf(tree, oldSurfaceId, newLeaf)
resizeSplit(tree, splitId, sizes)
normalizeSplitSizes(tree)
normalizeTreeAfterClose(tree)
ensureMainInvariant(state)
closeRegionIfEmpty(state, regionId)
restoreRegion(state, regionId)
removeUnreferencedSurfaces(state)
```

## Operation Semantics

### Split

Input:

- source surface id,
- direction,
- new surface,
- placement.

Output:

- new surface id,
- new tile leaf id,
- updated tile tree,
- active surface becomes the new surface unless the command says otherwise.

### Close Surface

Input:

- surface id.

Behavior:

- if surface close policy is `locked`, ignore and return state unchanged,
- if target is root main and policy is `replace-with-empty-chat`, replace with
  empty chat,
- if target has a sibling, collapse the parent split to the sibling,
- if target is final right or bottom leaf, close the region,
- always run `ensureMainInvariant`.

### Close Region

Input:

- region id excluding `main`.

Behavior:

- persist current tree to `previousTree`,
- set `tree` to `null` only for optional regions,
- set mode to `closed`,
- focus nearest available region, preferring `main`.

### Restore Region

Input:

- region id excluding `main`.

Behavior:

- restore `previousTree` if available,
- otherwise create the default tree for that region,
- set mode to `open`,
- focus restored active surface.

## Invariants To Test

- `main` exists after every operation.
- `main.tree` is never `null`.
- `main` contains at least one chat surface.
- `closeRegion("main")` is not part of the public API.
- Closing a leaf never leaves a split with one child.
- Closing a final optional-region leaf closes the region.
- Restoring an optional region restores the previous tree when available.
- Split sizes stay finite and normalized.
- Layout state never contains stream text.
