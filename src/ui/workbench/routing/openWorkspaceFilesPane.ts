import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { setPreviewPlacement } from "@/stores/workbench/explorer/previewPlacement";
import { notifySurfaceOpenRequested, notifySurfaceRevealed } from "@/stores/workbench/layout/surfaceReveal";
import { docksIntoWholeScreen } from "@/stores/workbench/layout/wholeScreenRail";
import { getActiveViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";
import { requestNarrowRightRailHide } from "@/stores/workbench/layout/narrowRightRail";
import { isPhoneWorkbench, setPhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { closeRailPeek } from "@/stores/workbench/railShell";
import {
  FILES_SURFACE_ID,
  FILES_SURFACE_TITLE,
  findWorkspaceFilesPane,
  workspaceFilesTitle,
  type FilesSeat,
  type WorkspaceFilesMode,
} from "@/ui/features/files/filesSurface";
import { findSurfaceRegion, isBesideWholeScreen, regionHasExclusiveOccupant } from "@/ui/workbench/protocol";
import type { SurfaceOpenInput } from "@/ui/workbench/protocol";

export function workspaceFilesSeatUnavailable(
  state: LayoutPort["state"],
  target: FilesSeat,
): string | undefined {
  const pane = findWorkspaceFilesPane(state, target);
  const placeHere = pane?.seat === target && !pane.overlayId;
  if (target !== "main" && getActiveViewSlotLocks()[target]?.mode === "locked-closed") return "This rail is closed in the current view";
  if (regionHasExclusiveOccupant(state, target, placeHere ? pane.surface.id : undefined)) {
    return target === "main" ? "The center is occupied by the current view" : "This rail is occupied by the current view";
  }
  if (pane && !placeHere && (pane.surface.closePolicy === "locked" || pane.surface.regionClaim === "exclusive")) {
    return "The Files pane is locked in its current location";
  }
}

/** Header and bottom navigation reveal the same pane used by file chips
 * without selecting the last open file over All files. */
export function revealPhoneFiles(layout: LayoutPort) {
  closeRailPeek();
  const id = openWorkspaceFilesPane(layout, { floatIfRightUnavailable: true });
  if (id && (layout.getState?.() ?? layout.state).regions.main.activeSurfaceId === id) {
    requestNarrowRightRailHide();
  }
}

/** Files sub-tab changes preserve the pane's bindings and instance state. */
export function openWorkspaceFilesPane(
  layout: LayoutPort,
  options: {
    target?: FilesSeat;
    /** Where a new pane goes when no seat is asked for. One that is open stays where it is. */
    prefers?: FilesSeat;
    replaceMain?: boolean;
    pickerId?: string;
    input?: SurfaceOpenInput;
    mode?: WorkspaceFilesMode;
    floatIfRightUnavailable?: boolean;
  } = {},
): string | undefined {
  const read = () => layout.getState?.() ?? layout.state;
  const state = read();
  const { pickerId, input, mode } = options;
  // Both chat links and file chips ask for edit without naming a seat.
  // The phone Files tab is a full page, including when it reuses this pane.
  const phoneOpen = !options.target && !pickerId && !input && isPhoneWorkbench();
  const drawer = phoneOpen && mode === "edit";
  let target: FilesSeat | undefined = drawer ? "right" : options.target;
  const { prefers } = options;
  if (!target && prefers && !isPhoneWorkbench() && !findWorkspaceFilesPane(state) && !workspaceFilesSeatUnavailable(state, prefers)) target = prefers;
  const modeInput = mode ? {
    title: workspaceFilesTitle(mode),
    params: { ...input?.params, filesMode: mode },
  } : {};
  if (pickerId && state.surfaces[pickerId]?.kind !== "picker") return;
  const pane = findWorkspaceFilesPane(state, target);
  // A phone reuses the mounted page/drawer seat, including when recovering
  // a former pop-out or bottom dock. Do not write desktop placement preferences.
  if (phoneOpen && !drawer && (pane?.overlayId || pane?.seat !== "main")) {
    if (!workspaceFilesSeatUnavailable(state, "right")) target = "right";
    else if (!workspaceFilesSeatUnavailable(state, "main")) target = "main";
  }
  // railfix: with no seat asked for, the window's one
  // Files tab is focused where it already is (Center after "Open as tab in
  // main", a rail, a float), else opened in the right rail. Never in Center by
  // default (paneTabs DEFAULT_PANE_TARGET.file = "rail").
  const destination = target ?? pane?.seat ?? "right";
  const requestedSeat = target ?? (!pane ? destination : undefined);
  if (requestedSeat && workspaceFilesSeatUnavailable(state, requestedSeat)) {
    if (!pane && !target && options.floatIfRightUnavailable) {
      return layout.openFloatingSurface({
        kind: FILES_SURFACE_ID,
        title: FILES_SURFACE_TITLE,
        regionAffinity: "right",
        closePolicy: "close-leaf",
        ...modeInput,
      });
    }
    return;
  }

  // Docked, or chosen in a new tab of the whole screen: it stays in that rail.
  const beside = (target === "right" && docksIntoWholeScreen(state)) || (!!pickerId && isBesideWholeScreen(state, pickerId));
  const openInput: SurfaceOpenInput = {
    kind: FILES_SURFACE_ID,
    title: FILES_SURFACE_TITLE,
    placement: "tab",
    ...input,
    regionAffinity: destination,
    ...modeInput,
  };
  if (!pane) {
    if (state.maximized && state.maximized.surfaceId !== pickerId && !beside) layout.restoreMaximizedSurface();
    // Preserve the chat unless the menu explicitly asked to replace it.
    if (target === "main" && !options.target) return layout.openTab?.(openInput, { target: "main", asTab: !options.replaceMain }) || undefined;
    const id = pickerId ? layout.convertSurface(pickerId, openInput) : layout.openSurface(openInput);
    if (id && options.target) setPreviewPlacement(options.target === "main" ? "center" : options.target);
    if (id && drawer) setPhoneFilesDrawer(id);
    return id || undefined;
  }

  const id = pane.surface.id;
  if (!target && !pane.overlayId && pane.seat !== "main" && getActiveViewSlotLocks()[pane.seat]?.mode === "locked-closed") {
    if (!options.floatIfRightUnavailable || pane.surface.closePolicy === "locked") return;
    layout.floatSurface(id);
    if (layout.getState && !read().floating.some((overlay) => overlay.ref.surfaceId === id)) return;
    if (mode) layout.updateSurfaceParams(id, { filesMode: mode }, { title: workspaceFilesTitle(mode) });
    return id;
  }
  if (state.maximized && state.maximized.surfaceId !== id && !beside) layout.restoreMaximizedSurface();
  if (pane.overlayId) {
    if (target) layout.dockFloatingSurface(pane.overlayId, target);
    else layout.focusFloatingSurface(pane.overlayId);
  } else if (beside) {
    // Docked, not only chosen: it comes into the rail of the whole screen, also from the right.
    layout.snapSurface(id, "right");
  } else if (pane.seat !== destination) {
    layout.moveSurface(id, destination);
  } else {
    const region = state.regions[destination];
    if (destination !== "main" && region.mode !== "open") layout.restoreRegion(destination);
    layout.focusSurface(id);
  }
  if (target && layout.getState && findSurfaceRegion(read(), id) !== target) return;
  if (options.target) setPreviewPlacement(options.target === "main" ? "center" : options.target);
  if (mode && (pane.surface.params?.filesMode !== mode || pane.surface.title !== workspaceFilesTitle(mode))) {
    layout.updateSurfaceParams(id, { filesMode: mode }, { title: workspaceFilesTitle(mode) });
  }
  if (pickerId) layout.closeSurface(pickerId);
  notifySurfaceOpenRequested({ surfaceId: id });
  setPhoneFilesDrawer(drawer ? id : null);
  // Already open: its tab takes focus and flashes (one instance per thing).
  if ((!target || target === prefers) && !pickerId) notifySurfaceRevealed(id);
  return id;
}
