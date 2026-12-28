import type {
  FloatingDockTarget,
  LeftRailChromeMode,
  LeftRailDomain,
  OpenPaneInput,
  OpenTabOptions,
  OptionalRegionId,
  PaneParams,
  RegionId,
  SurfaceOpenInput,
  SurfaceUpdateOptions,
  TabDropTarget,
  TabPlace,
  TileDirection,
  TilePlacement,
  WindowBounds,
  WorkbenchLayoutState,
} from "@/ui/workbench/protocol";

// ---------------------------------------------------------------------------
// LayoutPort - the ONLY owner of structural tiled layout.
//
// It owns region state, tile trees, surface placement, split ratios, the active
// surface, region mode, maximize mode, and layout persistence. WindowPort keeps
// floating overlays and native OS windows until those APIs split out, but it is
// no longer the owner of structural tiling.
//
// There is deliberately no `closeRegion("main")` overload. `main` is permanent.
// See the design notes.
// ---------------------------------------------------------------------------

export type LayoutPort = {
  readonly state: WorkbenchLayoutState;
  /** Synchronous committed state (unlike `state`, which is the current React render snapshot). */
  getState?: () => WorkbenchLayoutState;

  focusSurface(surfaceId: string): void;

  // Wholesale layout restore from a previously captured `state` value.
  // Used by full-takeover flows (settings) to return the user to exactly
  // the workspace they left instead of rebuilding a default one.
  restoreLayout(state: WorkbenchLayoutState): void;

  openSurface(input: SurfaceOpenInput): string;
  /** open as a tab in the work area (one instance per thing; the
   *  kind's default pane unless `options.target` names one). Focuses and
   *  flashes the existing tab when the thing is already open. */
  openTab?(input: SurfaceOpenInput, options?: OpenTabOptions): string;
  /** move an open tab onto a pane's strip or a pane's edge. */
  moveTab?(surfaceId: string, target: TabDropTarget): void;
  /** A tab put down by hand, before another one or at the end. */
  placeTab?(surfaceId: string, place: TabPlace): void;
  /** the OS window this layout belongs to ("main" or a pop-out's id). */
  readonly windowId?: string;
  /** tabs arriving from another OS window (each keeps its surface id unless merged onto an existing one). */
  adoptTabs?(inputs: SurfaceOpenInput[]): string[];
  /** tabs arriving from another OS window, mapped from incoming sourceId to adopted targetId. */
  adoptTabTransfers?(
    inputs: SurfaceOpenInput[],
  ): Array<{ sourceId: string; targetId: string; merged: boolean }>;
  /** tabs that now live in another OS window leave this one entirely. */
  releaseTabs?(surfaceIds: string[]): void;
  /** a closing pop-out stops saving its layout (with `discard`, without a last save). */
  suspendPersistence?(options?: { discard?: boolean }): void;
  /** Roll back `suspendPersistence` when a pop-out close transfer fails and stays open. */
  resumePersistence?(): void;
  // Merge params into a mounted surface (e.g. dashboard scope navigation).
  updateSurfaceParams(
    surfaceId: string,
    params: Record<string, unknown>,
    options?: SurfaceUpdateOptions,
  ): void;
  replaceRegionSurface(
    regionId: Exclude<RegionId, "left">,
    input: SurfaceOpenInput,
  ): string;
  // Swap a surface for another kind IN PLACE (same leaf/tab stack/splits).
  convertSurface(surfaceId: string, input: SurfaceOpenInput): string;
  splitSurface(
    sourceSurfaceId: string,
    direction: TileDirection,
    newSurface: SurfaceOpenInput,
    placement?: TilePlacement,
  ): string;
  /** Pair two existing rail surfaces in the same rail region into a split without duplicating either. */
  pairSurface?(
    sourceSurfaceId: string,
    companionSurfaceId: string,
    direction: TileDirection,
  ): void;
  /** Swap the companion (second) leaf of a rail split with another open surface in the same rail region. */
  swapSplitCompanion?(splitId: string, nextSurfaceId: string): void;
  /** rail pair (B-083): clear the pair, returning the companion to its partner's tabs without closing it. */
  unpairSurface?(companionSurfaceId: string): void;
  closeSurface(surfaceId: string): void;
  moveSurface(
    surfaceId: string,
    targetRegion: Exclude<RegionId, "left">,
    targetSurfaceId?: string,
  ): void;

  resizeSplit(splitId: string, sizes: [number, number]): void;

  maximizeSurface(surfaceId: string): void;
  restoreMaximizedSurface(): void;

  openRegion(regionId: OptionalRegionId): void;
  closeRegion(regionId: OptionalRegionId): void;
  /** Clean-slate reset of the transient regions (right + bottom): close AND
   * drop their trees including previousTree. New-chat drafts start clean
   *; main and the left rail are untouched. */
  cleanTransientRegions(): void;
  collapseRegion(regionId: OptionalRegionId): void;
  restoreRegion(regionId: OptionalRegionId): void;
  resizeRegion(regionId: OptionalRegionId, size: number): void;

  // Floating overlays and native windows are containers that REFERENCE
  // surfaces; they are not tile trees. Floating overlays live in
  // `state.floating`, never in `RegionLayout.tree`.
  openFloatingSurface(input: SurfaceOpenInput, bounds?: Partial<WindowBounds>): string;
  floatSurface(surfaceId: string, bounds?: Partial<WindowBounds>): void;
  focusFloatingSurface(overlayId: string): void;
  moveFloatingOverlay(overlayId: string, bounds: WindowBounds): void;
  closeFloatingSurface(overlayId: string): void;
  dockFloatingSurface(
    overlayId: string,
    targetRegion: FloatingDockTarget,
  ): void;
  snapSurface(surfaceId: string, target: FloatingDockTarget): void;

  // Left-rail panes and collapsible-spine chrome owned directly by LayoutStore
  // (Step 5 — retires legacy WindowStore & separate railShell persistence).
  // Always provided by LayoutStoreProvider; optional on the type for narrow test mocks.
  openLeftRailPanes?(inputs: OpenPaneInput[], closePaneIds?: string[]): string[];
  closeLeftRailPanes?(paneIds: string[]): void;
  focusLeftRailPane?(paneId: string): void;
  updateLeftRailPaneParams?(
    paneId: string,
    params: PaneParams,
    options?: SurfaceUpdateOptions,
  ): void;
  pinLeftRailPane?(paneId: string, pinned: boolean): void;
  setLeftRailChrome?(patch: {
    chromeMode?: LeftRailChromeMode;
    railDomain?: LeftRailDomain;
  }): void;
};
