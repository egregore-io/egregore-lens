import type { CSSProperties } from "react";
import type { LayoutPort } from "@/ports";
import {
  buildRegionChromeContract,
  resolveRegionExit,
  type RegionChromeContract,
  type RegionExit,
  type RegionExitPorts,
  type WorkbenchHeaderChrome,
} from "@/ui/workbench/contracts";
import type { RegionId, RegionLayout } from "@/ui/workbench/protocol";
import { requestWorkbenchViewDeactivation } from "@/ui/workbench/routing";
import { cn } from "@/lib/utils";
import { TiledRegion, type RenderSurface } from "./TiledRegion";
import { RegionErrorBoundary } from "./RegionErrorBoundary";

// Region wrapper. Renders nothing when the region is closed/collapsed or empty;
// otherwise hands the region tree to the recursive TiledRegion renderer.
//
// The exit control (when present) renders OUTSIDE RegionErrorBoundary so that
// a surface-body crash does not remove the user's escape hatch from a trapped
// region state.
export function RegionFrame({
  chrome,
  header,
  region,
  port,
  renderSurface,
  exit,
  exitPorts,
}: {
  chrome?: RegionChromeContract;
  header: WorkbenchHeaderChrome;
  region: RegionLayout;
  port: LayoutPort;
  renderSurface: RenderSurface;
  /** How the user leaves this region when it is exclusively claimed or is in a
   * takeover state. Rendered as a frame-level exit control outside
   * RegionErrorBoundary. Absent for normal shared/closeable regions. */
  exit?: RegionExit;
  /** Port bag injected by the caller; falls back to layout-port-derived ports.
   * Tests inject mocks here. */
  exitPorts?: RegionExitPorts;
}) {
  if (region.mode !== "open" || !region.tree) return null;
  const resolvedChrome =
    chrome ?? buildRegionChromeContract({ safeAreaClassName: "" });

  const ports = exitPorts ?? layoutExitPorts(port);

  return (
    <div
      className={cn("lens-tile-region", resolvedChrome.safeAreaClassName)}
      data-region={region.id}
      data-mode={region.mode}
      data-region-controls={resolvedChrome.controls}
      style={resolvedChrome.styleVars as CSSProperties}
    >
      {/* Exit control — OUTSIDE RegionErrorBoundary so a body crash does not
          hide the user's escape hatch from a trapped region state. */}
      {exit ? (
        <button
          type="button"
          className="lens-region-exit"
          aria-label="Exit"
          data-testid="region-exit-button"
          onClick={resolveRegionExit(exit, ports)}
        >
          Exit
        </button>
      ) : null}

      {/* Surface body — wrapped in an error boundary so a throwing surface
          crashes only this region, not the whole workbench. */}
      <RegionErrorBoundary label={`Region ${region.id}`} resetKey={region.id}>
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
      </RegionErrorBoundary>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Derive a RegionExitPorts bag from a LayoutPort for the main/right/bottom
// frame regions.
// ---------------------------------------------------------------------------
function layoutExitPorts(port: LayoutPort): RegionExitPorts {
  return {
    deactivateView: (viewId) => requestWorkbenchViewDeactivation(viewId),
    closeSurface: (surfaceId) => port.closeSurface(surfaceId),
    replaceRegionSurface: (regionId, base) =>
      port.replaceRegionSurface(regionId as Exclude<RegionId, "left">, base),
    openSurface: (input) => port.openSurface(input),
  };
}
