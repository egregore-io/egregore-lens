import type { CSSProperties, ReactNode } from "react";
import type { RailContract } from "@/ui/workbench/contracts";
import { resolveRegionExit, type RegionExitPorts } from "@/ui/workbench/contracts";
import { requestWorkbenchViewDeactivation } from "@/ui/workbench/routing";
import { cn } from "@/lib/utils";
import { RegionErrorBoundary } from "./RegionErrorBoundary";

export function RailFrame({
  children,
  contract,
  exitPorts,
}: {
  children: ReactNode;
  contract: RailContract;
  /**
   * Port bag for resolving RegionExit actions.  The caller (RailRegion /
   * TiledWorkbench) injects these; tests inject mocks.  When omitted the frame
   * falls back to a sensible default that works in the real app.
   */
  exitPorts?: RegionExitPorts;
}) {
  const ports = exitPorts ?? defaultRailExitPorts();
  const exit = contract.exit;

  return (
    <div
      className={cn("lens-rail-frame", contract.chrome.safeAreaClassName)}
      data-rail-backdrop={railBackdrop(contract)}
      data-rail-composition={contract.composition.kind}
      data-rail-controls={contract.chrome.controls}
      data-rail-id={contract.id}
      style={contract.chrome.region.styleVars as CSSProperties}
    >
      {/* Exit control — OUTSIDE RegionErrorBoundary so a rail surface crash
          does not remove the user's only escape hatch. */}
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

      {/* Contain a rail crash (e.g. the radix ScrollArea "Maximum update depth" loop) to the rail
          so it can't white-screen the whole app. resetKey re-tries when the rail identity changes. */}
      <RegionErrorBoundary label="Rail" resetKey={contract.id}>
        {children}
      </RegionErrorBoundary>
    </div>
  );
}

function railBackdrop(contract: RailContract) {
  return contract.composition.backdrop;
}

// ---------------------------------------------------------------------------
// Default port bag for the real app (no layout port available in the rail tree).
// The rail frame is owned by the left region which has no LayoutPort; it uses
// the routing module's requestWorkbenchViewDeactivation directly.
// ---------------------------------------------------------------------------
function defaultRailExitPorts(): RegionExitPorts {
  return {
    deactivateView: (viewId) => requestWorkbenchViewDeactivation(viewId),
    // Rail exits should only ever be deactivate-view in practice.  The others
    // are provided for type completeness and defensive runtime coverage.
    closeSurface: () => {
      console.warn("[lens:region-exit] closeSurface called from rail — unexpected");
    },
    replaceRegionSurface: () => {
      console.warn("[lens:region-exit] replaceRegionSurface called from rail — unexpected");
    },
    openSurface: () => {
      console.warn("[lens:region-exit] openSurface called from rail — unexpected");
    },
  };
}
