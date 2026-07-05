import type { WindowPlacement } from "@/ui/workbench/contracts";
import type { LayoutPort } from "@/ports/layout/LayoutPort";

export type PlacementOps = Pick<
  LayoutPort,
  "moveSurface" | "floatSurface" | "openNativeSurfaceWindow" | "closeSurface"
>;

export function applyWindowPlacement(
  placement: WindowPlacement,
  surfaceId: string,
  port: PlacementOps,
): void {
  switch (placement.mode) {
    case "tiled":
      port.moveSurface(surfaceId, placement.regionId);
      return;
    case "overlay":
      port.floatSurface(surfaceId, placement.bounds);
      return;
    case "detached-window":
      // Open the window first — openNativeSurfaceWindow reads the surface
      // (kind, session, params) synchronously before its first await, so the
      // eviction below cannot race it.
      void port.openNativeSurfaceWindow({
        surfaceId,
        title: placement.title,
        ...(placement.bounds !== undefined ? { bounds: placement.bounds } : {}),
      });
      // Detach is a MOVE, not a mirror: evict the surface from its tiled source.
      // closeSurface routes the vacated region through buildRegionVacancyContract,
      // so an emptied side rail collapses. A locked surface (the main chat)
      // can't be evicted — closeSurface no-ops — so it stays as a mirror.
      port.closeSurface(surfaceId);
      return;
  }
}
