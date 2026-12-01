import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLayoutStatePort } from "@/stores/workbench/layout";
import { useLayoutPort } from "./layoutStore";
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
  // The open booleans MIRROR the tiled regions (bottom/left/right) — the
  // tiled store is the source of truth for what's on screen. The setters and
  // toggles here drive the tiled region AND keep the mirror fresh, so legacy
  // chrome consumers stay correct.
  dockOpen: boolean;
  setSlotOpen: (slot: WorkbenchSlotId, open: boolean) => void;
  toggleDock: () => void;
  railOpen: boolean;
  toggleRail: () => void;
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

export function LayoutMaxProvider({
  children,
  ephemeral = false,
}: {
  children: ReactNode;
  /**
   * Detached native windows pass `ephemeral`: never restore or persist
   * per-session layout to the backend (the window is a throwaway single-pane
   * view and must not rewrite the session's real saved layout).
   */
  ephemeral?: boolean;
}) {
  const {
    persistSessionLayout,
    sessionId,
    sessionLayout,
    sessionLayoutHydrated,
  } = useLayoutStatePort();
  // The tiled store is the single source of truth for what's on screen. The
  // booleans below MIRROR the region modes (for chrome that still consults
  // them); every open/close in this provider drives the tiled region too.
  const tiledLayout = useLayoutPort();
  const tiledLayoutRef = useRef(tiledLayout);
  tiledLayoutRef.current = tiledLayout;
  const [maximized, setMaximized] = useState<LayoutSlotKind | null>(null);
  const [dockOpen, setDockOpen] = useState(false);
  const [railOpen, setRailOpen] = useState(false);
  const [sideOpen, setSideOpen] = useState(true);

  const applyRegionOpen = useCallback((slot: WorkbenchSlotId, open: boolean) => {
    if (slot === "main") return;
    const port = tiledLayoutRef.current;
    const isOpen = port.state.regions[slot]?.mode === "open";
    if (isOpen === open) return;
    if (open) port.restoreRegion(slot);
    else port.closeRegion(slot);
  }, []);

  // Mirror tiled region modes back into the legacy booleans so consumers
  // (header popovers, reveal guards, per-session persistence) never drift
  // from what's actually rendered.
  const leftRegionOpen = tiledLayout.state.regions.left?.mode === "open";
  const rightRegionOpen = tiledLayout.state.regions.right?.mode === "open";
  const bottomRegionOpen = tiledLayout.state.regions.bottom?.mode === "open";
  useEffect(() => {
    setRailOpen(leftRegionOpen);
    setSideOpen(rightRegionOpen);
    setDockOpen(bottomRegionOpen);
  }, [bottomRegionOpen, leftRegionOpen, rightRegionOpen]);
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

  // Clean slate on draft entry (Owner 2026-07-09): every NEW CHAT resets the
  // transient regions — right/bottom close and DROP their restorable trees,
  // so no stale brief/panes/dock follow a fresh draft. Fires only when a session
  // hands over to the draft (boot's initial null doesn't trip it);
  // any entry path (rail slab, spine, project button, palette) is covered.
  const lastSessionForCleanSlateRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = lastSessionForCleanSlateRef.current;
    lastSessionForCleanSlateRef.current = sessionId ?? null;
    if (ephemeral) return;
    if (!sessionId && prev) {
      tiledLayoutRef.current.cleanTransientRegions();
      // The next visit to any session re-applies its own saved layout.
      restoredSessionRef.current = null;
    }
  }, [ephemeral, sessionId]);

  useEffect(() => {
    if (ephemeral) return;
    if (!sessionId || restoredSessionRef.current === sessionId) return;
    if (!sessionLayoutHydrated) return;
    const saved = sessionLayout ?? undefined;
    restoredSessionRef.current = sessionId;
    if (!saved) return;
    skipNextLayoutPersistRef.current = true;
    setMaximized(isSlotKind(saved.maximized) ? saved.maximized : null);
    // Per-session layout restore runs on session changes, not user clicks —
    // it must not punch through an active view's slot locks (the settings
    // takeover regression: a session layout arriving with sideOpen=true
    // reopened the locked-closed right panel). It drives the tiled regions;
    // the booleans follow via the mirror effect.
    if (
      typeof saved.dockOpen === "boolean" &&
      isSlotStateAllowed("bottom", saved.dockOpen)
    ) {
      setDockOpen(saved.dockOpen);
      applyRegionOpen("bottom", saved.dockOpen);
    }
    if (
      typeof saved.railOpen === "boolean" &&
      isSlotStateAllowed("left", saved.railOpen)
    ) {
      setRailOpen(saved.railOpen);
      applyRegionOpen("left", saved.railOpen);
    }
    if (
      typeof saved.sideOpen === "boolean" &&
      isSlotStateAllowed("right", saved.sideOpen)
    ) {
      setSideOpen(saved.sideOpen);
      applyRegionOpen("right", saved.sideOpen);
    }
    setPanelSizes(readPanelSizes(saved.panelSizes));
  }, [applyRegionOpen, ephemeral, sessionId, sessionLayout, sessionLayoutHydrated]);

  useEffect(() => {
    if (ephemeral) return;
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
    ephemeral,
    maximized,
    panelSizes,
    persistSessionLayout,
    railOpen,
    sessionId,
    sideOpen,
  ]);

  const toggleCollapsibleSlot = useCallback(
    (
      slot: LayoutSlotKind,
      setter: (fn: (v: boolean) => boolean) => void,
    ) => {
      const target =
        slot === "side" ? !sideOpen : slot === "dock" ? !dockOpen : !railOpen;
      const slotId: WorkbenchSlotId =
        slot === "side" ? "right" : slot === "dock" ? "bottom" : "left";
      if (!isSlotStateAllowed(slotId, target)) return;
      setMaximized((cur) => (cur === slot ? null : cur));
      setter((v) => !v);
      applyRegionOpen(slotId, target);
    },
    [applyRegionOpen, dockOpen, railOpen, sideOpen],
  );
  const toggleRailWithFade = useCallback(() => {
    if (!isSlotStateAllowed("left", !railOpen)) return;
    setMaximized((cur) => (cur === "rail" ? null : cur));
    if (!railOpen) {
      clearRailCloseTimer();
      setRailFadingOut(false);
      setRailOpen(true);
      applyRegionOpen("left", true);
      return;
    }
    if (railCloseTimerRef.current != null) return;
    setRailFadingOut(true);
    railCloseTimerRef.current = window.setTimeout(() => {
      railCloseTimerRef.current = null;
      setRailOpen(false);
      setRailFadingOut(false);
      applyRegionOpen("left", false);
    }, RAIL_CONTENT_FADE_MS);
  }, [applyRegionOpen, clearRailCloseTimer, railOpen]);

  const closeSideAndDockInstantly = useCallback(() => {
    setSuppressPanelAnimation(true);
    setMaximized((cur) => (cur === "side" || cur === "dock" ? null : cur));
    if (isSlotStateAllowed("right", false)) {
      setSideOpen(false);
      applyRegionOpen("right", false);
    }
    if (isSlotStateAllowed("bottom", false)) {
      setDockOpen(false);
      applyRegionOpen("bottom", false);
    }
    if (typeof window === "undefined") {
      setSuppressPanelAnimation(false);
      return;
    }
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => setSuppressPanelAnimation(false));
    });
  }, [applyRegionOpen]);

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
        applyRegionOpen("left", open);
        return;
      }
      if (slot === "right") setSideOpen(open);
      if (slot === "bottom") setDockOpen(open);
      applyRegionOpen(slot, open);
    },
    [applyRegionOpen, clearRailCloseTimer],
  );

  const toggle = useCallback(
    (slot: LayoutSlotKind) =>
      setMaximized((cur) => (cur === slot ? null : slot)),
    [],
  );
  const toggleDock = useCallback(
    () => toggleCollapsibleSlot("dock", setDockOpen),
    [toggleCollapsibleSlot],
  );
  const toggleSide = useCallback(
    () => toggleCollapsibleSlot("side", setSideOpen),
    [toggleCollapsibleSlot],
  );
  const setPanelSize = useCallback(
    (slot: "left" | "right" | "bottom", sizePx: number) => {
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
    [],
  );

  const value = useMemo<LayoutMaxValue>(
    () => ({
      maximized,
      toggle,
      suppressPanelAnimation,
      railFadingOut,
      dockOpen,
      setSlotOpen,
      toggleDock,
      railOpen,
      toggleRail: toggleRailWithFade,
      sideOpen,
      toggleSide,
      closeSideAndDockInstantly,
      panelSizes,
      setPanelSize,
    }),
    [
      maximized,
      toggle,
      suppressPanelAnimation,
      railFadingOut,
      dockOpen,
      setSlotOpen,
      toggleDock,
      railOpen,
      toggleRailWithFade,
      sideOpen,
      toggleSide,
      closeSideAndDockInstantly,
      panelSizes,
      setPanelSize,
    ],
  );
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
