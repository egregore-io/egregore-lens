import { ownedSurfaceIds } from "@/ui/workbench/protocol/surfaceCardinality";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol/tiling";

export const FILES_SURFACE_ID = "files";
export const FILES_SURFACE_TITLE = "Files";
/** The title older layouts gave the Files pane while a file was open (T-1019 before v5a). */
export const LEGACY_EDITOR_SURFACE_TITLE = "Editor";
/** The left rail's shortcut that opens the same Files pane in the center. */
export const FILES_IN_CENTER_TITLE = "Files in center";
export const FILES_SCAFFOLD_KEY = "file_manager";

export type FilesSeat = "main" | "right" | "bottom";
/** Which sub-tab the one Files pane shows: "browse" is All files (the tree),
 * "edit" is the highlighted open file. The pane is always titled Files. */
export type WorkspaceFilesMode = "browse" | "edit";

export function readWorkspaceFilesMode(pane?: {
  title?: string;
  params?: Readonly<Record<string, unknown>>;
} | null): WorkspaceFilesMode {
  const mode = pane?.params?.filesMode;
  if (mode === "browse" || mode === "edit") return mode;
  // Older layouts persisted only the title. Do not migrate or fork the pane.
  return !pane || pane.title === LEGACY_EDITOR_SURFACE_TITLE ? "edit" : "browse";
}

export function workspaceFilesTitle(_mode: WorkspaceFilesMode): string {
  // Files is one rail element whatever it shows (files-v5a); never "Editor".
  return FILES_SURFACE_TITLE;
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
