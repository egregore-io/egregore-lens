import { ownedSurfaceIds } from "@/ui/workbench/protocol/surfaceCardinality";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol/tiling";

export const FILES_SURFACE_ID = "files";
export const FILES_SURFACE_TITLE = "Files";
export const EDITOR_SURFACE_TITLE = "Editor";
export const FILES_SCAFFOLD_KEY = "file_manager";

export type FilesSeat = "main" | "right" | "bottom";

/** Resolve the same Files pane across live, parked and floating seats. If an
 * older layout already has two, prefer the requested seat without closing
 * either pane or disposing its edits. */
export function findWorkspaceFilesPane(state: WorkbenchLayoutState, preferred?: FilesSeat) {
  const seats = ["main", "right", "bottom"] as const;
  const visited = preferred ? [preferred, ...seats.filter((seat) => seat !== preferred)] : seats;
  for (const seat of visited) {
    const overlay = state.floating.find((item) => {
      const s = state.surfaces[item.ref.surfaceId];
      return s?.kind === FILES_SURFACE_ID && s.regionAffinity === seat;
    });
    if (overlay) return { surface: state.surfaces[overlay.ref.surfaceId]!, seat, overlayId: overlay.id };
    const owned = ownedSurfaceIds(state, seat);
    const surface = owned.map((id) => state.surfaces[id]).find((s) => s?.kind === FILES_SURFACE_ID);
    if (surface) return { surface, seat, overlayId: null };
  }
  return null;
}
