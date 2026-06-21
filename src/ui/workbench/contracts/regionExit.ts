import type { RegionId, SurfaceOpenInput } from "../protocol/tiling";

// Re-export from tiling so callers only need to import from contracts/.
export type {
  RegionExit,
  WorkbenchViewId,
} from "../protocol/tiling";
import type { RegionExit, WorkbenchViewId } from "../protocol/tiling";

// ---------------------------------------------------------------------------
// RegionExitPorts — injected port bag so the resolver is pure + unit-testable.
// Real ports are wired at the frame layer (Task 2).
// ---------------------------------------------------------------------------
export interface RegionExitPorts {
  deactivateView: (viewId: WorkbenchViewId) => void;
  closeSurface: (surfaceId: string) => void;
  replaceRegionSurface: (regionId: RegionId, base: SurfaceOpenInput) => void;
  openSurface: (input: SurfaceOpenInput) => void;
}

// ---------------------------------------------------------------------------
// resolveRegionExit — pure dispatcher; returns a thunk over the union.
// Invariant: restore-base must carry a non-empty regionId and a defined base.
// ---------------------------------------------------------------------------
export function resolveRegionExit(
  exit: RegionExit,
  ports: RegionExitPorts,
): () => void {
  switch (exit.kind) {
    case "deactivate-view":
      return () => ports.deactivateView(exit.viewId);

    case "close-surface":
      return () => ports.closeSurface(exit.surfaceId);

    case "restore-base":
      return () => {
        if (!exit.regionId) {
          throw new Error(
            `RegionExit restore-base: regionId must be a non-empty string, got "${String(exit.regionId)}"`,
          );
        }
        if (!exit.base) {
          throw new Error(
            "RegionExit restore-base: base SurfaceOpenInput must be defined",
          );
        }
        ports.replaceRegionSurface(exit.regionId, exit.base);
      };

    case "home":
      return () => ports.openSurface(exit.target);
  }
}

// ---------------------------------------------------------------------------
// RegionClaimContext — discriminated union describing the claim being made,
// so defaultExit can produce the documented default for each case.
// ---------------------------------------------------------------------------
export type RegionClaimContext =
  | { claimKind: "takeover-view"; viewId: WorkbenchViewId }
  | { claimKind: "takeover-owned-rail"; viewId: WorkbenchViewId }
  | { claimKind: "exclusive-main"; regionId: RegionId; base: SurfaceOpenInput }
  | { claimKind: "scoped-rail"; target: SurfaceOpenInput };

// ---------------------------------------------------------------------------
// defaultExit — factory that returns the documented default RegionExit for
// each claim context.  Callers that need custom behaviour pass an explicit exit
// instead of calling this.
//
//   takeover view | takeover-owned rail → deactivate-view(viewId)
//   exclusive surface (non-takeover)    → restore-base(regionId, base)
//   non-takeover scoped rail            → home(target)
// ---------------------------------------------------------------------------
export function defaultExit(claim: RegionClaimContext): RegionExit {
  switch (claim.claimKind) {
    case "takeover-view":
    case "takeover-owned-rail":
      return { kind: "deactivate-view", viewId: claim.viewId };

    case "exclusive-main":
      return {
        kind: "restore-base",
        regionId: claim.regionId,
        base: claim.base,
      };

    case "scoped-rail":
      return { kind: "home", target: claim.target };
  }
}
