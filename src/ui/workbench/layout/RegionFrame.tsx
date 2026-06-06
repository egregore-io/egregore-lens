import type { LayoutPort } from "@/ports";
import type { RegionLayout } from "@/ui/workbench/protocol";
import { TiledRegion, type RenderSurface } from "./TiledRegion";

// Region wrapper. Renders nothing when the region is closed/collapsed or empty;
// otherwise hands the region tree to the recursive TiledRegion renderer.
export function RegionFrame({
  region,
  port,
  renderSurface,
}: {
  region: RegionLayout;
  port: LayoutPort;
  renderSurface: RenderSurface;
}) {
  if (region.mode !== "open" || !region.tree) return null;
  return (
    <div className="lens-tile-region" data-region={region.id} data-mode={region.mode}>
      <TiledRegion
        node={region.tree}
        port={port}
        renderSurface={renderSurface}
        activeSurfaceId={region.activeSurfaceId}
        compactChrome={region.id === "right"}
      />
    </div>
  );
}
