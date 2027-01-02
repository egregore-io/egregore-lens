import { useSteadyHandle } from "@/lib/steadyHandle";
import { notifySurfaceOpenRequested, notifySurfaceRevealed } from "./surfaceReveal";
import { docksIntoWholeScreen } from "./wholeScreenRail";
import { isAssetReload } from "@/lib/chunkRecovery";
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
import { useStore } from "zustand";
import type { LayoutPort } from "@/ports";
import { paneSplittingEnabled } from "@/lib/buildFeatures";
import {
  bottomPaneLostItsTerminals,
  bringSplitsTogether,
  clearOrphanMaximized,
  closeFloatingSurface as closeFloatingSurfaceOp,
  closeLeftRailPanes as closeLeftRailPanesOp,
  cleanTransientRegions as cleanTransientRegionsOp,
  closeRegion as closeRegionOp,
  closeSurface as closeSurfaceOp,
  convertSurface as convertSurfaceOp,
  collapseRegion as collapseRegionOp,
  createDefaultLayout,
  changeBesideWholeScreen,
  dockFloatingSurface as dockFloatingSurfaceOp,
  enforceCompanionSurfaces,
  floatSurface as floatSurfaceOp,
  focusFloatingSurface as focusFloatingSurfaceOp,
  focusLeftRailPane as focusLeftRailPaneOp,
  focusSurface as focusSurfaceOp,
  isBesideWholeScreen,
  healLeftRailPanes,
  maximizeSurface as maximizeSurfaceOp,
  moveFloatingOverlay as moveFloatingOverlayOp,
  moveSurface as moveSurfaceOp,
  normalizeLayoutChatBindings,
  openFloatingSurface as openFloatingSurfaceOp,
  openLeftRailPanes as openLeftRailPanesOp,
  openRegion as openRegionOp,
  pinLeftRailPane as pinLeftRailPaneOp,
  replaceRegionSurface as replaceRegionSurfaceOp,
  openTab as openTabOp,
  findSurfaceRegion,
  moveTab as moveTabOp,
  placeTab as placeTabOp,
  type TabPlace,
  adoptTab as adoptTabOp,
  releaseTab as releaseTabOp,
  createPopoutLayout,
  findOpenTab,
  sameThingInLeaf,
  type OpenTabOptions,
  type TabDropTarget,
  openSurface as openSurfaceOp,
  pairSurfaces as pairSurfacesOp,
  resizeRegion as resizeRegionOp,
  resizeSplit as resizeSplitOp,
  restoreMaximizedSurface as restoreMaximizedSurfaceOp,
  restoreRegion as restoreRegionOp,
  setLeftRailChrome as setLeftRailChromeOp,
  snapSurface as snapSurfaceOp,
  splitSurface as splitSurfaceOp,
  swapSplitCompanion as swapSplitCompanionOp,
  subscribeChatPaneBindingNormalizers,
  unpairSurface as unpairSurfaceOp,
  updateLeftRailPaneParams as updateLeftRailPaneParamsOp,
  updateSurfaceParams as updateSurfaceParamsOp,
  type FloatingDockTarget,
  type IdFactory,
  type LeftRailChromeMode,
  type LeftRailDomain,
  type OpenPaneInput,
  type OptionalRegionId,
  type PaneParams,
  type RegionId,
  type SurfaceCompanionOwner,
  type SurfaceOpenInput,
  type SurfaceUpdateOptions,
  type TileDirection,
  type TileNode,
  type TilePlacement,
  type WindowBounds,
  type WorkbenchLayoutState,
  type WorkbenchPane,
  assertLayoutCardinality,
  resolveSurfaceInstanceStateDefinition,
} from "@/ui/workbench/protocol";
import { getRegisteredExtensionSurface } from "@/stores/extensions/extensionHost";
import { useWorkbenchEngine } from "@/stores/workbench/engine";
import {
  bindRailShellLayoutSink,
  syncRailShellFromLayout,
} from "@/stores/workbench/railShell";
import {
  deserializeLayout,
  migrateLegacyLeftRailOnBoot,
  serializeLayout,
  TILING_LAYOUT_STORAGE_KEY,
} from "./persistence";
import {
  enforceViewSlotLocks,
  getActiveViewSlotLocks,
  isSlotStateAllowed,
} from "./viewSlotLocks";
import { useLayoutStatePort } from "./layoutStatePortAdapter";
import { uiDebug } from "@/lib/uiLog";
import {
  clearSurfaceRelocating,
  getPreviewPlacement,
  setPreviewPlacement,
  markSurfaceRelocating,
  markSurfaceSuspended,
  retireSuspendedFilesSurface,
} from "@/stores/workbench/explorer/previewPlacement";
import { leafTabIds, mainPaneLeaf, surfaceIdsInTree, windowTabIds, type SurfaceInstance } from "@/ui/workbench/protocol";
import {
  MAIN_WINDOW_ID,
  findOpenTabInOtherWindows,
  focusTabInWindow,
  isPopoutWindowId,
  osWindowsAvailable,
  readWindowLayout,
  windowSurfaceStateStorageKey,
  writeWindowLayout,
} from "@/stores/workbench/windows/osWindows";
import { registerTabStateCarrier } from "@/stores/workbench/windows/tabStateCarriers";
import { mergeTransferredSurfaceState } from "@/stores/workbench/engine/mergeTransferredSurfaceState";
import type { JsonObject } from "@/ui/workbench/contracts/surfaceInstanceState";
import {
  deliberateMainTabActive,
  noteDeliberateMainTabTarget,
  onDeliberateMainTab,
} from "./deliberateMainTab";
import { LAYOUT_SURFACE_CLOSED_EVENT } from "./surfaceReveal";

const PERSIST_DEBOUNCE_MS = 250;
const SESSION_LAYOUT_PERSIST_DEBOUNCE_MS = 140;

function tileTreeStructureKey(node: TileNode | null | undefined): string {
  if (!node) return "";
  if (node.type === "leaf") {
    return `L:${node.id}:${node.surfaceId}:${(node.tabSurfaceIds ?? []).join(",")}`;
  }
  return `S:${node.id}:${node.direction}:(${tileTreeStructureKey(node.children[0])}|${tileTreeStructureKey(node.children[1])})`;
}

/** Structural key ignoring pure drag-resize geometry so tab/whole-screen changes
 * persist immediately at commit while drag-resizing stays debounced. */
function layoutStructureKey(state: WorkbenchLayoutState): string {
  const regions = (["left", "main", "right", "bottom"] as const)
    .map((id) => {
      const r = state.regions[id];
      const leftMeta =
        id === "left"
          ? `:lp=${(r.leftPanes ?? []).map((p) => p.id).join(",")}:al=${r.activeLeftPaneId ?? ""}:cm=${r.chromeMode ?? ""}:rd=${r.railDomain ?? ""}`
          : "";
      return `${id}:${r.mode}:${r.activeSurfaceId ?? ""}:${r.previousActiveSurfaceId ?? ""}:${tileTreeStructureKey(r.tree)}:${tileTreeStructureKey(r.previousTree)}${leftMeta}`;
    })
    .join(";");
  const max = state.maximized
    ? `${state.maximized.regionId}:${state.maximized.surfaceId}:${(state.maximized.wholeScreenRestore?.dockedRightSurfaceIds ?? []).join(",")}:${(state.maximized.wholeScreenRestore?.stashedRightSurfaceIds ?? []).join(",")}`
    : "";
  const floating = state.floating.map((f) => `${f.id}:${f.ref.surfaceId}`).join(",");
  return `${state.activeRegionId}:${state.activeSurfaceId}|${regions}|${max}|${floating}`;
}
export { LAYOUT_SURFACE_CLOSED_EVENT };
export const LAYOUT_MAIN_SURFACE_FOCUSED_EVENT = "lens:main-surface-focused";

function leftRailCompanionOwnerOf(
  pane: WorkbenchPane,
): SurfaceCompanionOwner | null {
  if (pane.kind !== "extension" || !pane.extensionId) return null;
  const surfaceId = pane.extensionSurfaceId ?? pane.surfaceId;
  if (!surfaceId) return null;
  const companionOf = getRegisteredExtensionSurface(
    pane.extensionId,
    surfaceId,
  )?.surface.companionOf;
  return companionOf
    ? { extensionId: pane.extensionId, extensionSurfaceId: companionOf }
    : null;
}

/** Structural invariants applied to EVERY committed state: the active view's
 * slot locks, the companion-surface contract, and left-rail companion healing.
 * New invariants compose here so no operation can skip them. */
function enforceLayoutInvariants(
  state: WorkbenchLayoutState,
  ids: IdFactory,
): WorkbenchLayoutState {
  if (!paneSplittingEnabled && bottomPaneLostItsTerminals(state)) state = bringSplitsTogether(state);
  const locked = enforceViewSlotLocks(state, ids);
  const companioned = enforceCompanionSurfaces(locked, ids);
  const leftHealed = healLeftRailPanes(companioned, leftRailCompanionOwnerOf, {
    allowEmpty: getActiveViewSlotLocks().left?.mode === "locked-closed",
  });
  return clearOrphanMaximized(assertLayoutCardinality(leftHealed));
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

function findVisibleFilesPathInTree(
  node: TileNode | null,
  surfaceId: string,
  activeSurfaceId: string | null,
  maximizedSurfaceId: string | undefined,
  path: string,
): string | null {
  if (!node) return null;
  if (node.type === "leaf") {
    const tabs = node.tabSurfaceIds?.length
      ? node.tabSurfaceIds
      : [node.surfaceId];
    const visibleSurfaceId =
      maximizedSurfaceId && tabs.includes(maximizedSurfaceId)
        ? maximizedSurfaceId
        : activeSurfaceId && tabs.includes(activeSurfaceId)
          ? activeSurfaceId
          : node.surfaceId;
    return visibleSurfaceId === surfaceId ? path : null;
  }
  return (
    findVisibleFilesPathInTree(
      node.children[0],
      surfaceId,
      activeSurfaceId,
      maximizedSurfaceId,
      `${path}/0`,
    ) ??
    findVisibleFilesPathInTree(
      node.children[1],
      surfaceId,
      activeSurfaceId,
      maximizedSurfaceId,
      `${path}/1`,
    )
  );
}

/**
 * Exact React mount path of a currently rendered `files` surface, or `null`
 * when it is hidden (inactive background tab or closed/collapsed region).
 * Tracks split-tree position (`0`/`1` ancestry) so wrapping/unwrapping a leaf
 * in a split or moving between leaves is detected as a remount.
 */
function filesMountPath(
  state: WorkbenchLayoutState,
  surfaceId: string,
): string | null {
  const overlay = state.floating.find(
    (candidate) => candidate.ref.surfaceId === surfaceId,
  );
  if (overlay) {
    return `floating:${overlay.id}`;
  }
  const maximizedSurfaceId = state.maximized?.surfaceId;
  for (const regionId of ["main", "right", "bottom"] as const) {
    const region = state.regions[regionId];
    if (region.mode !== "open" && maximizedSurfaceId !== surfaceId) continue;
    const treePath = findVisibleFilesPathInTree(
      region.tree,
      surfaceId,
      region.activeSurfaceId,
      maximizedSurfaceId,
      "",
    );
    if (treePath !== null) {
      return `region:${regionId}:${treePath}`;
    }
  }
  return null;
}

/**
 * Hand off visit + binary staging state for EVERY `files` surface whose React
 * mount lifecycle changes across a layout commit:
 * - removed from layout -> retire any suspended snapshot & discard held grant;
 * - mounted -> mounted at a different React tree path -> mark relocating;
 * - mounted -> hidden (background tab / collapsed rail, still in layout) -> mark suspended.
 */
function reconcileFilesSurfaceHandoff(
  before: WorkbenchLayoutState,
  after: WorkbenchLayoutState,
): void {
  if (before === after) return;
  for (const surface of Object.values(before.surfaces)) {
    if (surface.kind !== "files") continue;
    const id = surface.id;
    const stillInLayout = after.surfaces[id]?.kind === "files";
    if (!stillInLayout) {
      retireSuspendedFilesSurface(id);
      clearSurfaceRelocating(id);
      continue;
    }
    const beforePath = filesMountPath(before, id);
    const afterPath = filesMountPath(after, id);
    if (beforePath !== null && afterPath !== null) {
      if (afterPath !== beforePath) {
        markSurfaceRelocating(id);
      }
    } else if (beforePath !== null && afterPath === null) {
      markSurfaceSuspended(id);
    }
  }
}

const layoutIds: IdFactory = (prefix) => {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Math.floor(performance.now())}-${(layoutIdCounter += 1)}`;
};
let layoutIdCounter = 0;

/** The one place that decides where the right is: in the rail of the window that has the whole
 * screen, when it has one, else in the normal arrangement. */
function change(
  before: WorkbenchLayoutState,
  run: (state: WorkbenchLayoutState) => WorkbenchLayoutState,
): WorkbenchLayoutState {
  return docksIntoWholeScreen(before) ? changeBesideWholeScreen(before, run) : run(before);
}

/** The normal rail opens behind a window that has the whole screen and a rail of its own. */
function openBehind(
  before: WorkbenchLayoutState,
  regionId: OptionalRegionId,
  run: (state: WorkbenchLayoutState) => WorkbenchLayoutState,
): WorkbenchLayoutState {
  return regionId === "right" && docksIntoWholeScreen(before)
    ? { ...run({ ...before, maximized: null }), maximized: before.maximized }
    : run(before);
}

/** The rail of the whole screen opens on what was put there. */
function showBesideWholeScreen(state: WorkbenchLayoutState): void {
  if (isBesideWholeScreen(state, state.activeSurfaceId)) notifySurfaceOpenRequested({ surfaceId: state.activeSurfaceId });
}

const LayoutPortContext = createContext<LayoutPort | null>(null);
const LayoutOnPressContext = createContext<LayoutPort | null>(null);

function hydrateInitialLayout(windowId: string = MAIN_WINDOW_ID): WorkbenchLayoutState {
  if (isPopoutWindowId(windowId)) {
    // a pop-out reads only its own saved layout (never the main window's). A
    // layout its storage lost comes back from Lens main's mirror after boot.
    if (typeof window === "undefined") return createPopoutLayout(layoutIds);
    try {
      const saved = deserializeLayout(readWindowLayout(windowId));
      if (saved) return { ...saved, regions: { ...saved.regions, left: { ...saved.regions.left, mode: "closed" } } };
    } catch {
      // fall through to a fresh pop-out layout
    }
    return createPopoutLayout(layoutIds);
  }
  if (typeof window === "undefined") return createDefaultLayout(layoutIds);
  try {
    const existing = deserializeLayout(
      window.localStorage.getItem(TILING_LAYOUT_STORAGE_KEY),
      { resumeActivePage: isAssetReload() && document.documentElement.hasAttribute("data-lens-phone") },
    );
    if (existing) {
      return migrateLegacyLeftRailOnBoot(
        existing,
        window.localStorage,
        leftRailCompanionOwnerOf,
      );
    }
  } catch {
    // fall through to default
  }
  const fresh = createDefaultLayout(layoutIds);
  const seedForMigration: WorkbenchLayoutState = {
    ...fresh,
    regions: {
      ...fresh.regions,
      left: {
        ...fresh.regions.left,
        leftPanes: undefined,
        activeLeftPaneId: undefined,
        chromeMode: undefined,
        railDomain: undefined,
      },
    },
  };
  try {
    return migrateLegacyLeftRailOnBoot(
      seedForMigration,
      window.localStorage,
      leftRailCompanionOwnerOf,
      "spine",
    );
  } catch {
    return fresh;
  }
}

export function LayoutStoreProvider({
  children,
  ephemeral = false,
  initialLayout,
  windowId = MAIN_WINDOW_ID,
}: {
  children: ReactNode;
  /** Seed a throwaway layout without reading or writing persisted layout storage. */
  ephemeral?: boolean;
  initialLayout?: WorkbenchLayoutState;
  /** the OS window this layout belongs to (each window has its own). */
  windowId?: string;
}) {
  const engine = useWorkbenchEngine();
  const popout = isPopoutWindowId(windowId);
  const surfaceStateKey = windowSurfaceStateStorageKey(windowId);
  // a pop-out's layout is its own: it neither restores nor saves the per-session
  // rail state, nor drives the main window's rail shell or new-chat clean slate.
  const sessionScoped = !ephemeral && !popout;
  const {
    persistSessionLayout,
    sessionId,
    sessionLayout,
    sessionLayoutHydrated,
  } = useLayoutStatePort({ enabled: sessionScoped });
  const [surfaceStore] = useState(() => {
    const layout = enforceLayoutInvariants(
      initialLayout ??
        (ephemeral
          ? popout ? createPopoutLayout(layoutIds) : createDefaultLayout(layoutIds)
          : hydrateInitialLayout(windowId)),
      layoutIds,
    );
    if (typeof window !== "undefined" && !ephemeral) {
      try {
        engine.stores.surfaceState
          .getState()
          .loadPersistedSnapshots(window.localStorage.getItem(surfaceStateKey));
      } catch {
        // ignore storage read failures
      }
    }
    engine.stores.surfaceState
      .getState()
      .reconcile(layout, resolveSurfaceInstanceStateDefinition);
    return engine.stores.surfaceState;
  });
  // External-store updates run synchronously even during transitions. Keep
  // structural layout and the records used by its children on one snapshot.
  const state = useStore(surfaceStore, slice => slice.layout!);
  const persistTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPersistRef = useRef<(() => void) | null>(null);
  // a pop-out that is closing stops saving: its tabs now live in another window.
  const persistenceSuspended = useRef(false);
  // Freshest state for command callbacks that must return a value synchronously
  // (open/split) without re-creating the callback on every state change.
  const stateRef = useMemo(() => ({
    get current() { return surfaceStore.getState().layout!; },
  }), [surfaceStore]);

  // Debounced, one-way persistence into the revision 2 key. Drag-resize floods state;
  // the debounce coalesces those into a single low-frequency write.
  useEffect(() => {
    // Ephemeral providers (detached windows) must never write the shared key.
    if (typeof window === "undefined" || ephemeral) return;
    if (persistTimer.current) clearTimeout(persistTimer.current);
    const persist = () => {
      persistTimer.current = null;
      pendingPersistRef.current = null;
      if (persistenceSuspended.current) return;
      try {
        // each OS window saves under its own key; this session's copy wins
        // over a failed write (the pattern), and a pop-out mirrors to Lens main.
        // Never overwrite a pop-out's persisted layout with an empty filler-only boot layout.
        if (!popout || windowTabIds(stateRef.current).length > 0) {
          writeWindowLayout(windowId, serializeLayout(stateRef.current));
        }
        window.localStorage.setItem(
          surfaceStateKey,
          engine.stores.surfaceState.getState().serializePersistedSnapshots(),
        );
      } catch {
        // ignore quota / serialization failures
      }
    };
    pendingPersistRef.current = persist;
    persistTimer.current = setTimeout(persist, PERSIST_DEBOUNCE_MS);
    window.addEventListener("lens:before-asset-reload", persist);
    window.addEventListener("beforeunload", persist);
    window.addEventListener("pagehide", persist);
    return () => {
      window.removeEventListener("lens:before-asset-reload", persist);
      window.removeEventListener("beforeunload", persist);
      window.removeEventListener("pagehide", persist);
      if (persistTimer.current) clearTimeout(persistTimer.current);
    };
  }, [state, ephemeral, engine, windowId, surfaceStateKey]);

  // Flush any pending debounced layout write on unmount so closing, reloading,
  // or updating Lens within 250ms of a tab change never drops tabs.
  useEffect(() => {
    return () => {
      if (persistTimer.current) {
        clearTimeout(persistTimer.current);
        persistTimer.current = null;
      }
      pendingPersistRef.current?.();
    };
  }, []);

  // Persist right-drawer surface instance state (Browser tabs/URL/scroll,
  // Mock-ups set/page/Notes mode, Files open files/expanded folders/selection)
  // whenever any surface patches its state, so Lens restarts restore it even
  // when layout structure itself did not change.
  useEffect(() => {
    if (typeof window === "undefined" || ephemeral) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (persistenceSuspended.current) return;
      try {
        window.localStorage.setItem(
          surfaceStateKey,
          engine.stores.surfaceState.getState().serializePersistedSnapshots(),
        );
      } catch {
        // ignore quota / serialization failures
      }
    };
    const unsub = engine.stores.surfaceState.subscribe(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, PERSIST_DEBOUNCE_MS);
    });
    window.addEventListener("lens:before-asset-reload", flush);
    window.addEventListener("beforeunload", flush);
    window.addEventListener("pagehide", flush);
    return () => {
      unsub();
      window.removeEventListener("lens:before-asset-reload", flush);
      window.removeEventListener("beforeunload", flush);
      window.removeEventListener("pagehide", flush);
      if (timer) flush();
    };
  }, [engine, ephemeral, surfaceStateKey]);

  // Reconcile engine-owned state before publishing layout so a newly mounted
  // renderer can only ever observe a ready SurfaceInstance record.
  const reconcileThenCommit = useCallback(
    (next: WorkbenchLayoutState) => {
      const before = stateRef.current;
      const enforced = enforceLayoutInvariants(next, layoutIds);
      reconcileFilesSurfaceHandoff(before, enforced);
      engine.stores.surfaceState
        .getState()
        .reconcile(enforced, resolveSurfaceInstanceStateDefinition);
      // Persist structural changes (tabs, active tab, whole-screen, docked right
      // surfaces) immediately at commit so a hard crash inside the 250ms
      // drag-resize debounce never loses right-rail tabs.
      if (
        !ephemeral &&
        typeof window !== "undefined" &&
        !persistenceSuspended.current &&
        layoutStructureKey(enforced) !== layoutStructureKey(before)
      ) {
        if (persistTimer.current) {
          clearTimeout(persistTimer.current);
          persistTimer.current = null;
        }
        pendingPersistRef.current = null;
        try {
          if (!popout || windowTabIds(enforced).length > 0) {
            writeWindowLayout(windowId, serializeLayout(enforced));
          }
          window.localStorage.setItem(
            surfaceStateKey,
            engine.stores.surfaceState.getState().serializePersistedSnapshots(),
          );
        } catch {
          // ignore quota / serialization failures
        }
      }
      return enforced;
    },
    [engine, ephemeral, popout, surfaceStateKey, windowId],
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
      _before: WorkbenchLayoutState,
      _candidateSurfaceId: string | undefined,
      computeNext: () => WorkbenchLayoutState,
    ): WorkbenchLayoutState => commitSync(computeNext()),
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
      // A window that is large in the right rail itself hands its size to the tab chosen there.
      const focused = before.maximized?.regionId === "right" || isBesideWholeScreen(before, surfaceId)
        ? focusSurfaceOp(before, surfaceId)
        : change(before, (state) => focusSurfaceOp(state, surfaceId));
      if (focused === before) {
        showBesideWholeScreen(before);
        noteDeliberateMainTabTarget(surfaceId);
        return;
      }
      const next = commitSync(focused);
      showBesideWholeScreen(next);
      dispatchMainSurfaceFocused(before, next, surfaceId);
      noteDeliberateMainTabTarget(surfaceId);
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
      let surfaceId = "";
      const next = commitSync(change(before, (state) => {
        const result = openSurfaceOp(state, input, layoutIds);
        surfaceId = result.surfaceId;
        return result.state;
      }));
      dispatchMainSurfaceFocused(before, next, surfaceId);
      // An explicit open is a reveal intent even when the surface is already
      // the selected one (the narrow form brings a stepped-aside rail back).
      notifySurfaceOpenRequested({ surfaceId });
      return surfaceId;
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

  // (story 4): one instance per thing across OS windows. An open of
  // something this window does not hold, but another window does, brings that window
  // forward with the tab focused instead of opening a second copy here.
  const jumpToOtherWindow = useCallback(
    (input: SurfaceOpenInput): boolean => {
      if (ephemeral || !osWindowsAvailable() || input.regionClaim === "exclusive") return false;
      if (findOpenTab(stateRef.current, input)) return false;
      const hit = findOpenTabInOtherWindows(input, windowId);
      if (!hit) return false;
      return focusTabInWindow(hit.windowId, hit.surface.id);
    },
    [ephemeral, windowId],
  );

  const replaceRegionSurface = useCallback(
    (regionId: Exclude<RegionId, "left">, input: SurfaceOpenInput) => {
      uiDebug(
        "layout",
        `replaceRegionSurface region=${regionId} kind=${input.kind}`,
      );
      if (regionId === "main" && jumpToOtherWindow(input)) return "";
      const before = stateRef.current;
      const result = replaceRegionSurfaceOp(
        before,
        regionId,
        input,
        layoutIds,
      );
      commitSync(result.state);
      // In the work area this is a tab open: an open that found the
      // thing already open is a jump to its tab.
      if (
        regionId === "main" &&
        result.surfaceId &&
        before.surfaces[result.surfaceId] &&
        input.regionClaim !== "exclusive"
      ) {
        notifySurfaceRevealed(result.surfaceId);
      }
      return result.surfaceId;
    },
    [commitSync, jumpToOtherWindow],
  );

  const openTab = useCallback(
    (input: SurfaceOpenInput, requested?: OpenTabOptions) => {
      // inside "Open as tab in main" the same open tabs in.
      const options: OpenTabOptions = {
        ...requested,
        // Phone Back focuses a live tab, never reconstructs a disposed pane.
        ...(deliberateMainTabActive() || (typeof document !== "undefined" && document.documentElement.hasAttribute("data-lens-phone"))
          ? { asTab: true } : {}),
        // railfix r3: a rail default floats when the view keeps Right closed.
        rightRailLockedClosed: getActiveViewSlotLocks().right?.mode === "locked-closed",
      };
      uiDebug("layout", `openTab kind=${input.kind} target=${options?.target ?? "default"}${options?.asTab ? " as-tab" : ""}`);
      if (jumpToOtherWindow(input)) return "";
      const before = stateRef.current;
      let result!: ReturnType<typeof openTabOp>;
      const next = commitSync(change(before, (state) => {
        result = openTabOp(state, input, layoutIds, options);
        // Asked for the rail of the whole screen, a tab that is open behind it comes there.
        return options.target === "rail" && docksIntoWholeScreen(before) && result.surfaceId !== before.maximized?.surfaceId &&
          findSurfaceRegion(result.state, result.surfaceId) === "main"
          ? moveSurfaceOp(result.state, result.surfaceId, "right", layoutIds)
          : result.state;
      }));
      if (result.surfaceId) {
        noteDeliberateMainTabTarget(result.surfaceId);
        dispatchMainSurfaceFocused(before, next, result.surfaceId, { allowNewSurface: true });
        notifySurfaceOpenRequested({ surfaceId: result.surfaceId });
        if (result.jumped) notifySurfaceRevealed(result.surfaceId);
      }
      return result.surfaceId;
    },
    [commitSync, jumpToOtherWindow],
  );

  // (story 4): tabs arriving from another OS window (same surface ids, or merged onto an
  // existing surface of the same kind) and tabs that have left for one.
  const adoptTabTransfers = useCallback(
    (inputs: SurfaceOpenInput[]) => {
      const before = stateRef.current;
      const seenTargets = new Set(Object.keys(before.surfaces));
      let next = before;
      const adopted: Array<{ sourceId: string; targetId: string; merged: boolean }> = [];
      for (const input of inputs) {
        const result = adoptTabOp(next, input, layoutIds, { replaceFiller: popout });
        next = result.state;
        if (result.surfaceId) {
          const merged = seenTargets.has(result.surfaceId);
          seenTargets.add(result.surfaceId);
          adopted.push({
            sourceId: input.surfaceId ?? result.surfaceId,
            targetId: result.surfaceId,
            merged,
          });
        }
      }
      if (next !== before) {
        const committed = commitSync(next);
        const last = adopted[adopted.length - 1]?.targetId;
        if (last) {
          dispatchMainSurfaceFocused(before, committed, last, { allowNewSurface: true });
          notifySurfaceOpenRequested({ surfaceId: last });
        }
      }
      return adopted;
    },
    [commitSync, popout],
  );

  const adoptTabs = useCallback(
    (inputs: SurfaceOpenInput[]) => adoptTabTransfers(inputs).map((entry) => entry.targetId),
    [adoptTabTransfers],
  );

  const releaseTabs = useCallback(
    (surfaceIds: string[]) => {
      commit((prev) => surfaceIds.reduce((acc, id) => releaseTabOp(acc, id, layoutIds), prev));
    },
    [commit],
  );

  const suspendPersistence = useCallback((options?: { discard?: boolean }) => {
    if (persistTimer.current) clearTimeout(persistTimer.current);
    // Save what the window holds now (Lens main's fallback close adopts it), then stop.
    // An emptied pop-out closing itself (discard) has nothing left to save.
    if (!options?.discard && !ephemeral && !persistenceSuspended.current && typeof window !== "undefined") {
      try {
        writeWindowLayout(windowId, serializeLayout(stateRef.current));
      } catch {
        // ignore serialization failures
      }
    }
    persistenceSuspended.current = true;
  }, [ephemeral, windowId]);

  const resumePersistence = useCallback(() => {
    const wasSuspended = persistenceSuspended.current;
    persistenceSuspended.current = false;
    // Flush the current layout immediately when recovering from a partial or failed close
    // transfer so already-released batches are never resurrected on a later fallback close.
    if (
      wasSuspended &&
      !ephemeral &&
      typeof window !== "undefined" &&
      (!popout || windowTabIds(stateRef.current).length > 0)
    ) {
      try {
        writeWindowLayout(windowId, serializeLayout(stateRef.current));
      } catch {
        // ignore serialization failures
      }
    }
  }, [ephemeral, popout, windowId]);

  // A tab's engine-owned surface state (a Files tab's open files, a Browser tab's pages)
  // goes with it to another window (Gate W's surface-state transfer, reused).
  useEffect(() => {
    if (ephemeral) return undefined;
    return registerTabStateCarrier({
      id: "surface-state",
      export: (surface) => engine.stores.surfaceState.getState().records[surface.id]?.snapshot,
      import: (surface, value, options) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return;
        const slice = engine.stores.surfaceState.getState();
        const existingRecord = slice.records[surface.id];
        if (!existingRecord) return;
        const incoming = value as JsonObject;
        const nextSnapshot = options?.merge
          ? mergeTransferredSurfaceState(surface.kind, existingRecord.snapshot, incoming)
          : incoming;
        slice.hydrate(surface.id, nextSnapshot);
      },
      release: () => undefined,
    });
  }, [engine, ephemeral]);

  const moveTab = useCallback(
    (surfaceId: string, target: TabDropTarget) => {
      uiDebug("layout", `moveTab ${surfaceId} -> ${target.kind}:${target.leafId}`);
      const before = stateRef.current;
      // dropped onto a pane that already holds the same thing,
      // the pane's own tab is focused and flashes; the duplicate closes.
      const moved = before.surfaces[surfaceId];
      const twin = target.kind === "tab" && moved ? sameThingInLeaf(before, target.leafId, moved) : null;
      const next = commitSync(moveTabOp(before, surfaceId, target, layoutIds));
      const shown = twin && !next.surfaces[surfaceId] ? twin : surfaceId;
      dispatchMainSurfaceFocused(before, next, shown, { allowNewSurface: true });
      if (shown !== surfaceId) notifySurfaceRevealed(shown);
    },
    [commitSync],
  );

  const placeTab = useCallback(
    (surfaceId: string, place: TabPlace) => {
      // By hand, by keyboard or by menu: a side the view keeps shut takes no tab.
      if (place.region === "right" && getActiveViewSlotLocks().right?.mode === "locked-closed") return;
      const before = stateRef.current;
      const from = findSurfaceRegion(before, surfaceId);
      const placed = placeTabOp(before, surfaceId, place, layoutIds);
      if (placed === before) return;
      const next = commitSync(placed);
      // Files opened from now on go where the person put them.
      if (before.surfaces[surfaceId]?.kind === "files" && from !== place.region) {
        setPreviewPlacement(place.region === "main" ? "center" : getPreviewPlacement() === "pinned" ? "pinned" : "right");
      }
      const shown = next.surfaces[surfaceId] ? surfaceId : next.activeSurfaceId;
      if (!shown) return;
      if (place.region === "main") dispatchMainSurfaceFocused(before, next, shown, { allowNewSurface: true });
      if (shown !== surfaceId) notifySurfaceRevealed(shown);
    },
    [commitSync],
  );

  // "Open as tab in main" of a thing already open elsewhere: the
  // open focused it where it lives; move it into main's pane as a tab.
  useEffect(
    () =>
      onDeliberateMainTab((surfaceId) => {
        const state = stateRef.current;
        const leaf = mainPaneLeaf(state);
        if (!leaf || !state.surfaces[surfaceId] || leafTabIds(leaf).includes(surfaceId)) return;
        moveTab(surfaceId, { kind: "tab", leafId: leaf.id });
      }),
    [moveTab],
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

  const pairSurface = useCallback(
    (
      sourceSurfaceId: string,
      companionSurfaceId: string,
      direction: TileDirection,
    ) => {
      commit((prev) =>
        pairSurfacesOp(prev, sourceSurfaceId, companionSurfaceId, direction, layoutIds),
      );
    },
    [commit],
  );

  const swapSplitCompanion = useCallback(
    (splitId: string, nextSurfaceId: string) => {
      commit((prev) =>
        swapSplitCompanionOp(prev, splitId, nextSurfaceId, layoutIds),
      );
    },
    [commit],
  );

  const unpairSurface = useCallback(
    (companionSurfaceId: string) => {
      commit((prev) => unpairSurfaceOp(prev, companionSurfaceId));
    },
    [commit],
  );

  const closeSurface = useCallback(
    (surfaceId: string) => {
      const before = stateRef.current;
      const surface = before.surfaces[surfaceId];
      if (surface?.kind === "files" && before.regions.main.activeSurfaceId === surfaceId) {
        const next = commitSync(closeSurfaceOp(before, surfaceId, layoutIds));
        if (next.regions.main.activeSurfaceId) {
          dispatchMainSurfaceFocused(before, next, next.regions.main.activeSurfaceId, { allowNewSurface: true });
        }
      } else {
        commit((prev) => closeSurfaceOp(prev, surfaceId, layoutIds));
      }
      if (surface && typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent(LAYOUT_SURFACE_CLOSED_EVENT, {
            detail: { surface },
          }),
        );
      }
    },
    [commit, commitSync],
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
        change(before, (state) => moveSurfaceOp(state, surfaceId, targetRegion, layoutIds, targetSurfaceId)),
      );
      showBesideWholeScreen(next);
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
      commit((prev) => openBehind(prev, regionId, (state) => openRegionOp(state, regionId, layoutIds)));
      notifySurfaceOpenRequested({ regionId });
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

  // Draft entry closes the transient bottom dock without wiping the right
  // drawer's open tabs/state (Browser, Mock-ups, Files).
  useEffect(() => {
    const prev = lastSessionForCleanSlateRef.current;
    lastSessionForCleanSlateRef.current = sessionId ?? null;
    if (!sessionScoped) return;
    if (!sessionId && prev) {
      commit((current) => closeRegionOp(current, "bottom"));
      restoredSessionRef.current = null;
    }
  }, [commit, sessionScoped, sessionId]);

  useEffect(() => {
    if (!sessionScoped) return;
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
      // Never let a stale per-session sideOpen override a stashed right rail
      // or exit whole-screen mode while a non-right surface holds whole-screen.
      if (slot === "right" && next.maximized && next.maximized.regionId !== "right") {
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
      reconcileFilesSurfaceHandoff(stateRef.current, enforced);
      engine.stores.surfaceState
        .getState()
        .reconcile(enforced, resolveSurfaceInstanceStateDefinition);
    }
  }, [engine, sessionScoped, sessionId, sessionLayout, sessionLayoutHydrated]);

  useEffect(() => {
    if (!sessionScoped || !sessionId || !sessionLayoutHydrated) {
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
    sessionScoped,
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
      commit((prev) => openBehind(prev, regionId, (state) => restoreRegionOp(state, regionId, layoutIds)));
      notifySurfaceOpenRequested({ regionId });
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
      const before = stateRef.current;
      const focused = focusFloatingSurfaceOp(before, overlayId);
      if (focused === before) return;
      commitSync(focused);
    },
    [commitSync],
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
        change(before, (state) => dockFloatingSurfaceOp(state, overlayId, targetRegion, layoutIds)),
      );
      showBesideWholeScreen(next);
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
        change(before, (state) => snapSurfaceOp(state, surfaceId, target, layoutIds)),
      );
      showBesideWholeScreen(next);
      const nextMainActive = next.regions.main.activeSurfaceId;
      if (nextMainActive) {
        dispatchMainSurfaceFocused(before, next, nextMainActive, {
          allowNewSurface: true,
        });
      }
    },
    [commitWithFilesRelocation],
  );

  const openLeftRailPanes = useCallback(
    (inputs: OpenPaneInput[], closePaneIds?: string[]) => {
      let opened: string[] = [];
      commit((prev) => {
        const result = openLeftRailPanesOp(prev, inputs, closePaneIds, layoutIds);
        opened = result.paneIds;
        return result.state;
      });
      return opened;
    },
    [commit],
  );

  const closeLeftRailPanes = useCallback(
    (paneIds: string[]) => {
      commit((prev) => closeLeftRailPanesOp(prev, paneIds));
    },
    [commit],
  );

  const focusLeftRailPane = useCallback(
    (paneId: string) => {
      commit((prev) => focusLeftRailPaneOp(prev, paneId));
    },
    [commit],
  );

  const updateLeftRailPaneParams = useCallback(
    (paneId: string, params: PaneParams, options?: SurfaceUpdateOptions) => {
      commit((prev) => updateLeftRailPaneParamsOp(prev, paneId, params, options));
    },
    [commit],
  );

  const pinLeftRailPane = useCallback(
    (paneId: string, pinned: boolean) => {
      commit((prev) => pinLeftRailPaneOp(prev, paneId, pinned));
    },
    [commit],
  );

  const setLeftRailChrome = useCallback(
    (patch: { chromeMode?: LeftRailChromeMode; railDomain?: LeftRailDomain }) => {
      commit((prev) => setLeftRailChromeOp(prev, patch));
    },
    [commit],
  );

  useEffect(() => {
    if (!sessionScoped) return;
    const left = stateRef.current.regions.left;
    bindRailShellLayoutSink(
      { setChrome: setLeftRailChrome },
      {
        mode: left.chromeMode ?? "expanded",
        domain: left.railDomain ?? "sessions",
      },
    );
    return () => {
      bindRailShellLayoutSink(null);
    };
  }, [sessionScoped, setLeftRailChrome]);

  useEffect(() => {
    if (!sessionScoped) return;
    syncRailShellFromLayout({
      mode: state.regions.left.chromeMode ?? "expanded",
      domain: state.regions.left.railDomain ?? "sessions",
    });
  }, [sessionScoped, state.regions.left.chromeMode, state.regions.left.railDomain]);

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
      openTab,
      moveTab,
      placeTab,
      adoptTabs,
      adoptTabTransfers,
      releaseTabs,
      suspendPersistence,
      resumePersistence,
      windowId,
      splitSurface,
      pairSurface,
      swapSplitCompanion,
      unpairSurface,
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
      openLeftRailPanes,
      closeLeftRailPanes,
      focusLeftRailPane,
      updateLeftRailPaneParams,
      pinLeftRailPane,
      setLeftRailChrome,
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
      openTab,
      moveTab,
      placeTab,
      adoptTabs,
      adoptTabTransfers,
      releaseTabs,
      suspendPersistence,
      resumePersistence,
      windowId,
      splitSurface,
      pairSurface,
      swapSplitCompanion,
      unpairSurface,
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
      openLeftRailPanes,
      closeLeftRailPanes,
      focusLeftRailPane,
      updateLeftRailPaneParams,
      pinLeftRailPane,
      setLeftRailChrome,
    ],
  );

  return (
    <LayoutOnPressContext.Provider value={useSteadyHandle(value)}>
      <LayoutPortContext.Provider value={value}>
        {children}
      </LayoutPortContext.Provider>
    </LayoutOnPressContext.Provider>
  );
}

/** The layout port, or null outside a LayoutStoreProvider (a surface that only sometimes opens tabs). */
export function useLayoutPortOptional(): LayoutPort | null {
  return useContext(LayoutPortContext);
}

/** The same port for a part that only acts on a press, a chip for example: it is not drawn again when the layout
 * changes. Read its state in the press, never while drawing. */
export function useLayoutOnPress(): LayoutPort | null {
  return useContext(LayoutOnPressContext);
}

export function useLayoutPort(): LayoutPort {
  const value = useContext(LayoutPortContext);
  if (!value) {
    throw new Error("useLayoutPort must be used inside LayoutStoreProvider");
  }
  return value;
}
