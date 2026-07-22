import type { LensRuntimeContract } from "@/runtime/LensRuntimeContract";
import {
  createSurfaceStateStore,
  type SurfaceStateStore,
} from "./surfaceStateSlice";
import { createWindowStore, type WindowStore } from "./windowSlice";

// The workbench engine: vanilla Zustand stores that own workbench UI structure, built behind the
// existing ports (see internal/plans/workbench-engine/PLAN.md). Phase 1/2 introduces the window
// store; layout/rail/surface/pane stores join in later phases.
//
// There is deliberately NO global singleton — `WorkbenchEngineProvider` owns one instance per
// runtime (useMemo keyed by runtime), so the aux-lane smoke harness, tests, and native↔web runtime
// swaps each get their own engine instead of capturing whichever runtime initialized a global first.
export interface WorkbenchEngine {
  readonly stores: {
    readonly surfaceState: SurfaceStateStore;
    readonly window: WindowStore;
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
      window: createWindowStore(),
    },
    deps,
  };
}
