---
date: 2026-06-05
status: draft
topic: LayoutPort and state ownership for the tiling multiplexer
---

# 03 - LayoutPort

## Ownership

`LayoutPort` is the only owner of structural tiled layout. It owns region state,
tile trees, surface placement, split ratios, active surface, region mode,
maximize mode, and layout persistence.

`WindowPort` remains responsible for floating overlays and native OS windows
until those APIs are split cleanly. It must not remain the owner of structural
tiling.

## Public API

```ts
export type LayoutPort = {
  readonly state: WorkbenchLayoutState;

  focusSurface(surfaceId: string): void;

  openSurface(input: SurfaceOpenInput): string;
  splitSurface(
    sourceSurfaceId: string,
    direction: TileDirection,
    newSurface: SurfaceOpenInput,
    placement?: "before" | "after",
  ): string;
  closeSurface(surfaceId: string): void;
  moveSurface(
    surfaceId: string,
    targetRegion: Exclude<RegionId, "left">,
    targetTileId?: string,
  ): void;

  resizeSplit(splitId: string, sizes: [number, number]): void;

  maximizeSurface(surfaceId: string): void;
  restoreMaximizedSurface(): void;

  openRegion(regionId: Exclude<RegionId, "main">): void;
  closeRegion(regionId: Exclude<RegionId, "main">): void;
  collapseRegion(regionId: Exclude<RegionId, "main">): void;
  restoreRegion(regionId: Exclude<RegionId, "main">): void;
  resizeRegion(regionId: Exclude<RegionId, "main">, size: number): void;
};
```

There must be no `closeRegion("main")` overload.

## Persistence

Persist only layout shape:

- schema version,
- region modes,
- region sizes,
- tile tree ids and ratios,
- surface instances,
- active region id,
- active surface id,
- maximized surface id and restore snapshot,
- floating overlay refs if the current implementation still stores them with
  workbench layout.

Do not persist:

- chat stream text,
- message rows,
- file contents,
- tool output,
- DOM sizes,
- measured scroll heights,
- provider state.

## Storage Key

Use a new schema key:

```text
egregore-lens.surface-tiling-layout.v1
```

Do not overwrite the old workbench window state during the first pass. Migration
should be one-way into the new key. Keeping the old key temporarily is useful
for rollback and comparison.

## Migration From Existing State

Map old slot state into the new state:

| Old concept | New concept |
| --- | --- |
| main slot first chat pane | main root chat surface |
| main slot extra chat panes | main secondary chat leaves |
| right Explorer pane | right Explorer surface |
| right Context pane | right Context surface |
| bottom shell pane | bottom shell surface |
| floating pane | floating overlay ref |

Migration gate:

- app can hydrate from old state,
- app writes new state,
- reload uses new state,
- old state is not mutated by v2 layout writes.

## Store Shape

Recommended store structure:

```text
src/ports/layout/LayoutPort.ts
src/ports/layout/index.ts
src/stores/workbench/layout/layoutStore.tsx
src/stores/workbench/layout/layoutReducer.ts
src/stores/workbench/layout/persistence.ts
src/stores/workbench/layout/defaultLayout.ts
src/stores/workbench/layout/migrateLegacyLayout.ts
```

Keep reducer logic free of React. React provider code should dispatch reducer
operations and expose the `LayoutPort`.

## Resize Performance

During pointer drag:

- update the active split or region only,
- avoid global layout recalculation,
- throttle visual updates to animation frames,
- commit persistence after drag end or with a low-frequency debounce,
- do not force chat transcript rehydration.

## Validation Gates

- reducer tests pass without React,
- reload restores tile trees,
- reload restores split ratios,
- closing and restoring right keeps previous right tree,
- closing and restoring bottom keeps previous bottom tree,
- main invariant holds after every command,
- no stream text appears in persisted layout JSON.
