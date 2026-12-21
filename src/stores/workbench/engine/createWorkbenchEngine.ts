import type { LensRuntimeContract } from "@/runtime/LensRuntimeContract";
import {
  createSurfaceStateStore,
  type SurfaceStateStore,
} from "./surfaceStateSlice";

// The workbench engine: vanilla Zustand stores that own workbench UI structure,
// built behind the existing ports. Structural layout (including the left rail
// panes and chrome) lives in LayoutStore; the engine owns
// reconciled per-surface instance state.
export interface WorkbenchEngine {
  readonly stores: {
    readonly surfaceState: SurfaceStateStore;
  };
  readonly deps: {
    readonly runtime: LensRuntimeContract;
  };
}

export function createWorkbenchEngine(deps: {
  runtime: LensRuntimeContract;
}): WorkbenchEngine {
  return {
    stores: {
      surfaceState: createSurfaceStateStore(),
    },
    deps,
  };
}
