import { ownedSurfaceIds } from "@/ui/workbench/protocol/surfaceCardinality";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol/tiling";

export const FILES_SURFACE_ID = "files";
export const FILES_SURFACE_TITLE = "Files";
export const EDITOR_SURFACE_TITLE = "Editor";
export const FILES_SCAFFOLD_KEY = "file_manager";

export type FilesSeat = "main" | "right" | "bottom";
export type WorkspaceFilesMode = "browse" | "edit";

export function readWorkspaceFilesMode(pane?: {
  title?: string;
  params?: Readonly<Record<string, unknown>>;
} | null): WorkspaceFilesMode {
  const mode = pane?.params?.filesMode;
  if (mode === "browse" || mode === "edit") return mode;
  // Older layouts persisted only the title. Do not migrate or fork the pane.
  return !pane || pane.title === EDITOR_SURFACE_TITLE ? "edit" : "browse";
}

export function workspaceFilesTitle(mode: WorkspaceFilesMode): string {
  return mode === "edit" ? EDITOR_SURFACE_TITLE : FILES_SURFACE_TITLE;
}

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
