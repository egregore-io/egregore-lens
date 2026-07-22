import type {
  RegionId,
  SurfaceInstance,
  TileNode,
  WorkbenchLayoutState,
} from "./tiling";
import { TILING_REGION_IDS } from "./tiling";

type SurfaceDefinitionIdentity = Pick<
  SurfaceInstance,
  "kind" | "extensionId" | "extensionSurfaceId" | "params"
>;

export type CardinalSurfaceCandidate = SurfaceDefinitionIdentity &
  Pick<SurfaceInstance, "cardinality">;

export class SurfaceCardinalityConflict extends Error {
  readonly code = "surface_cardinality_conflict";
}

export function surfaceDefinitionKey(
  surface: SurfaceDefinitionIdentity,
): string {
  if (surface.kind === "extension") {
    return `extension:${surface.extensionId}:${surface.extensionSurfaceId}`;
  }
  if (surface.kind === "page") {
    const id = surface.params?.contributionId;
    return `page:${typeof id === "string" ? id : "page"}`;
  }
  return `native:${surface.kind}`;
}

export function ownedSurfaceIds(
  state: WorkbenchLayoutState,
  regionId: RegionId,
): string[] {
  const region = state.regions[regionId];
  return [
    ...new Set([
      ...surfaceIds(region.tree),
      ...surfaceIds(region.previousTree ?? null),
    ]),
  ];
}

export function cardinalOccupant(
  state: WorkbenchLayoutState,
  regionId: RegionId,
  candidate: CardinalSurfaceCandidate,
  excludingSurfaceId?: string,
): SurfaceInstance | null {
  if (candidate.cardinality !== 1) return null;
  const key = surfaceDefinitionKey(candidate);
  return (
    ownedSurfaceIds(state, regionId)
      .filter((id) => id !== excludingSurfaceId)
      .map((id) => state.surfaces[id])
      .find(
        (surface) =>
          surface?.cardinality === 1 && surfaceDefinitionKey(surface) === key,
      ) ?? null
  );
}

export function assertRegionHasCapacity(
  state: WorkbenchLayoutState,
  regionId: RegionId,
  surface: CardinalSurfaceCandidate,
  excludingSurfaceId?: string,
): void {
  const occupant = cardinalOccupant(
    state,
    regionId,
    surface,
    excludingSurfaceId,
  );
  if (!occupant) return;
  throw new SurfaceCardinalityConflict(
    `Surface cardinality conflict: region ${regionId} already contains ${surfaceDefinitionKey(surface)}.`,
  );
}

export function assertLayoutCardinality(
  state: WorkbenchLayoutState,
): WorkbenchLayoutState {
  for (const regionId of TILING_REGION_IDS) {
    const occupants = new Map<string, string>();
    for (const surfaceId of ownedSurfaceIds(state, regionId)) {
      const surface = state.surfaces[surfaceId];
      if (surface?.cardinality !== 1) continue;
      const key = surfaceDefinitionKey(surface);
      const existingId = occupants.get(key);
      if (existingId && existingId !== surfaceId) {
        throw new SurfaceCardinalityConflict(
          `Surface cardinality conflict: region ${regionId} contains duplicate ${key}.`,
        );
      }
      occupants.set(key, surfaceId);
    }
  }
  return state;
}

function surfaceIds(node: TileNode | null): string[] {
  if (!node) return [];
  if (node.type === "split") {
    return [...surfaceIds(node.children[0]), ...surfaceIds(node.children[1])];
  }
  return [
    ...new Set([node.surfaceId, ...(node.tabSurfaceIds ?? [])]),
  ];
}
