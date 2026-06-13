import type { CSSProperties } from "react";
import type { LayoutPort } from "@/ports";
import {
  buildRegionChromeContract,
  type RegionChromeContract,
  type WorkbenchHeaderChrome,
} from "@/ui/workbench/contracts";
import type { RegionLayout } from "@/ui/workbench/protocol";
import { cn } from "@/lib/utils";
import { TiledRegion, type RenderSurface } from "./TiledRegion";

// Region wrapper. Renders nothing when the region is closed/collapsed or empty;
// otherwise hands the region tree to the recursive TiledRegion renderer.
export function RegionFrame({
  chrome,
  header,
  region,
  port,
  renderSurface,
}: {
  chrome?: RegionChromeContract;
  header: WorkbenchHeaderChrome;
  region: RegionLayout;
  port: LayoutPort;
  renderSurface: RenderSurface;
}) {
  if (region.mode !== "open" || !region.tree) return null;
  const resolvedChrome =
    chrome ?? buildRegionChromeContract({ safeAreaClassName: "" });
  return (
    <div
      className={cn("lens-tile-region", resolvedChrome.safeAreaClassName)}
      data-region={region.id}
      data-mode={region.mode}
      data-region-controls={resolvedChrome.controls}
      style={resolvedChrome.styleVars as CSSProperties}
    >
      <TiledRegion
        chrome={resolvedChrome}
        renderContext={{
          frame: "tile",
          header,
          regionId: region.id,
          safeAreaClassName: resolvedChrome.safeAreaClassName,
        }}
        node={region.tree}
        port={port}
        renderSurface={renderSurface}
        activeSurfaceId={region.activeSurfaceId}
        compactChrome={region.id === "right"}
      />
    </div>
  );
}
