import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import { useLensRuntime } from "@/runtime";
import type { SurfaceInstanceStateContract } from "@/ui/workbench/contracts";
import {
  createWorkbenchEngine,
  type WorkbenchEngine,
} from "./createWorkbenchEngine";

// React adapters over the vanilla workbench engine.
const WorkbenchEngineContext = createContext<WorkbenchEngine | null>(null);
const EMPTY_SURFACE_STATE = Object.freeze({});
const DISPOSED_SURFACE = Symbol("disposed-surface");
const DISPOSED_SURFACE_CONTRACT: SurfaceInstanceStateContract = Object.freeze({
  snapshot: EMPTY_SURFACE_STATE,
  patch: () => {},
  reset: () => {},
});

export function WorkbenchEngineProvider({ children }: { children: ReactNode }) {
  const runtime = useLensRuntime();
  // Provider-owned engine, created EXACTLY ONCE via lazy useState — never useMemo.
  const [engine] = useState(() => createWorkbenchEngine({ runtime }));
  return (
    <WorkbenchEngineContext.Provider value={engine}>
      {children}
    </WorkbenchEngineContext.Provider>
  );
}

export function useWorkbenchEngine(): WorkbenchEngine {
  const engine = useContext(WorkbenchEngineContext);
  if (!engine) {
    throw new Error(
      "useWorkbenchEngine must be used inside WorkbenchEngineProvider",
    );
  }
  return engine;
}

export function useOptionalSurfaceInstanceStateContract(
  surfaceId: string,
): SurfaceInstanceStateContract | null {
  const store = useWorkbenchEngine().stores.surfaceState;
  const recordOrDisposed = useStore(store, (state) => {
    const rec = state.records[surfaceId];
    if (rec) return rec;
    // Once a layout has been reconciled without `surfaceId`, this surface has
    // already been closed, replaced, or released to another window and is only
    // awaiting React unmount — never treat a zombie-child render as missing state.
    if (state.layout !== null && state.layout.surfaces[surfaceId] === undefined) {
      return DISPOSED_SURFACE;
    }
    return null;
  });
  if (recordOrDisposed === null) {
    throw new Error(`Missing reconciled surface state: ${surfaceId}`);
  }
  const snapshotRef =
    recordOrDisposed === DISPOSED_SURFACE ? null : recordOrDisposed.snapshot;
  return useMemo(() => {
    if (snapshotRef === null) return null;
    return {
      get snapshot() {
        return (
          store.getState().records[surfaceId]?.snapshot ?? EMPTY_SURFACE_STATE
        );
      },
      patch: (patch) => {
        // Unmount cleanups, focusout/blur handlers, or in-flight async callbacks
        // can fire after reconcile() has already disposed this surface. Drop
        // late writes cleanly instead of throwing during unmount and crashing
        // the enclosing region boundary.
        if (!store.getState().records[surfaceId]) return;
        store.getState().patch(surfaceId, patch);
      },
      reset: () => {
        if (!store.getState().records[surfaceId]) return;
        store.getState().reset(surfaceId);
      },
    };
  }, [store, surfaceId, snapshotRef]);
}

export function useSurfaceInstanceStateContract(
  surfaceId: string,
): SurfaceInstanceStateContract {
  return useOptionalSurfaceInstanceStateContract(surfaceId) ?? DISPOSED_SURFACE_CONTRACT;
}
