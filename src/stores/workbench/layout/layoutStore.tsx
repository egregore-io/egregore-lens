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
import type { LayoutPort } from "@/ports";
import { useLensRuntime } from "@/runtime";
import {
  closeFloatingSurface as closeFloatingSurfaceOp,
  closeRegion as closeRegionOp,
  closeSurface as closeSurfaceOp,
  convertSurface as convertSurfaceOp,
  collapseRegion as collapseRegionOp,
  createDefaultLayout,
  dockFloatingSurface as dockFloatingSurfaceOp,
  floatSurface as floatSurfaceOp,
  focusFloatingSurface as focusFloatingSurfaceOp,
  focusSurface as focusSurfaceOp,
  maximizeSurface as maximizeSurfaceOp,
  moveFloatingOverlay as moveFloatingOverlayOp,
  moveSurface as moveSurfaceOp,
  openRegion as openRegionOp,
  replaceRegionSurface as replaceRegionSurfaceOp,
  openSurface as openSurfaceOp,
  resizeRegion as resizeRegionOp,
  resizeSplit as resizeSplitOp,
  restoreMaximizedSurface as restoreMaximizedSurfaceOp,
  restoreRegion as restoreRegionOp,
  splitSurface as splitSurfaceOp,
  type IdFactory,
  type OptionalRegionId,
  type RegionId,
  type SurfaceOpenInput,
  type TileDirection,
  type TilePlacement,
  type WindowBounds,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import type { NativeSurfaceWindowInput } from "@/ports";
import {
  deserializeLayout,
  serializeLayout,
  TILING_LAYOUT_STORAGE_KEY,
} from "./persistence";
import { enforceViewSlotLocks } from "./viewSlotLocks";
import { paneContributionIdForSurfaceKind } from "@/ui/workbench/surfaces/surfacePaneIds";
import { uiDebug } from "@/lib/uiLog";

const PERSIST_DEBOUNCE_MS = 250;

const layoutIds: IdFactory = (prefix) => {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Math.floor(performance.now())}-${(layoutIdCounter += 1)}`;
};
let layoutIdCounter = 0;

const LayoutPortContext = createContext<LayoutPort | null>(null);

function hydrateInitialLayout(): WorkbenchLayoutState {
  if (typeof window === "undefined") return createDefaultLayout(layoutIds);
  try {
    const existing = deserializeLayout(
      window.localStorage.getItem(TILING_LAYOUT_STORAGE_KEY),
    );
    if (existing) return existing;
  } catch {
    // fall through to default
  }
  return createDefaultLayout(layoutIds);
}

export function LayoutStoreProvider({ children }: { children: ReactNode }) {
  const runtime = useLensRuntime();
  const [state, setState] = useState<WorkbenchLayoutState>(hydrateInitialLayout);
  const persistTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Freshest state for command callbacks that must return a value synchronously
  // (open/split) without re-creating the callback on every state change.
  const stateRef = useRef(state);
  stateRef.current = state;

  // Debounced, one-way persistence into the v2 key. Drag-resize floods state;
  // the debounce coalesces those into a single low-frequency write.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (persistTimer.current) clearTimeout(persistTimer.current);
    persistTimer.current = setTimeout(() => {
      try {
        window.localStorage.setItem(
          TILING_LAYOUT_STORAGE_KEY,
          serializeLayout(state),
        );
      } catch {
        // ignore quota / serialization failures
      }
    }, PERSIST_DEBOUNCE_MS);
    return () => {
      if (persistTimer.current) clearTimeout(persistTimer.current);
    };
  }, [state]);

  // Every state change passes through the active view's slot-lock invariant —
  // a takeover (settings) locking a region closed holds regardless of which
  // operation produced the new state. See viewSlotLocks.ts.
  const commit = useCallback(
    (updater: (prev: WorkbenchLayoutState) => WorkbenchLayoutState) => {
      setState((prev) => enforceViewSlotLocks(updater(prev), layoutIds));
    },
    [],
  );

  const focusSurface = useCallback(
    (surfaceId: string) => {
      commit((prev) => focusSurfaceOp(prev, surfaceId));
    },
    [commit],
  );

  const restoreLayout = useCallback(
    (next: WorkbenchLayoutState) => {
      uiDebug("layout", "restoreLayout (full snapshot)");
      commit(() => next);
    },
    [commit],
  );

  const openSurface = useCallback((input: SurfaceOpenInput) => {
    uiDebug(
      "layout",
      `openSurface kind=${input.kind} region=${input.regionAffinity ?? "auto"}`,
    );
    const result = openSurfaceOp(stateRef.current, input, layoutIds);
    setState(enforceViewSlotLocks(result.state, layoutIds));
    return result.surfaceId;
  }, []);

  const replaceRegionSurface = useCallback(
    (regionId: Exclude<RegionId, "left">, input: SurfaceOpenInput) => {
      uiDebug(
        "layout",
        `replaceRegionSurface region=${regionId} kind=${input.kind}`,
      );
      const result = replaceRegionSurfaceOp(
        stateRef.current,
        regionId,
        input,
        layoutIds,
      );
      setState(enforceViewSlotLocks(result.state, layoutIds));
      return result.surfaceId;
    },
    [],
  );

  const convertSurface = useCallback(
    (surfaceId: string, input: SurfaceOpenInput) => {
      const result = convertSurfaceOp(stateRef.current, surfaceId, input, layoutIds);
      setState(enforceViewSlotLocks(result.state, layoutIds));
      return result.surfaceId;
    },
    [],
  );

  const splitSurface = useCallback(
    (
      sourceSurfaceId: string,
      direction: TileDirection,
      newSurface: SurfaceOpenInput,
      placement: TilePlacement = "after",
    ) => {
      const result = splitSurfaceOp(
        stateRef.current,
        sourceSurfaceId,
        direction,
        newSurface,
        layoutIds,
        placement,
      );
      setState(enforceViewSlotLocks(result.state, layoutIds));
      return result.surfaceId;
    },
    [],
  );

  const closeSurface = useCallback(
    (surfaceId: string) => {
      commit((prev) => closeSurfaceOp(prev, surfaceId, layoutIds));
    },
    [commit],
  );

  const moveSurface = useCallback(
    (
      surfaceId: string,
      targetRegion: Exclude<RegionId, "left">,
      targetSurfaceId?: string,
    ) => {
      uiDebug("layout", `moveSurface ${surfaceId} -> ${targetRegion}`);
      commit((prev) =>
        moveSurfaceOp(prev, surfaceId, targetRegion, layoutIds, targetSurfaceId),
      );
    },
    [commit],
  );

  const resizeSplit = useCallback(
    (splitId: string, sizes: [number, number]) => {
      commit((prev) => resizeSplitOp(prev, splitId, sizes));
    },
    [commit],
  );

  const maximizeSurface = useCallback(
    (surfaceId: string) => {
      commit((prev) => maximizeSurfaceOp(prev, surfaceId));
    },
    [commit],
  );

  const restoreMaximizedSurface = useCallback(() => {
    commit((prev) => restoreMaximizedSurfaceOp(prev));
  }, [commit]);

  const openRegion = useCallback(
    (regionId: OptionalRegionId) => {
      uiDebug("layout", `openRegion ${regionId}`);
      commit((prev) => openRegionOp(prev, regionId, layoutIds));
    },
    [commit],
  );

  const closeRegion = useCallback(
    (regionId: OptionalRegionId) => {
      uiDebug("layout", `closeRegion ${regionId}`);
      commit((prev) => closeRegionOp(prev, regionId));
    },
    [commit],
  );

  const collapseRegion = useCallback(
    (regionId: OptionalRegionId) => {
      uiDebug("layout", `collapseRegion ${regionId}`);
      commit((prev) => collapseRegionOp(prev, regionId));
    },
    [commit],
  );

  const restoreRegion = useCallback(
    (regionId: OptionalRegionId) => {
      uiDebug("layout", `restoreRegion ${regionId}`);
      commit((prev) => restoreRegionOp(prev, regionId, layoutIds));
    },
    [commit],
  );

  const resizeRegion = useCallback(
    (regionId: OptionalRegionId, size: number) => {
      commit((prev) => resizeRegionOp(prev, regionId, size));
    },
    [commit],
  );

  const floatSurface = useCallback(
    (surfaceId: string, bounds?: Partial<WindowBounds>) => {
      commit((prev) => floatSurfaceOp(prev, surfaceId, layoutIds, bounds));
    },
    [commit],
  );

  const focusFloatingSurface = useCallback(
    (overlayId: string) => {
      commit((prev) => focusFloatingSurfaceOp(prev, overlayId));
    },
    [commit],
  );

  const moveFloatingOverlay = useCallback(
    (overlayId: string, bounds: WindowBounds) => {
      commit((prev) => moveFloatingOverlayOp(prev, overlayId, bounds));
    },
    [commit],
  );

  const closeFloatingSurface = useCallback(
    (overlayId: string) => {
      commit((prev) => closeFloatingSurfaceOp(prev, overlayId, layoutIds));
    },
    [commit],
  );

  const dockFloatingSurface = useCallback(
    (overlayId: string, targetRegion: Exclude<RegionId, "left">) => {
      uiDebug("layout", `dockFloatingSurface ${overlayId} -> ${targetRegion}`);
      commit((prev) =>
        dockFloatingSurfaceOp(prev, overlayId, targetRegion, layoutIds),
      );
    },
    [commit],
  );

  const openNativeSurfaceWindow = useCallback(
    async (input: NativeSurfaceWindowInput) => {
      if (!runtime.capabilities.supportsNativePaneWindows) return;
      const surface = stateRef.current.surfaces[input.surfaceId];
      if (!surface) return;
      await runtime.windows.openNativePaneWindow({
        paneId: paneContributionIdForSurfaceKind(surface.kind),
        title: input.title ?? surface.title,
      });
    },
    [runtime],
  );

  const value = useMemo<LayoutPort>(
    () => ({
      state,
      focusSurface,
      restoreLayout,
      openSurface,
      convertSurface,
      replaceRegionSurface,
      splitSurface,
      closeSurface,
      moveSurface,
      resizeSplit,
      maximizeSurface,
      restoreMaximizedSurface,
      openRegion,
      closeRegion,
      collapseRegion,
      restoreRegion,
      resizeRegion,
      floatSurface,
      focusFloatingSurface,
      moveFloatingOverlay,
      closeFloatingSurface,
      dockFloatingSurface,
      openNativeSurfaceWindow,
    }),
    [
      state,
      focusSurface,
      restoreLayout,
      openSurface,
      convertSurface,
      replaceRegionSurface,
      splitSurface,
      closeSurface,
      moveSurface,
      resizeSplit,
      maximizeSurface,
      restoreMaximizedSurface,
      openRegion,
      closeRegion,
      collapseRegion,
      restoreRegion,
      resizeRegion,
      floatSurface,
      focusFloatingSurface,
      moveFloatingOverlay,
      closeFloatingSurface,
      dockFloatingSurface,
      openNativeSurfaceWindow,
    ],
  );

  return (
    <LayoutPortContext.Provider value={value}>
      {children}
    </LayoutPortContext.Provider>
  );
}

export function useLayoutPort(): LayoutPort {
  const value = useContext(LayoutPortContext);
  if (!value) {
    throw new Error("useLayoutPort must be used inside LayoutStoreProvider");
  }
  return value;
}
