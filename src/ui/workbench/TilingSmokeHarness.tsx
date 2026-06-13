import { useEffect, useRef } from "react";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { TiledLayout } from "@/ui/workbench/layout";
import { registerDefaultSurfaces } from "@/ui/workbench/surfaces";
import type { SurfaceInstance } from "@/ui/workbench/protocol";

type TilingSmokeScenario =
  | "default"
  | "right"
  | "bottom"
  | "right-bottom"
  | "maximized-right"
  | "floating";

// Backend-free harness for the browser smoke matrix (08-validation-matrix.md).
// It mounts the REAL LayoutStoreProvider + the shared TiledLayout but resolves
// surfaces to lightweight placeholders, so split/close/fill/restore/resize/
// maximize and region open/close run in a real browser without the Python
// backend or any feature component. Reached at /?tiling-smoke=1.
function HarnessBody() {
  const port = useLayoutPort();
  const scenario = readSmokeScenario();
  const primedScenario = useRef(false);

  useEffect(() => {
    registerDefaultSurfaces();
  }, []);

  useEffect(() => {
    if (primedScenario.current) return;
    primedScenario.current = true;
    if (
      scenario === "right" ||
      scenario === "right-bottom" ||
      scenario === "maximized-right" ||
      scenario === "floating"
    ) {
      port.restoreRegion("right");
    }
    if (scenario === "bottom" || scenario === "right-bottom") {
      port.openRegion("bottom");
    }
  }, [port, scenario]);

  useEffect(() => {
    if (scenario !== "maximized-right") return;
    if (port.state.maximized) return;
    const explorer = Object.values(port.state.surfaces).find(
      (surface) => surface.kind === "explorer",
    );
    if (!explorer) return;
    port.maximizeSurface(explorer.id);
  }, [port, port.state.maximized, port.state.surfaces, scenario]);

  useEffect(() => {
    if (scenario !== "floating") return;
    if (port.state.floating.length > 0) return;
    const explorer = Object.values(port.state.surfaces).find(
      (surface) => surface.kind === "explorer",
    );
    if (!explorer) return;
    port.floatSurface(explorer.id);
  }, [port, port.state.floating.length, port.state.surfaces, scenario]);

  const renderSurface = (surface: SurfaceInstance) => (
    <div
      className="lens-smoke-surface u-center"
      data-surface-id={surface.id}
      data-surface-kind={surface.kind}
    >
      {surface.title}
    </div>
  );

  const leftRail = (
    <div
      className="lens-smoke-rail u-center"
      data-rail="left"
    >
      Rail
    </div>
  );

  return (
    <div className="lens-tiling-smoke" data-smoke-scenario={scenario}>
      <div className="lens-smoke-controls u-row u-shrink-0 u-gap-2 u-p-1">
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
      <div className="u-min-h-0 u-flex-1">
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

function readSmokeScenario(): TilingSmokeScenario {
  if (typeof window === "undefined") return "default";
  const value = new URLSearchParams(window.location.search).get("scenario");
  if (
    value === "right" ||
    value === "bottom" ||
    value === "right-bottom" ||
    value === "maximized-right" ||
    value === "floating"
  ) {
    return value;
  }
  return "default";
}
