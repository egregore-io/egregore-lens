import type { RegionExit, RegionId, WorkbenchLayoutState } from "./tiling";

// ---------------------------------------------------------------------------
// Layout state selectors — pure functions over WorkbenchLayoutState.
// ---------------------------------------------------------------------------

/**
 * Returns the RegionExit of the active surface in the given region, or
 * undefined if the region is closed/empty or the active surface has no exit.
 */
export function activeRegionExit(
  state: WorkbenchLayoutState,
  regionId: RegionId,
): RegionExit | undefined {
  const region = state.regions[regionId];
  if (region.mode !== "open" || !region.tree) return undefined;
  const activeSurfaceId = region.activeSurfaceId;
  if (!activeSurfaceId) return undefined;
  const surface = state.surfaces[activeSurfaceId];
  return surface?.exit;
}
