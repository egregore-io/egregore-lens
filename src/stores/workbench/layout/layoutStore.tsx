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
import {
  closeFloatingSurface as closeFloatingSurfaceOp,
  closeRegion as closeRegionOp,
  closeSurface as closeSurfaceOp,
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
import { openNativePaneWindow } from "@/stores/workbench/windows/nativeDesktop";
import type { NativeSurfaceWindowInput } from "@/ports";
import {
  deserializeLayout,
  serializeLayout,
  TILING_LAYOUT_STORAGE_KEY,
} from "./persistence";
import { migrateLegacyLayout, type LegacyLayoutInput } from "./migrateLegacyLayout";
import { paneContributionIdForSurfaceKind } from "@/ui/workbench/surfaces/surfacePaneIds";

const LEGACY_WINDOW_STORAGE_KEY = "egregore-lens.workbench-windows.v1";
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
    // fall through to migration / default
  }
  try {
    const legacyRaw = window.localStorage.getItem(LEGACY_WINDOW_STORAGE_KEY);
    if (legacyRaw) {
      const parsed = JSON.parse(legacyRaw) as LegacyLayoutInput;
      if (parsed && typeof parsed === "object" && parsed.slots) {
        return migrateLegacyLayout(parsed, layoutIds);
      }
    }
  } catch {
    // fall through to default
  }
  return createDefaultLayout(layoutIds);
}

export function LayoutStoreProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<WorkbenchLayoutState>(hydrateInitialLayout);
  const persistTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Freshest state for command callbacks that must return a value synchronously
  // (open/split) without re-creating the callback on every state change.
  const stateRef = useRef(state);
  stateRef.current = state;

  // Debounced, one-way persistence into the v2 key. Drag-resize floods state;
  // the debounce coalesces those into a single low-frequency write and never
  // touches the legacy window key.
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

  const focusSurface = useCallback((surfaceId: string) => {
    setState((prev) => focusSurfaceOp(prev, surfaceId));
  }, []);

  const openSurface = useCallback((input: SurfaceOpenInput) => {
    const result = openSurfaceOp(stateRef.current, input, layoutIds);
    setState(result.state);
    return result.surfaceId;
  }, []);

  const replaceRegionSurface = useCallback(
    (regionId: Exclude<RegionId, "left">, input: SurfaceOpenInput) => {
      const result = replaceRegionSurfaceOp(
        stateRef.current,
        regionId,
        input,
        layoutIds,
      );
      setState(result.state);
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
      setState(result.state);
      return result.surfaceId;
    },
    [],
  );

  const closeSurface = useCallback((surfaceId: string) => {
    setState((prev) => closeSurfaceOp(prev, surfaceId, layoutIds));
  }, []);

  const moveSurface = useCallback(
    (
      surfaceId: string,
      targetRegion: Exclude<RegionId, "left">,
      targetSurfaceId?: string,
    ) => {
      setState((prev) =>
        moveSurfaceOp(prev, surfaceId, targetRegion, layoutIds, targetSurfaceId),
      );
    },
    [],
  );

  const resizeSplit = useCallback(
    (splitId: string, sizes: [number, number]) => {
      setState((prev) => resizeSplitOp(prev, splitId, sizes));
    },
    [],
  );

  const maximizeSurface = useCallback((surfaceId: string) => {
    setState((prev) => maximizeSurfaceOp(prev, surfaceId));
  }, []);

  const restoreMaximizedSurface = useCallback(() => {
    setState((prev) => restoreMaximizedSurfaceOp(prev));
  }, []);

  const openRegion = useCallback((regionId: OptionalRegionId) => {
    setState((prev) => openRegionOp(prev, regionId, layoutIds));
  }, []);

  const closeRegion = useCallback((regionId: OptionalRegionId) => {
    setState((prev) => closeRegionOp(prev, regionId));
  }, []);

  const collapseRegion = useCallback((regionId: OptionalRegionId) => {
    setState((prev) => collapseRegionOp(prev, regionId));
  }, []);

  const restoreRegion = useCallback((regionId: OptionalRegionId) => {
    setState((prev) => restoreRegionOp(prev, regionId, layoutIds));
  }, []);

  const resizeRegion = useCallback(
    (regionId: OptionalRegionId, size: number) => {
      setState((prev) => resizeRegionOp(prev, regionId, size));
    },
    [],
  );

  const floatSurface = useCallback(
    (surfaceId: string, bounds?: Partial<WindowBounds>) => {
      setState((prev) => floatSurfaceOp(prev, surfaceId, layoutIds, bounds));
    },
    [],
  );

  const focusFloatingSurface = useCallback((overlayId: string) => {
    setState((prev) => focusFloatingSurfaceOp(prev, overlayId));
  }, []);

  const moveFloatingOverlay = useCallback(
    (overlayId: string, bounds: WindowBounds) => {
      setState((prev) => moveFloatingOverlayOp(prev, overlayId, bounds));
    },
    [],
  );

  const closeFloatingSurface = useCallback((overlayId: string) => {
    setState((prev) => closeFloatingSurfaceOp(prev, overlayId, layoutIds));
  }, []);

  const dockFloatingSurface = useCallback(
    (overlayId: string, targetRegion: Exclude<RegionId, "left">) => {
      setState((prev) =>
        dockFloatingSurfaceOp(prev, overlayId, targetRegion, layoutIds),
      );
    },
    [],
  );

  const openNativeSurfaceWindow = useCallback(
    async (input: NativeSurfaceWindowInput) => {
      const surface = stateRef.current.surfaces[input.surfaceId];
      if (!surface) return;
      await openNativePaneWindow({
        paneId: paneContributionIdForSurfaceKind(surface.kind),
        title: input.title ?? surface.title,
      });
    },
    [],
  );

  const value = useMemo<LayoutPort>(
    () => ({
      state,
      focusSurface,
      openSurface,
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
      openSurface,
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
