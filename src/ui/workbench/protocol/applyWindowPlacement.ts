import type { WindowPlacement } from "@/ui/workbench/contracts";
import type { LayoutPort } from "@/ports/layout/LayoutPort";

export type PlacementOps = Pick<
  LayoutPort,
  "moveSurface" | "floatSurface" | "openNativeSurfaceWindow"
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
      void port.openNativeSurfaceWindow({
        surfaceId,
        title: placement.title,
      });
      return;
  }
}
