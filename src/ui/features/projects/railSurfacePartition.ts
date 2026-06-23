import { buildRailPlacementContract } from "@/ui/workbench/contracts";
import type { ProjectRailSurfaceEntry } from "./projectRailSlots";

export type PartitionedRailSurfaces = {
  pinnedSurfaces: ProjectRailSurfaceEntry[];
  groupedSurfaces: ProjectRailSurfaceEntry[];
};

/** Split extension surfaces by their resolved placement: pinned surfaces go to
 *  the primary zone (first-class), the rest stay in the Extensions group. */
export function partitionRailSurfaces(
  surfaces: ProjectRailSurfaceEntry[],
  isPinned: (id: string) => boolean,
): PartitionedRailSurfaces {
  const pinnedSurfaces: ProjectRailSurfaceEntry[] = [];
  const groupedSurfaces: ProjectRailSurfaceEntry[] = [];
  for (const surface of surfaces) {
    const placement = buildRailPlacementContract({
      defaultZone: "extensions-group",
      defaultDepth: 1,
      pinned: isPinned(surface.id),
    });
    if (placement.zone === "primary") pinnedSurfaces.push(surface);
    else groupedSurfaces.push(surface);
  }
  return { pinnedSurfaces, groupedSurfaces };
}
