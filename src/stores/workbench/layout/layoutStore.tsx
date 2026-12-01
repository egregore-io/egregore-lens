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
  clearOrphanMaximized,
  closeFloatingSurface as closeFloatingSurfaceOp,
  cleanTransientRegions as cleanTransientRegionsOp,
  closeRegion as closeRegionOp,
  closeSurface as closeSurfaceOp,
  convertSurface as convertSurfaceOp,
  collapseRegion as collapseRegionOp,
  createDefaultLayout,
  dockFloatingSurface as dockFloatingSurfaceOp,
  enforceCompanionSurfaces,
  findLeaf,
  floatSurface as floatSurfaceOp,
  focusFloatingSurface as focusFloatingSurfaceOp,
  focusSurface as focusSurfaceOp,
  maximizeSurface as maximizeSurfaceOp,
  moveFloatingOverlay as moveFloatingOverlayOp,
  moveSurface as moveSurfaceOp,
  normalizeLayoutChatBindings,
  openFloatingSurface as openFloatingSurfaceOp,
  openRegion as openRegionOp,
  replaceRegionSurface as replaceRegionSurfaceOp,
  openSurface as openSurfaceOp,
  resizeRegion as resizeRegionOp,
  resizeSplit as resizeSplitOp,
  restoreMaximizedSurface as restoreMaximizedSurfaceOp,
  restoreRegion as restoreRegionOp,
  snapSurface as snapSurfaceOp,
  splitSurface as splitSurfaceOp,
  subscribeChatPaneBindingNormalizers,
  updateSurfaceParams as updateSurfaceParamsOp,
  type FloatingDockTarget,
  type IdFactory,
  type OptionalRegionId,
  type RegionId,
  type SurfaceOpenInput,
  type TileDirection,
  type TilePlacement,
  type WindowBounds,
  type WorkbenchLayoutState,
  assertLayoutCardinality,
  resolveSurfaceInstanceStateDefinition,
} from "@/ui/workbench/protocol";
import type { NativeSurfaceWindowInput } from "@/ports";
import { useWorkbenchEngine } from "@/stores/workbench/engine";
import {
  deserializeLayout,
  serializeLayout,
  TILING_LAYOUT_STORAGE_KEY,
} from "./persistence";
import {
  enforceViewSlotLocks,
  getActiveViewSlotLocks,
  isSlotStateAllowed,
} from "./viewSlotLocks";
import { useLayoutStatePort } from "./layoutStatePortAdapter";
import { paneContributionIdForSurface } from "@/ui/workbench/surfaces/surfacePaneIds";
import { uiDebug } from "@/lib/uiLog";
import { validateNativeSurfaceState, type NativeSurfaceStateTransfer } from "@/ui/workbench/contracts/nativeSurfaceState";
import {
  clearSurfaceRelocating,
  getPreviewPlacement,
  markSurfaceRelocating,
} from "@/stores/workbench/explorer/previewPlacement";
import { surfaceIdsInTree, type SurfaceInstance } from "@/ui/workbench/protocol";

const PERSIST_DEBOUNCE_MS = 250;
const SESSION_LAYOUT_PERSIST_DEBOUNCE_MS = 140;
export const LAYOUT_SURFACE_CLOSED_EVENT = "lens:surface-closed";
export const LAYOUT_MAIN_SURFACE_FOCUSED_EVENT = "lens:main-surface-focused";

/** Structural invariants applied to EVERY committed state: the active view's
 * slot locks, then the companion-surface contract. New invariants compose
 * here so no operation can skip them. */
function enforceLayoutInvariants(
  state: WorkbenchLayoutState,
  ids: IdFactory,
): WorkbenchLayoutState {
  return clearOrphanMaximized(
    assertLayoutCardinality(
      enforceCompanionSurfaces(enforceViewSlotLocks(state, ids), ids),
    ),
  );
}

function dispatchMainSurfaceFocused(
  before: WorkbenchLayoutState,
  after: WorkbenchLayoutState,
  surfaceId: string,
  options?: { allowNewSurface?: boolean },
): void {
  if (typeof window === "undefined") return;
  if (!options?.allowNewSurface && !before.surfaces[surfaceId]) return;
  if (before.regions.main.activeSurfaceId === after.regions.main.activeSurfaceId) {
    return;
  }
  if (after.regions.main.activeSurfaceId !== surfaceId) return;
  if (after.surfaces[surfaceId]?.regionAffinity !== "main") return;
  window.dispatchEvent(
    new CustomEvent(LAYOUT_MAIN_SURFACE_FOCUSED_EVENT, {
      detail: { surfaceId },
    }),
  );
}

function filesMountLocation(
  state: WorkbenchLayoutState,
  surfaceId: string,
): string | null {
  const overlay = state.floating.find(
    (candidate) => candidate.ref.surfaceId === surfaceId,
  );
  if (overlay) {
    return `floating:${overlay.id}`;
  }
  for (const regionId of ["main", "right", "bottom"] as const) {
    const leaf = findLeaf(state.regions[regionId].tree, surfaceId);
    if (leaf) {
      return `region:${regionId}:${leaf.id}`;
    }
  }
  return null;
}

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

export function LayoutStoreProvider({
  children,
  ephemeral = false,
  initialLayout,
  initialSurfaceState,
}: {
  children: ReactNode;
  /**
   * Detached native windows pass `ephemeral`: seed a throwaway default layout
   * and never read or write the shared persisted layout. Without this a second
   * window would hydrate + persist the same `surface-tiling-layout.v1` key as
   * the main window and could clobber the user's saved dock.
   */
  ephemeral?: boolean;
  /** Native-window-only initialization; never read from layout persistence. */
  initialLayout?: WorkbenchLayoutState;
  initialSurfaceState?: NativeSurfaceStateTransfer;
}) {
  const runtime = useLensRuntime();
  const engine = useWorkbenchEngine();
  const {
    persistSessionLayout,
    sessionId,
    sessionLayout,
    sessionLayoutHydrated,
  } = useLayoutStatePort({ enabled: !ephemeral });
  const [state, setState] = useState<WorkbenchLayoutState>(() => {
    if (!ephemeral && (initialLayout || initialSurfaceState)) {
      throw new Error("Native surface transfer requires an ephemeral layout.");
    }
    const checkedTransfer = initialSurfaceState && validateNativeSurfaceState(initialSurfaceState);
    const layout = enforceLayoutInvariants(
      initialLayout ?? (ephemeral ? createDefaultLayout(layoutIds) : hydrateInitialLayout()),
      layoutIds,
    );
    if (checkedTransfer && !layout.surfaces[checkedTransfer.surfaceId]) {
      throw new Error("Native surface transfer has no matching layout identity.");
    }
    engine.stores.surfaceState
      .getState()
      .reconcile(layout, resolveSurfaceInstanceStateDefinition);
    if (checkedTransfer) {
      engine.stores.surfaceState.getState().hydrate(checkedTransfer.surfaceId, checkedTransfer.snapshot);
    }
    return layout;
  });
  const persistTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingNativeWindows = useRef(new Set<string>());
  // Freshest state for command callbacks that must return a value synchronously
  // (open/split) without re-creating the callback on every state change.
  const stateRef = useRef(state);
  stateRef.current = state;

  // Debounced, one-way persistence into the v2 key. Drag-resize floods state;
  // the debounce coalesces those into a single low-frequency write.
  useEffect(() => {
    // Ephemeral providers (detached windows) must never write the shared key.
    if (typeof window === "undefined" || ephemeral) return;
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
  }, [state, ephemeral]);

  // Reconcile engine-owned state before publishing layout so a newly mounted
  // renderer can only ever observe a ready SurfaceInstance record.
  const reconcileThenCommit = useCallback(
    (next: WorkbenchLayoutState) => {
      const enforced = enforceLayoutInvariants(next, layoutIds);
      engine.stores.surfaceState
        .getState()
        .reconcile(enforced, resolveSurfaceInstanceStateDefinition);
      stateRef.current = enforced;
      setState(enforced);
      return enforced;
    },
    [engine],
  );

  // Every state change computes from stateRef and advances it synchronously:
  // same-tick multi-open calls cannot overwrite one another.
  const commit = useCallback(
    (updater: (prev: WorkbenchLayoutState) => WorkbenchLayoutState) =>
      reconcileThenCommit(updater(stateRef.current)),
    [reconcileThenCommit],
  );

  const commitSync = useCallback(
    (next: WorkbenchLayoutState) => reconcileThenCommit(next),
    [reconcileThenCommit],
  );

  const commitWithFilesRelocation = useCallback(
    (
      before: WorkbenchLayoutState,
      candidateSurfaceId: string | undefined,
      computeNext: () => WorkbenchLayoutState,
    ): WorkbenchLayoutState => {
      const relocatingId =
        candidateSurfaceId && before.surfaces[candidateSurfaceId]?.kind === "files"
          ? candidateSurfaceId
          : null;
      const beforeLocation = relocatingId
        ? filesMountLocation(before, relocatingId)
        : null;
      if (relocatingId) markSurfaceRelocating(relocatingId);
      let next: WorkbenchLayoutState;
      try {
        next = commitSync(computeNext());
      } catch (err) {
        if (relocatingId) clearSurfaceRelocating(relocatingId);
        throw err;
      }
      if (relocatingId) {
        const afterLocation = filesMountLocation(next, relocatingId);
        if (
          next === before ||
          afterLocation === null ||
          afterLocation === beforeLocation
        ) {
          clearSurfaceRelocating(relocatingId);
        }
      }
      return next;
    },
    [commitSync],
  );

  // When a plugin resolver registers a chatBinding normalizer after initial
  // layout restore, normalize legacy persisted bindings and collapse any
  // pre-upgrade duplicates so one chat always maps to one surface.
  useEffect(() => {
    const reconcileBindings = () => {
      const prev = stateRef.current;
      const next = normalizeLayoutChatBindings(prev);
      if (next !== prev) reconcileThenCommit(next);
    };
    reconcileBindings();
    return subscribeChatPaneBindingNormalizers(reconcileBindings);
  }, [reconcileThenCommit]);

  const focusSurface = useCallback(
    (surfaceId: string) => {
      const before = stateRef.current;
      const next = commitSync(focusSurfaceOp(before, surfaceId));
      dispatchMainSurfaceFocused(before, next, surfaceId);
    },
    [commitSync],
  );

  const restoreLayout = useCallback(
    (next: WorkbenchLayoutState) => {
      uiDebug("layout", "restoreLayout (full snapshot)");
      commit(() => normalizeLayoutChatBindings(next));
    },
    [commit],
  );

  const openSurface = useCallback(
    (input: SurfaceOpenInput) => {
      uiDebug(
        "layout",
        `openSurface kind=${input.kind} region=${input.regionAffinity ?? "auto"}`,
      );
      const before = stateRef.current;
      const result = openSurfaceOp(before, input, layoutIds);
      const next = commitSync(result.state);
      dispatchMainSurfaceFocused(before, next, result.surfaceId);
      return result.surfaceId;
    },
    [commitSync],
  );

  const updateSurfaceParams = useCallback(
    (
      surfaceId: string,
      params: Record<string, unknown>,
      options?: Parameters<typeof updateSurfaceParamsOp>[3],
    ) => {
      commit((prev) => updateSurfaceParamsOp(prev, surfaceId, params, options));
    },
    [commit],
  );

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
      commitSync(result.state);
      return result.surfaceId;
    },
    [commitSync],
  );

  const convertSurface = useCallback(
    (surfaceId: string, input: SurfaceOpenInput) => {
      const result = convertSurfaceOp(stateRef.current, surfaceId, input, layoutIds);
      commitSync(result.state);
      return result.surfaceId;
    },
    [commitSync],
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
      commitSync(result.state);
      return result.surfaceId;
    },
    [commitSync],
  );

  const closeSurface = useCallback(
    (surfaceId: string) => {
      const surface = stateRef.current.surfaces[surfaceId];
      commit((prev) => closeSurfaceOp(prev, surfaceId, layoutIds));
      if (surface && typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent(LAYOUT_SURFACE_CLOSED_EVENT, {
            detail: { surface },
          }),
        );
      }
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
      const before = stateRef.current;
      if (
        targetRegion !== "main" &&
        getActiveViewSlotLocks()[targetRegion]?.mode === "locked-closed"
      ) {
        return;
      }
      const next = commitWithFilesRelocation(before, surfaceId, () =>
        moveSurfaceOp(before, surfaceId, targetRegion, layoutIds, targetSurfaceId),
      );
      const nextMainActive = next.regions.main.activeSurfaceId;
      if (nextMainActive) {
        dispatchMainSurfaceFocused(before, next, nextMainActive, {
          allowNewSurface: true,
        });
      }
    },
    [commitWithFilesRelocation],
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

  const cleanTransientRegions = useCallback(() => {
    uiDebug("layout", "cleanTransientRegions (new-chat clean slate)");
    commit((prev) => {
      const cleaned = cleanTransientRegionsOp(prev);
      if (getPreviewPlacement() !== "pinned") return cleaned;
      const prevRight = prev.regions.right;
      const hasPinnedFilesInRight =
        prevRight.mode === "open" &&
        prevRight.tree != null &&
        surfaceIdsInTree(prevRight.tree).some(
          (id) => prev.surfaces[id]?.kind === "files",
        );
      if (!hasPinnedFilesInRight) return cleaned;
      const preservedSurfaces: Record<string, SurfaceInstance> = {};
      for (const id of surfaceIdsInTree(prevRight.tree)) {
        const surface = prev.surfaces[id];
        if (surface) preservedSurfaces[id] = surface;
      }
      return {
        ...cleaned,
        surfaces: { ...cleaned.surfaces, ...preservedSurfaces },
        regions: { ...cleaned.regions, right: prevRight },
      };
    });
  }, [commit]);

  const dockOpen = state.regions.bottom.mode === "open";
  const railOpen = state.regions.left.mode === "open";
  const sideOpen = state.regions.right.mode === "open";
  const persistSessionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restoredSessionRef = useRef<string | null>(null);
  const lastSyncedSessionRef = useRef<string | null>(null);
  const skipNextLayoutPersistRef = useRef(false);
  const lastSessionForCleanSlateRef = useRef<string | null>(null);

  useEffect(
    () => () => {
      if (persistSessionTimerRef.current != null) {
        clearTimeout(persistSessionTimerRef.current);
        persistSessionTimerRef.current = null;
      }
    },
    [],
  );

  // Clean slate on draft entry: every NEW CHAT resets the transient regions —
  // right/bottom close and drop their restorable trees (preserving T-653 pinned
  // files in right). Fires only when a session hands over to the draft.
  useEffect(() => {
    const prev = lastSessionForCleanSlateRef.current;
    lastSessionForCleanSlateRef.current = sessionId ?? null;
    if (ephemeral) return;
    if (!sessionId && prev) {
      cleanTransientRegions();
      restoredSessionRef.current = null;
    }
  }, [cleanTransientRegions, ephemeral, sessionId]);

  useEffect(() => {
    if (ephemeral) return;
    if (!sessionId || restoredSessionRef.current === sessionId) return;
    if (!sessionLayoutHydrated) return;
    const saved = sessionLayout ?? undefined;
    restoredSessionRef.current = sessionId;
    if (!saved) return;

    let next = stateRef.current;
    let slotChanged = false;
    const slots: Array<[OptionalRegionId, unknown]> = [
      ["bottom", saved.dockOpen],
      ["left", saved.railOpen],
      ["right", saved.sideOpen],
    ];
    for (const [slot, open] of slots) {
      if (typeof open !== "boolean" || !isSlotStateAllowed(slot, open)) {
        continue;
      }
      const isOpen = next.regions[slot]?.mode === "open";
      if (isOpen === open) continue;
      next = open
        ? restoreRegionOp(next, slot, layoutIds)
        : closeRegionOp(next, slot);
      slotChanged = true;
    }
    if (!slotChanged) return;

    const enforced = enforceLayoutInvariants(next, layoutIds);
    const openChanged =
      (enforced.regions.bottom.mode === "open") !== (stateRef.current.regions.bottom.mode === "open") ||
      (enforced.regions.left.mode === "open") !== (stateRef.current.regions.left.mode === "open") ||
      (enforced.regions.right.mode === "open") !== (stateRef.current.regions.right.mode === "open");
    if (openChanged) {
      skipNextLayoutPersistRef.current = true;
    }
    if (enforced !== stateRef.current) {
      engine.stores.surfaceState
        .getState()
        .reconcile(enforced, resolveSurfaceInstanceStateDefinition);
      stateRef.current = enforced;
      setState(enforced);
    }
  }, [engine, ephemeral, sessionId, sessionLayout, sessionLayoutHydrated]);

  useEffect(() => {
    if (ephemeral || !sessionId || !sessionLayoutHydrated) {
      if (persistSessionTimerRef.current != null) {
        clearTimeout(persistSessionTimerRef.current);
        persistSessionTimerRef.current = null;
      }
      lastSyncedSessionRef.current = null;
      return;
    }
    if (restoredSessionRef.current !== sessionId) {
      if (persistSessionTimerRef.current != null) {
        clearTimeout(persistSessionTimerRef.current);
        persistSessionTimerRef.current = null;
      }
      return;
    }
    if (lastSyncedSessionRef.current !== sessionId) {
      if (persistSessionTimerRef.current != null) {
        clearTimeout(persistSessionTimerRef.current);
        persistSessionTimerRef.current = null;
      }
      lastSyncedSessionRef.current = sessionId;
      return;
    }
    if (skipNextLayoutPersistRef.current) {
      skipNextLayoutPersistRef.current = false;
      return;
    }
    if (persistSessionTimerRef.current != null) {
      clearTimeout(persistSessionTimerRef.current);
    }
    persistSessionTimerRef.current = setTimeout(() => {
      persistSessionTimerRef.current = null;
      void persistSessionLayout({
        dockOpen,
        railOpen,
        sideOpen,
      }).catch(() => {});
    }, SESSION_LAYOUT_PERSIST_DEBOUNCE_MS);
  }, [
    dockOpen,
    ephemeral,
    persistSessionLayout,
    railOpen,
    sessionId,
    sessionLayoutHydrated,
    sideOpen,
  ]);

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

  const openFloatingSurface = useCallback(
    (input: SurfaceOpenInput, bounds?: Partial<WindowBounds>) => {
      uiDebug(
        "layout",
        `openFloatingSurface kind=${input.kind} region=${input.regionAffinity ?? "auto"}`,
      );
      const before = stateRef.current;
      const result = openFloatingSurfaceOp(before, input, layoutIds, bounds);
      if (result.state !== before) {
        commitSync(result.state);
      }
      return result.surfaceId;
    },
    [commitSync],
  );

  const floatSurface = useCallback(
    (surfaceId: string, bounds?: Partial<WindowBounds>) => {
      const before = stateRef.current;
      commitWithFilesRelocation(before, surfaceId, () =>
        floatSurfaceOp(before, surfaceId, layoutIds, bounds),
      );
    },
    [commitWithFilesRelocation],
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
    (overlayId: string, targetRegion: FloatingDockTarget) => {
      uiDebug("layout", `dockFloatingSurface ${overlayId} -> ${targetRegion}`);
      const before = stateRef.current;
      if (
        (targetRegion === "right" || targetRegion === "bottom") &&
        getActiveViewSlotLocks()[targetRegion]?.mode === "locked-closed"
      ) {
        return;
      }
      const overlay = before.floating.find((o) => o.id === overlayId);
      const next = commitWithFilesRelocation(before, overlay?.ref.surfaceId, () =>
        dockFloatingSurfaceOp(before, overlayId, targetRegion, layoutIds),
      );
      const nextMainActive = next.regions.main.activeSurfaceId;
      if (nextMainActive) {
        dispatchMainSurfaceFocused(before, next, nextMainActive, {
          allowNewSurface: true,
        });
      }
    },
    [commitWithFilesRelocation],
  );

  const snapSurface = useCallback(
    (surfaceId: string, target: FloatingDockTarget) => {
      uiDebug("layout", `snapSurface ${surfaceId} -> ${target}`);
      const before = stateRef.current;
      if (
        (target === "right" || target === "bottom") &&
        getActiveViewSlotLocks()[target]?.mode === "locked-closed"
      ) {
        return;
      }
      const next = commitWithFilesRelocation(before, surfaceId, () =>
        snapSurfaceOp(before, surfaceId, target, layoutIds),
      );
      const nextMainActive = next.regions.main.activeSurfaceId;
      if (nextMainActive) {
        dispatchMainSurfaceFocused(before, next, nextMainActive, {
          allowNewSurface: true,
        });
      }
    },
    [commitWithFilesRelocation],
  );

  const openNativeSurfaceWindow = useCallback(
    async (input: NativeSurfaceWindowInput) => {
      if (pendingNativeWindows.current.has(input.surfaceId)) {
        throw new Error("This surface is already being detached.");
      }
      if (!runtime.capabilities.supportsNativePaneWindows) throw new Error("Native windows are unavailable.");
      const surface = stateRef.current.surfaces[input.surfaceId];
      if (!surface) throw new Error("The surface is no longer open.");
      // The native window reconstructs from `?pane=<contributionId>`; a surface
      // whose identity no contribution id can capture would open the wrong
      // pane, so we refuse instead of round-tripping a lie. Extension surfaces
      // round-trip through their own `extension:<ext>:<surface>` contribution.
      if (!surface.detachable) throw new Error("This surface cannot be detached.");
      const record = engine.stores.surfaceState.getState().records[surface.id];
      if (!record) throw new Error(`Missing reconciled surface state: ${surface.id}`);
      const surfaceBeforeOpen = JSON.stringify(surface);
      const snapshotBeforeOpen = JSON.stringify(record.snapshot);
      pendingNativeWindows.current.add(surface.id);
      try {
        await runtime.windows.openNativePaneWindow({
        paneId: paneContributionIdForSurface(surface),
        surfaceState: validateNativeSurfaceState({ surfaceId: surface.id, snapshot: record.snapshot }),
        title: input.title ?? surface.title,
        ...(input.bounds?.width && input.bounds?.height
          ? {
              bounds: {
                width: Math.round(input.bounds.width),
                height: Math.round(input.bounds.height),
              },
            }
          : {}),
        ...(surface.sessionId !== undefined
          ? { sessionId: surface.sessionId }
          : {}),
        ...(surface.chatBinding !== undefined
          ? { chatBinding: surface.chatBinding }
          : {}),
        ...(surface.params !== undefined ? { params: surface.params } : {}),
        ...(surface.associations !== undefined
          ? { associations: surface.associations }
          : {}),
        });
        const currentSurface = stateRef.current.surfaces[surface.id];
        const currentRecord = engine.stores.surfaceState.getState().records[surface.id];
        if (!currentSurface || !currentRecord) {
          throw new Error("The source was closed while opening the detached copy; the copy may be out of date.");
        }
        if (JSON.stringify(currentSurface) !== surfaceBeforeOpen ||
            JSON.stringify(currentRecord.snapshot) !== snapshotBeforeOpen) {
          throw new Error("The surface changed while opening the detached copy. The original remains open; the copy may be out of date.");
        }
      } finally {
        pendingNativeWindows.current.delete(surface.id);
      }
    },
    [runtime, engine],
  );

  const getState = useCallback(() => stateRef.current, []);

  const value = useMemo<LayoutPort>(
    () => ({
      state,
      getState,
      focusSurface,
      restoreLayout,
      openSurface,
      updateSurfaceParams,
      convertSurface,
      replaceRegionSurface,
      splitSurface,
      closeSurface,
      moveSurface,
      resizeSplit,
      maximizeSurface,
      restoreMaximizedSurface,
      openRegion,
      cleanTransientRegions,
      closeRegion,
      collapseRegion,
      restoreRegion,
      resizeRegion,
      openFloatingSurface,
      floatSurface,
      focusFloatingSurface,
      moveFloatingOverlay,
      closeFloatingSurface,
      dockFloatingSurface,
      snapSurface,
      openNativeSurfaceWindow,
    }),
    [
      state,
      getState,
      focusSurface,
      restoreLayout,
      openSurface,
      updateSurfaceParams,
      convertSurface,
      replaceRegionSurface,
      splitSurface,
      closeSurface,
      moveSurface,
      resizeSplit,
      maximizeSurface,
      restoreMaximizedSurface,
      openRegion,
      cleanTransientRegions,
      closeRegion,
      collapseRegion,
      restoreRegion,
      resizeRegion,
      openFloatingSurface,
      floatSurface,
      focusFloatingSurface,
      moveFloatingOverlay,
      closeFloatingSurface,
      dockFloatingSurface,
      snapSurface,
      openNativeSurfaceWindow,
    ],
  );

  return (
    <LayoutPortContext.Provider value={value}>
      {children}
    </LayoutPortContext.Provider>
  );
}

/** The layout port, or null outside a LayoutStoreProvider (a surface that only sometimes opens tabs). */
export function useLayoutPortOptional(): LayoutPort | null {
  return useContext(LayoutPortContext);
}

export function useLayoutPort(): LayoutPort {
  const value = useContext(LayoutPortContext);
  if (!value) {
    throw new Error("useLayoutPort must be used inside LayoutStoreProvider");
  }
  return value;
}
