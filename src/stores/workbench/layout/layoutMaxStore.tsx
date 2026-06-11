import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLayoutStatePort } from "@/stores/workbench/layout";
import { isSlotStateAllowed } from "./viewSlotLocks";

type LayoutSlotKind = "rail" | "center" | "side" | "dock" | "window";
type WorkbenchSlotId = "bottom" | "left" | "main" | "right";

export type LayoutPanelSizes = {
  bottomHeightPx: number;
  leftWidthPx: number;
  rightWidthPx: number;
};

interface LayoutMaxValue {
  maximized: LayoutSlotKind | null;
  toggle: (slot: LayoutSlotKind) => void;
  suppressPanelAnimation: boolean;
  railFadingOut: boolean;
  // Override visibility for the dock slot. The chat header's terminal button
  // is the canonical opener; clicking it flips this flag and the workbench
  // hides/shows any dock panes accordingly.
  dockOpen: boolean;
  setSlotOpen: (slot: WorkbenchSlotId, open: boolean) => void;
  toggleDock: () => void;
  // Same idea for the rail (left projects panel). Hamburger in the title
  // bar + the rail's own PanelLeft button both toggle this.
  railOpen: boolean;
  toggleRail: () => void;
  // Side (right) panel — Explorer / Notes / etc. Closing it collapses the slot
  // away entirely.
  sideOpen: boolean;
  toggleSide: () => void;
  closeSideAndDockInstantly: () => void;
  panelSizes: LayoutPanelSizes;
  setPanelSize: (slot: "bottom" | "left" | "right", sizePx: number) => void;
}

const Ctx = createContext<LayoutMaxValue | null>(null);
const RAIL_CONTENT_FADE_MS = 120;
// Right (side) panel opens at a fraction of the viewport so it stays
// proportional across screen sizes, rather than a fixed pixel width.
const RIGHT_WIDTH_RATIO = 0.3;

function defaultPanelSizes(): LayoutPanelSizes {
  const viewportWidth =
    typeof window !== "undefined" ? window.innerWidth : 1920;
  return {
    bottomHeightPx: 192,
    leftWidthPx: 224,
    rightWidthPx: Math.round(viewportWidth * RIGHT_WIDTH_RATIO),
  };
}

export function LayoutMaxProvider({ children }: { children: ReactNode }) {
  const { persistSessionLayout, sessionId, sessionLayout } = useLayoutStatePort();
  const [maximized, setMaximized] = useState<LayoutSlotKind | null>(null);
  const [dockOpen, setDockOpen] = useState(false);
  const [railOpen, setRailOpen] = useState(false);
  const [sideOpen, setSideOpen] = useState(true);
  const [panelSizes, setPanelSizes] =
    useState<LayoutPanelSizes>(defaultPanelSizes);
  const [suppressPanelAnimation, setSuppressPanelAnimation] = useState(false);
  const [railFadingOut, setRailFadingOut] = useState(false);
  const railCloseTimerRef = useRef<number | null>(null);
  const persistLayoutTimerRef = useRef<number | null>(null);
  const restoredSessionRef = useRef<string | null>(null);
  const skipNextLayoutPersistRef = useRef(false);

  const clearRailCloseTimer = useCallback(() => {
    if (railCloseTimerRef.current == null) return;
    window.clearTimeout(railCloseTimerRef.current);
    railCloseTimerRef.current = null;
  }, []);

  useEffect(() => clearRailCloseTimer, [clearRailCloseTimer]);
  useEffect(
    () => () => {
      if (persistLayoutTimerRef.current != null) {
        window.clearTimeout(persistLayoutTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (!sessionId || restoredSessionRef.current === sessionId) return;
    const layout = sessionLayout ?? undefined;
    restoredSessionRef.current = sessionId;
    if (!layout) return;
    skipNextLayoutPersistRef.current = true;
    setMaximized(isSlotKind(layout.maximized) ? layout.maximized : null);
    // Per-session layout restore runs on session changes, not user clicks —
    // it must not punch through an active view's slot locks (the settings
    // takeover regression: a session layout arriving with sideOpen=true
    // reopened the locked-closed right panel).
    if (
      typeof layout.dockOpen === "boolean" &&
      isSlotStateAllowed("bottom", layout.dockOpen)
    ) {
      setDockOpen(layout.dockOpen);
    }
    if (
      typeof layout.railOpen === "boolean" &&
      isSlotStateAllowed("left", layout.railOpen)
    ) {
      setRailOpen(layout.railOpen);
    }
    if (
      typeof layout.sideOpen === "boolean" &&
      isSlotStateAllowed("right", layout.sideOpen)
    ) {
      setSideOpen(layout.sideOpen);
    }
    setPanelSizes(readPanelSizes(layout.panelSizes));
  }, [sessionId, sessionLayout]);

  useEffect(() => {
    if (!sessionId) return;
    if (restoredSessionRef.current !== sessionId) return;
    if (skipNextLayoutPersistRef.current) {
      skipNextLayoutPersistRef.current = false;
      return;
    }
    if (persistLayoutTimerRef.current != null) {
      window.clearTimeout(persistLayoutTimerRef.current);
    }
    persistLayoutTimerRef.current = window.setTimeout(() => {
      persistLayoutTimerRef.current = null;
      void persistSessionLayout({
        maximized,
        dockOpen,
        railOpen,
        sideOpen,
        panelSizes,
      }).catch(() => {});
    }, 140);
  }, [
    dockOpen,
    maximized,
    panelSizes,
    persistSessionLayout,
    railOpen,
    sessionId,
    sideOpen,
  ]);

  const toggleCollapsibleSlot = (
    slot: LayoutSlotKind,
    setter: (fn: (v: boolean) => boolean) => void,
  ) => {
    const target = slot === "side" ? !sideOpen : slot === "dock" ? !dockOpen : !railOpen;
    const slotId: WorkbenchSlotId =
      slot === "side" ? "right" : slot === "dock" ? "bottom" : "left";
    if (!isSlotStateAllowed(slotId, target)) return;
    setMaximized((cur) => (cur === slot ? null : cur));
    setter((v) => !v);
  };
  const toggleRailWithFade = useCallback(() => {
    if (!isSlotStateAllowed("left", !railOpen)) return;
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

  const setSlotOpen = useCallback(
    (slot: WorkbenchSlotId, open: boolean) => {
      if (slot === "main") return;
      if (!isSlotStateAllowed(slot, open)) return;
      setMaximized((cur) => {
        if (slot === "left" && cur === "rail" && !open) return null;
        if (slot === "right" && cur === "side" && !open) return null;
        if (slot === "bottom" && cur === "dock" && !open) return null;
        return cur;
      });
      if (slot === "left") {
        clearRailCloseTimer();
        setRailFadingOut(false);
        setRailOpen(open);
        return;
      }
      if (slot === "right") setSideOpen(open);
      if (slot === "bottom") setDockOpen(open);
    },
    [clearRailCloseTimer],
  );

  const value: LayoutMaxValue = {
    maximized,
    toggle: (slot) => setMaximized((cur) => (cur === slot ? null : slot)),
    suppressPanelAnimation,
    railFadingOut,
    dockOpen,
    setSlotOpen,
    toggleDock: () => toggleCollapsibleSlot("dock", setDockOpen),
    railOpen,
    toggleRail: toggleRailWithFade,
    sideOpen,
    toggleSide: () => toggleCollapsibleSlot("side", setSideOpen),
    closeSideAndDockInstantly,
    panelSizes,
    setPanelSize: (slot, sizePx) => {
      setPanelSizes((current) => {
        const key =
          slot === "left"
            ? "leftWidthPx"
            : slot === "right"
              ? "rightWidthPx"
              : "bottomHeightPx";
        if (current[key] === sizePx) return current;
        return { ...current, [key]: sizePx };
      });
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLayoutMax(): LayoutMaxValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useLayoutMax must be used inside LayoutMaxProvider");
  return v;
}

function isSlotKind(value: unknown): value is LayoutSlotKind {
  return (
    value === "rail" ||
    value === "center" ||
    value === "side" ||
    value === "dock"
  );
}

function readPanelSizes(value: unknown): LayoutPanelSizes {
  const defaults = defaultPanelSizes();
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return defaults;
  }
  const record = value as Record<string, unknown>;
  return {
    bottomHeightPx: readPositiveNumber(
      record.bottomHeightPx,
      defaults.bottomHeightPx,
    ),
    leftWidthPx: readPositiveNumber(record.leftWidthPx, defaults.leftWidthPx),
    rightWidthPx: readPositiveNumber(
      record.rightWidthPx,
      defaults.rightWidthPx,
    ),
  };
}

function readPositiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}
