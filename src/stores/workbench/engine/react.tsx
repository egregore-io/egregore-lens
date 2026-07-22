import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import { useLensRuntime } from "@/runtime";
import type { WindowPort } from "@/ports";
import type { SurfaceInstanceStateContract } from "@/ui/workbench/contracts";
import {
  createWorkbenchEngine,
  type WorkbenchEngine,
} from "./createWorkbenchEngine";
import { windowPortFor } from "./ports";
import { persisted, type WindowStoreState } from "./windowSlice";

// React adapters over the vanilla engine. The provider is a thin DI wrapper; hooks are
// `useStore(store, selector)` projections.
const WorkbenchEngineContext = createContext<WorkbenchEngine | null>(null);

// Stable, module-level identity selector. An inline `(s) => s` would make zustand's getSnapshot
// callback change every render (it deps on the selector), churning useSyncExternalStore.
const selectWindowState = (state: WindowStoreState): WindowStoreState => state;
const EMPTY_SURFACE_STATE = Object.freeze({});

export function WorkbenchEngineProvider({ children }: { children: ReactNode }) {
  const runtime = useLensRuntime();
  // Provider-owned engine, created EXACTLY ONCE via lazy useState — never useMemo: the engine owns
  // a live store + persistence subscription, and React may legally discard a useMemo value, which
  // would mint a fresh store mid-flight and thrash every useStore subscriber. useState is the
  // guaranteed-stable home for it. Runtime is process-stable, so capturing it once is correct, and
  // the port reads runtime fresh from context anyway.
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

// Selector hook — components subscribe to just their slice (the perf path adopts this incrementally).
export function useWindowSelector<T>(
  selector: (state: WindowStoreState) => T,
): T {
  return useStore(useWorkbenchEngine().stores.window, selector);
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

// The compat WindowPort value the WindowStoreProvider hands to the unchanged useWindowPort().
// Subscribes to the whole window state (re-render on any commit, matching the old provider), then
// assembles the port via windowPortFor.
export function useWindowPortValue(): WindowPort {
  const runtime = useLensRuntime();
  const store = useWorkbenchEngine().stores.window;
  const state = useStore(store, selectWindowState);
  return useMemo(
    () => windowPortFor(persisted(state), state.actions, runtime),
    [state, runtime],
  );
}
