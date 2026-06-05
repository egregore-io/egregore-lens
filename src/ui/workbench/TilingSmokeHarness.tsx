import { useEffect } from "react";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { TiledLayout } from "@/ui/workbench/layout";
import { registerDefaultSurfaces } from "@/ui/workbench/surfaces";
import type { SurfaceInstance } from "@/ui/workbench/protocol";

// Backend-free harness for the browser smoke matrix (08-validation-matrix.md).
// It mounts the REAL LayoutStoreProvider + the shared TiledLayout but resolves
// surfaces to lightweight placeholders, so split/close/fill/restore/resize/
// maximize and region open/close run in a real browser without the Python
// backend or any feature component. Reached at /?tiling-smoke=1.
function HarnessBody() {
  const port = useLayoutPort();

  useEffect(() => {
    registerDefaultSurfaces();
  }, []);

  const renderSurface = (surface: SurfaceInstance) => (
    <div
      className="lens-smoke-surface flex h-full w-full items-center justify-center text-xs text-muted-foreground"
      data-surface-id={surface.id}
      data-surface-kind={surface.kind}
    >
      {surface.title}
    </div>
  );

  const leftRail = (
    <div
      className="lens-smoke-rail flex h-full w-full items-center justify-center text-xs text-muted-foreground"
      data-rail="left"
    >
      Rail
    </div>
  );

  return (
    <div className="lens-tiling-smoke flex h-screen w-screen flex-col bg-background text-foreground">
      <div className="lens-smoke-controls flex shrink-0 items-center gap-2 p-1">
        <button type="button" onClick={() => port.openRegion("bottom")}>
          Open bottom
        </button>
        <button type="button" onClick={() => port.closeRegion("bottom")}>
          Close bottom
        </button>
        <button type="button" onClick={() => port.closeRegion("right")}>
          Close right region
        </button>
        <button type="button" onClick={() => port.restoreRegion("right")}>
          Restore right region
        </button>
        <button
          type="button"
          onClick={() => {
            const explorer = Object.values(port.state.surfaces).find(
              (s) => s.kind === "explorer",
            );
            if (explorer) {
              port.floatSurface(explorer.id);
            } else {
              port.restoreRegion("right");
            }
          }}
        >
          Float explorer
        </button>
      </div>
      <div className="min-h-0 flex-1">
        <TiledLayout port={port} renderSurface={renderSurface} leftRail={leftRail} />
      </div>
    </div>
  );
}

export function TilingSmokeHarness() {
  return (
    <LayoutStoreProvider>
      <HarnessBody />
    </LayoutStoreProvider>
  );
}
