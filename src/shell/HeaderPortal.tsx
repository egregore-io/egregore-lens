import { createContext, useContext, useState, type ReactNode } from "react";

// SlotFrame portals its tab strip + chrome into this target so the side
// panel's tabs (Explorer / Notes / maximize / collapse) live in the
// window-spanning AppHeader rather than at the top of the side panel.
// When the slot is closed the target shrinks via CSS var so the chrome
// reads as a drawer that travels with the panel.

interface HeaderPortalValue {
  sideTabsTarget: HTMLDivElement | null;
  setSideTabsTarget: (el: HTMLDivElement | null) => void;
}

const Ctx = createContext<HeaderPortalValue | null>(null);

export function HeaderPortalProvider({ children }: { children: ReactNode }) {
  const [sideTabsTarget, setSideTabsTarget] = useState<HTMLDivElement | null>(
    null,
  );
  return (
    <Ctx.Provider value={{ sideTabsTarget, setSideTabsTarget }}>
      {children}
    </Ctx.Provider>
  );
}

export function useHeaderPortal(): HeaderPortalValue {
  const v = useContext(Ctx);
  if (!v) {
    throw new Error("useHeaderPortal must be used inside HeaderPortalProvider");
  }
  return v;
}
