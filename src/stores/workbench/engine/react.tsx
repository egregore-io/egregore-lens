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

export function useSurfaceInstanceStateContract(
  surfaceId: string,
): SurfaceInstanceStateContract {
  const store = useWorkbenchEngine().stores.surfaceState;
  const record = useStore(
    store,
    (state) => state.records[surfaceId] ?? null,
  );
  if (!record) {
    throw new Error(`Missing reconciled surface state: ${surfaceId}`);
  }
  return useMemo(
    () => ({
      get snapshot() {
        return (
          store.getState().records[surfaceId]?.snapshot ?? EMPTY_SURFACE_STATE
        );
      },
      patch: (patch) => store.getState().patch(surfaceId, patch),
      reset: () => store.getState().reset(surfaceId),
    }),
    [store, surfaceId, record.snapshot],
  );
}
