import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { setPreviewPlacement } from "@/stores/workbench/explorer/previewPlacement";
import { notifySurfaceOpenRequested, notifySurfaceRevealed } from "@/stores/workbench/layout/surfaceReveal";
import { getActiveViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";
import {
  FILES_SURFACE_ID,
  FILES_SURFACE_TITLE,
  findWorkspaceFilesPane,
  workspaceFilesTitle,
  type FilesSeat,
  type WorkspaceFilesMode,
} from "@/ui/features/files/filesSurface";
import { findSurfaceRegion, regionHasExclusiveOccupant } from "@/ui/workbench/protocol";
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

/**
 * Files and Editor are two faces of one pane. Mode changes do not reapply
 * the invoking view's bindings or replace its instance state.
 */
export function openWorkspaceFilesPane(
  layout: LayoutPort,
  options: {
    target?: FilesSeat;
    pickerId?: string;
    input?: SurfaceOpenInput;
    mode?: WorkspaceFilesMode;
    floatIfRightUnavailable?: boolean;
  } = {},
): string | undefined {
  const read = () => layout.getState?.() ?? layout.state;
  const state = read();
  const { target, pickerId, input, mode } = options;
  const modeInput = mode ? {
    title: workspaceFilesTitle(mode),
    params: { ...input?.params, filesMode: mode },
  } : {};
  if (pickerId && state.surfaces[pickerId]?.kind !== "picker") return;
  const pane = findWorkspaceFilesPane(state, target);
  // T-910: with no seat asked for and no editor open yet, the editor opens as
  // a tab in the work area (the pane right of the current one, the default
  // for a file). A takeover holding main keeps today's rail seat.
  if (!pane && !target && !pickerId && layout.openTab && !regionHasExclusiveOccupant(state, "main")) {
    if (state.maximized) layout.restoreMaximizedSurface();
    const id = layout.openTab({
      kind: FILES_SURFACE_ID,
      title: FILES_SURFACE_TITLE,
      ...input,
      ...modeInput,
    });
    return id || undefined;
  }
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

  const openInput: SurfaceOpenInput = {
    kind: FILES_SURFACE_ID,
    title: FILES_SURFACE_TITLE,
    placement: "tab",
    ...input,
    regionAffinity: destination,
    ...modeInput,
  };
  if (!pane) {
    if (state.maximized && state.maximized.surfaceId !== pickerId) layout.restoreMaximizedSurface();
    // A rail selection uses the picker's own leaf. A center open is a
    // canonical navigation action, so its input carries nav provenance.
    const id = pickerId ? layout.convertSurface(pickerId, openInput) : layout.openSurface(openInput);
    if (id && target) setPreviewPlacement(target === "main" ? "center" : target);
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
  if (state.maximized && state.maximized.surfaceId !== id) layout.restoreMaximizedSurface();
  if (pane.overlayId) {
    if (target) layout.dockFloatingSurface(pane.overlayId, target);
    else layout.focusFloatingSurface(pane.overlayId);
  } else if (pane.seat !== destination) {
    layout.moveSurface(id, destination);
  } else {
    const region = state.regions[destination];
    if (destination !== "main" && region.mode !== "open") layout.restoreRegion(destination);
    layout.focusSurface(id);
  }
  if (target && layout.getState && findSurfaceRegion(read(), id) !== target) return;
  if (target) setPreviewPlacement(target === "main" ? "center" : target);
  if (mode && (pane.surface.params?.filesMode !== mode || pane.surface.title !== workspaceFilesTitle(mode))) {
    layout.updateSurfaceParams(id, { filesMode: mode }, { title: workspaceFilesTitle(mode) });
  }
  if (pickerId) layout.closeSurface(pickerId);
  notifySurfaceOpenRequested({ surfaceId: id });
  // Already open: its tab takes focus and flashes (one instance per thing).
  if (!target && !pickerId) notifySurfaceRevealed(id);
  return id;
}
