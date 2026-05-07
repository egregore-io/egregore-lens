import { createContext, useContext, useState, type ReactNode } from "react";
import type { SlotKind } from "@/lib/layout";

interface LayoutMaxValue {
  maximized: SlotKind | null;
  toggle: (slot: SlotKind) => void;
  // Override visibility for the dock slot. The chat header's terminal button
  // is the canonical opener; clicking it flips this flag and the LayoutTree
  // hides/shows any dock leaves accordingly.
  dockOpen: boolean;
  toggleDock: () => void;
  // Same idea for the rail (left projects panel). Hamburger in the title
  // bar + the rail's own PanelLeft button both toggle this.
  railOpen: boolean;
  toggleRail: () => void;
  // Side (right) panel — Explorer / Notes / etc. SlotFrame's PanelRight
  // button toggles this. Closing it collapses the slot away entirely.
  sideOpen: boolean;
  toggleSide: () => void;
}

const Ctx = createContext<LayoutMaxValue | null>(null);

export function LayoutMaxProvider({ children }: { children: ReactNode }) {
  const [maximized, setMaximized] = useState<SlotKind | null>(null);
  const [dockOpen, setDockOpen] = useState(true);
  const [railOpen, setRailOpen] = useState(true);
  const [sideOpen, setSideOpen] = useState(true);
  const toggleCollapsibleSlot = (slot: SlotKind, setter: (fn: (v: boolean) => boolean) => void) => {
    setMaximized((cur) => (cur === slot ? null : cur));
    setter((v) => !v);
  };
  const value: LayoutMaxValue = {
    maximized,
    toggle: (slot) => setMaximized((cur) => (cur === slot ? null : slot)),
    dockOpen,
    toggleDock: () => toggleCollapsibleSlot("dock", setDockOpen),
    railOpen,
    toggleRail: () => toggleCollapsibleSlot("rail", setRailOpen),
    sideOpen,
    toggleSide: () => toggleCollapsibleSlot("side", setSideOpen),
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLayoutMax(): LayoutMaxValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useLayoutMax must be used inside LayoutMaxProvider");
  return v;
}
