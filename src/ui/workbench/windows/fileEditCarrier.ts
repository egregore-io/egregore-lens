/**
 * a Files tab moving to another OS window keeps its unsaved edits. Closing a
 * pop-out (its × or the OS close) returns its tabs to the main window, so this is
 * the close guard for edits: nothing typed is lost on the way.
 *
 * An edit's writer grant belongs to the window (and visit) that opened it, so only the
 * text travels: the unsaved text of the open edit and any kept drafts arrive as kept
 * drafts (Copy or Discard, the same recovery a session switch uses). The editor in the
 * new window reopens the file for a fresh, admitted edit.
 */
import {
  deliverCarriedTextDrafts,
  markSurfaceSuspended,
  peekRelocatedTextEditSnapshot,
  saveRelocatedTextEditSnapshot,
} from "@/stores/workbench/explorer/previewPlacement";
import { registerTabStateCarrier } from "@/stores/workbench/windows/tabStateCarriers";

export type CarriedFileEdit = { path: string; name: string; text: string };

const MAX_CARRIED_EDITS = 16;

function nameOf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** The unsaved text of a Files tab: its open edit (when changed) and its kept drafts. */
export function unsavedFileEdits(surfaceId: string): CarriedFileEdit[] {
  const snapshot = peekRelocatedTextEditSnapshot(surfaceId);
  if (!snapshot) return [];
  const edits: CarriedFileEdit[] = [];
  const binding = snapshot.binding as { baseContents?: unknown } | null;
  if (
    snapshot.editingPath &&
    binding &&
    typeof binding.baseContents === "string" &&
    snapshot.draft !== binding.baseContents
  ) {
    edits.push({ path: snapshot.editingPath, name: nameOf(snapshot.editingPath), text: snapshot.draft });
  }
  for (const kept of snapshot.keptDrafts) {
    if (kept.text) edits.push({ path: kept.path, name: kept.name, text: kept.text });
  }
  return edits.slice(0, MAX_CARRIED_EDITS);
}

let nextKeptId = 0;

registerTabStateCarrier({
  id: "file-edits",
  export(surface) {
    if (surface.kind !== "files") return undefined;
    const edits = unsavedFileEdits(surface.id);
    return edits.length > 0 ? edits : undefined;
  },
  import(surface, value) {
    if (surface.kind !== "files" || !Array.isArray(value)) return;
    const edits = value.filter(
      (entry): entry is CarriedFileEdit =>
        Boolean(entry) &&
        typeof entry === "object" &&
        typeof (entry as CarriedFileEdit).path === "string" &&
        typeof (entry as CarriedFileEdit).text === "string",
    );
    if (edits.length === 0) return;
    const existing = peekRelocatedTextEditSnapshot(surface.id);
    const carried = edits.slice(0, MAX_CARRIED_EDITS).map((edit) => ({
      id: `moved-${Date.now().toString(36)}-${(nextKeptId += 1)}`,
      path: edit.path,
      name: typeof edit.name === "string" && edit.name ? edit.name : nameOf(edit.path),
      text: edit.text,
      pending: false,
    }));
    // Notify any mounted editor directly (without marking it suspended, so
    // closing it later still clears its snapshot normally). When no editor is
    // mounted yet, keep the snapshot suspended for the next mount.
    const deliveredToMounted = deliverCarriedTextDrafts(surface.id, carried);
    if (!deliveredToMounted) {
      markSurfaceSuspended(surface.id);
    }
    saveRelocatedTextEditSnapshot(surface.id, {
      editingPath: existing?.editingPath ?? null,
      binding: existing?.binding ?? null,
      draft: existing?.draft ?? "",
      confirmingSave: false,
      error: existing?.error ?? null,
      actionId: null,
      keptDrafts: [...(existing?.keptDrafts ?? []), ...carried],
      ...(existing?.sessionId !== undefined ? { sessionId: existing.sessionId } : {}),
    });
  },
  release: () => undefined,
});
