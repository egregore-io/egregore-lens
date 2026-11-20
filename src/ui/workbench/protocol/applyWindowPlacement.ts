import type { WindowPlacement } from "@/ui/workbench/contracts";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { runUserAction } from "@/stores/userActions";

export type PlacementOps = Pick<
  LayoutPort,
  "moveSurface" | "floatSurface" | "openNativeSurfaceWindow" | "closeSurface"
>;

export function applyWindowPlacement(
  placement: WindowPlacement,
  surfaceId: string,
  port: PlacementOps,
): void | Promise<void | undefined> {
  switch (placement.mode) {
    case "tiled":
      port.moveSurface(surfaceId, placement.regionId);
      return;
    case "overlay":
      port.floatSurface(surfaceId, placement.bounds);
      return;
    case "detached-window":
      return runUserAction(async () => {
        await port.openNativeSurfaceWindow({
          surfaceId,
          title: placement.title,
          ...(placement.bounds !== undefined ? { bounds: placement.bounds } : {}),
        });
        // Opening may fail asynchronously. Keep the source and its state until
        // the native host has accepted the new window; locked surfaces mirror.
        port.closeSurface(surfaceId);
      }, {
        area: "workbench",
        action: "detach-surface",
        message: "Could not detach window.",
        details: { surfaceId },
      });
  }
}
