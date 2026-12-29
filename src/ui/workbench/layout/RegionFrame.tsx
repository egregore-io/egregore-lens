import type { CSSProperties } from "react";
import type { LayoutPort } from "@/ports";
import {
  buildRegionChromeContract,
  type RegionChromeContract,
  type WorkbenchHeaderChrome,
} from "@/ui/workbench/contracts";
import type { RegionLayout } from "@/ui/workbench/protocol";
import { cn } from "@/lib/utils";
import {
  regionContainsSurface,
  regionTreeForMaximized,
  TiledRegion,
  type RenderSurface,
} from "./TiledRegion";
import { RegionErrorBoundary } from "./RegionErrorBoundary";

// Region wrapper. Renders nothing when the region is closed/collapsed or empty;
// otherwise hands the region tree to the recursive TiledRegion renderer.
//
// Frames render NO exit control: the user leaves a takeover/exclusive region via
// the nav Back button (the single canonical exit). The `exit` still lives on the
// composition contract (the conformance gate requires it, and nav Back resolves
// it to deactivate) — it is just never drawn as a per-region button.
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
  const maximizedSurfaceId = port.state.maximized?.surfaceId;
  const keepMountedForMaximized =
    typeof maximizedSurfaceId === "string" &&
    regionContainsSurface(region, maximizedSurfaceId);
  const activeTree = keepMountedForMaximized
    ? regionTreeForMaximized(region, maximizedSurfaceId)
    : region.tree;
  if ((region.mode !== "open" && !keepMountedForMaximized) || !activeTree) return null;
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
      {/* Surface body — wrapped in an error boundary so a throwing surface
          crashes only this region, not the whole workbench. */}
      <RegionErrorBoundary
        label={`Region ${region.id}`}
        resetKey={`${region.id}:${region.activeSurfaceId ?? ""}`}
      >
        <TiledRegion
          chrome={resolvedChrome}
          renderContext={{
            frame: "tile",
            header,
            regionId: region.id,
            safeAreaClassName: resolvedChrome.safeAreaClassName,
          }}
          node={activeTree}
          port={port}
          renderSurface={renderSurface}
          activeSurfaceId={region.activeSurfaceId}
          compactChrome={region.id === "right"}
        />
      </RegionErrorBoundary>
    </div>
  );
}
