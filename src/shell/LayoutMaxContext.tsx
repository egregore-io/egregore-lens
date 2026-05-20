import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { SlotKind } from "@/lib/layout";
import { upsertSessionUiState } from "@/lib/ipc";
import { useWorkspace } from "@/workspace/WorkspaceProvider";

interface LayoutMaxValue {
  maximized: SlotKind | null;
  toggle: (slot: SlotKind) => void;
  suppressPanelAnimation: boolean;
  railFadingOut: boolean;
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
  closeSideAndDockInstantly: () => void;
}

const Ctx = createContext<LayoutMaxValue | null>(null);
const RAIL_CONTENT_FADE_MS = 120;

export function LayoutMaxProvider({ children }: { children: ReactNode }) {
  const { sessionId, sessionUiState } = useWorkspace();
  const [maximized, setMaximized] = useState<SlotKind | null>(null);
  const [dockOpen, setDockOpen] = useState(false);
  const [railOpen, setRailOpen] = useState(false);
  const [sideOpen, setSideOpen] = useState(true);
  const [suppressPanelAnimation, setSuppressPanelAnimation] = useState(false);
  const [railFadingOut, setRailFadingOut] = useState(false);
  const railCloseTimerRef = useRef<number | null>(null);
  const restoredSessionRef = useRef<string | null>(null);
  const skipNextLayoutPersistRef = useRef(false);

  const clearRailCloseTimer = useCallback(() => {
    if (railCloseTimerRef.current == null) return;
    window.clearTimeout(railCloseTimerRef.current);
    railCloseTimerRef.current = null;
  }, []);

  useEffect(() => clearRailCloseTimer, [clearRailCloseTimer]);

  useEffect(() => {
    if (!sessionId || restoredSessionRef.current === sessionId) return;
    const layout = sessionUiState?.layout as Record<string, unknown> | undefined;
    restoredSessionRef.current = sessionId;
    if (!layout) return;
    skipNextLayoutPersistRef.current = true;
    setMaximized(isSlotKind(layout.maximized) ? layout.maximized : null);
    if (typeof layout.dockOpen === "boolean") setDockOpen(layout.dockOpen);
    if (typeof layout.railOpen === "boolean") setRailOpen(layout.railOpen);
    if (typeof layout.sideOpen === "boolean") setSideOpen(layout.sideOpen);
  }, [sessionId, sessionUiState]);

  useEffect(() => {
    if (!sessionId) return;
    if (restoredSessionRef.current !== sessionId) return;
    if (skipNextLayoutPersistRef.current) {
      skipNextLayoutPersistRef.current = false;
      return;
    }
    void upsertSessionUiState(sessionId, {
      layout: {
        maximized,
        dockOpen,
        railOpen,
        sideOpen,
      },
    }).catch(() => {});
  }, [dockOpen, maximized, railOpen, sessionId, sideOpen]);

  const toggleCollapsibleSlot = (slot: SlotKind, setter: (fn: (v: boolean) => boolean) => void) => {
    setMaximized((cur) => (cur === slot ? null : cur));
    setter((v) => !v);
  };
  const toggleRailWithFade = useCallback(() => {
    setMaximized((cur) => (cur === "rail" ? null : cur));
    if (!railOpen) {
      clearRailCloseTimer();
      setRailFadingOut(false);
      setRailOpen(true);
      return;
    }
    if (railCloseTimerRef.current != null) return;
    setRailFadingOut(true);
    railCloseTimerRef.current = window.setTimeout(() => {
      railCloseTimerRef.current = null;
      setRailOpen(false);
      setRailFadingOut(false);
    }, RAIL_CONTENT_FADE_MS);
  }, [clearRailCloseTimer, railOpen]);

  const closeSideAndDockInstantly = useCallback(() => {
    setSuppressPanelAnimation(true);
    setMaximized((cur) => (cur === "side" || cur === "dock" ? null : cur));
    setSideOpen(false);
    setDockOpen(false);
    if (typeof window === "undefined") {
      setSuppressPanelAnimation(false);
      return;
    }
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => setSuppressPanelAnimation(false));
    });
  }, []);
  const value: LayoutMaxValue = {
    maximized,
    toggle: (slot) => setMaximized((cur) => (cur === slot ? null : slot)),
    suppressPanelAnimation,
    railFadingOut,
    dockOpen,
    toggleDock: () => toggleCollapsibleSlot("dock", setDockOpen),
    railOpen,
    toggleRail: toggleRailWithFade,
    sideOpen,
    toggleSide: () => toggleCollapsibleSlot("side", setSideOpen),
    closeSideAndDockInstantly,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLayoutMax(): LayoutMaxValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useLayoutMax must be used inside LayoutMaxProvider");
  return v;
}

function isSlotKind(value: unknown): value is SlotKind {
  return (
    value === "rail" ||
    value === "center" ||
    value === "side" ||
    value === "dock"
  );
}
