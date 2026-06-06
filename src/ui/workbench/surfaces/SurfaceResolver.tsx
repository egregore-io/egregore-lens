import type { ReactNode } from "react";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { getSurfaceContribution } from "./surfaceRegistry";

// Resolve a mounted SurfaceInstance to its rendered node via the registry. This
// is the single seam features pass through; the generic tiling renderer takes
// this as its injected `renderSurface` and never imports features itself.
export function resolveSurface(
  surface: SurfaceInstance,
  active = false,
): ReactNode {
  const contribution = getSurfaceContribution(surface.kind);
  if (!contribution) {
    return (
      <div className="lens-surface-missing" data-surface-kind={surface.kind}>
        No surface registered for kind “{surface.kind}”.
      </div>
    );
  }
  return contribution.render({ surface, active });
}
