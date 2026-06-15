import { createContext, useContext, type ReactNode } from "react";
import type { WindowPort } from "@/ports";
import { useWindowPortValue } from "../engine/react";

// WindowPort is now backed by the workbench engine's vanilla Zustand window store
// (src/stores/workbench/engine/windowSlice.ts). This provider is a thin projection: it reads the
// engine-assembled WindowPort value and exposes it through the unchanged context, so every
// `useWindowPort()` consumer is untouched. See internal/plans/workbench-engine/PLAN.md (Phase 2).
//
// WindowPort keeps non-tiling window state only. Structural layout ownership is in LayoutPort
// (egregore-lens.surface-tiling-layout.v1). The window store's state + persistence (the
// "egregore-lens.workbench-windows.v1" key) and the pure helpers all live in the engine slice.
const WindowStoreContext = createContext<WindowPort | null>(null);

export function WindowStoreProvider({ children }: { children: ReactNode }) {
  const value = useWindowPortValue();
  return (
    <WindowStoreContext.Provider value={value}>
      {children}
    </WindowStoreContext.Provider>
  );
}

export function useWindowPort(): WindowPort {
  const value = useContext(WindowStoreContext);
  if (!value) {
    throw new Error("useWindowPort must be used inside WindowStoreProvider");
  }
  return value;
}
