import { setCachedScaffolds } from "@/lib/ipc";
import { addFileManagerPath, collectFileManagerOpenPaths, hasFileManagerOpenPath, normalizeFileManagerPath } from "@/lib/fileManagerContextPaths";
import type {
  ChatMessage,
  ContextSnapshot,
  FileManagerState,
  NoteBlock,
  ScaffoldPanelData,
  ToolCallChip,
} from "@/lib/types";

export function isScaffoldOperationFailure(
  result: unknown,
): result is { success: false; message?: string } {
  return (
    typeof result === "object" &&
    result != null &&
    "success" in result &&
    (result as { success?: unknown }).success === false
  );
}

export function snapshotHasFileManagerPath(snapshot: ContextSnapshot, path: string) {
  return hasFileManagerOpenPath(snapshotFileManagerPaths(snapshot), path);
}

export function snapshotFileManagerPaths(snapshot: ContextSnapshot) {
  const fileManager = snapshot.scaffolds?.find(
    (scaffold) => scaffold.type === "file_manager",
  );
  const state = fileManager?.state as FileManagerState | undefined;
  return collectFileManagerOpenPaths(state?.files);
}

export function addPathToSet(paths: Set<string>, path: string) {
  if (hasFileManagerOpenPath(paths, path)) return paths;
  const next = new Set(paths);
  addFileManagerPath(next, path);
  return next;
}

export function removePathFromSet(paths: Set<string>, path: string) {
  if (!hasFileManagerOpenPath(paths, path)) return paths;
  const target = normalizeFileManagerPath(path);
  return new Set(
    Array.from(paths).filter(
      (queuedPath) => normalizeFileManagerPath(queuedPath) !== target,
    ),
  );
}

export function snapshotWithScaffolds(
  scaffolds: ScaffoldPanelData[],
  messages: ChatMessage[],
  previous: ContextSnapshot | null,
): ContextSnapshot {
  return {
    episode: previous?.episode ?? 0,
    scaffolds,
    history: previous?.history ?? [],
    active: previous?.active ?? null,
    usage: previous?.usage,
    provider: previous?.provider,
    messages,
  };
}

export function persistSnapshotCache(sessionId: string, snap: ContextSnapshot): void {
  if (!sessionId || !Array.isArray(snap.scaffolds)) return;
  void setCachedScaffolds(sessionId, snap.scaffolds).catch((error) => {
    console.error("scaffold snapshot cache persist failed", error);
  });
}

export function snapshotWithInternalNotesToolProjection(
  previous: ContextSnapshot | null,
  call: ToolCallChip,
): ContextSnapshot | null {
  if (!previous || call.status !== "done") return previous;
  const operation = internalNotesOperation(call);
  if (!operation) return previous;

  const scaffolds = previous.scaffolds ?? [];
  const noteIndex = scaffolds.findIndex((item) => item.type === "internal_notes");
  if (noteIndex < 0) return previous;

  const current = scaffolds[noteIndex];
  if (!current) return previous;
  const state = current.state ?? {};
  const notes = Array.isArray(state.notes)
    ? (state.notes as NoteBlock[]).filter(Boolean)
    : [];
  const nextNotes = projectInternalNotes(notes, call, operation);
  if (nextNotes === notes) return previous;

  const nextScaffolds = [...scaffolds];
  nextScaffolds[noteIndex] = {
    ...current,
    summary: internalNotesSummary(nextNotes, state.utilization),
    state: {
      ...state,
      notes: nextNotes,
    },
  };
  return {
    ...previous,
    scaffolds: nextScaffolds,
  };
}

function internalNotesOperation(call: ToolCallChip): "append" | "update" | "remove" | null {
  const resultText = typeof call.result === "string" ? call.result : "";
  const haystack = `${call.name} ${call.eventClass ?? ""} ${resultText}`.toLowerCase();
  const resultSaysNotes = /\bAdded to notes\b/i.test(resultText);
  const hasContent = typeof call.params.content === "string" && call.params.content.trim().length > 0;
  if (!haystack.includes("internal_notes") && !(resultSaysNotes && hasContent)) {
    return null;
  }
  if (haystack.includes("update")) return "update";
  if (haystack.includes("remove") || haystack.includes("delete")) return "remove";
  if (haystack.includes("append") || haystack.includes("add")) return "append";
  return null;
}

function projectInternalNotes(
  notes: NoteBlock[],
  call: ToolCallChip,
  operation: "append" | "update" | "remove",
): NoteBlock[] {
  if (operation === "remove") {
    const id = stringParam(call.params.id);
    if (!id) return notes;
    const filtered = notes.filter((note) => note.id !== id);
    return filtered.length === notes.length ? notes : filtered;
  }

  const content =
    stringParam(call.params.content) ||
    stringParam(call.params.note) ||
    stringParam(call.params.text);
  if (!content.trim()) return notes;

  if (operation === "update") {
    return [noteFromCall(call, content, "update")];
  }

  const normalized = normalizeNoteContent(content);
  if (
    notes.some((note) => normalizeNoteContent(note.content ?? "") === normalized)
  ) {
    return notes;
  }
  return [...notes, noteFromCall(call, content, "append")];
}

function noteFromCall(
  call: ToolCallChip,
  content: string,
  operationType: "append" | "update",
): NoteBlock {
  const timestamp =
    typeof call.timestamp === "number" && Number.isFinite(call.timestamp)
      ? new Date(call.timestamp).toISOString()
      : new Date().toISOString();
  return {
    id:
      call.toolCallId ||
      call.signature ||
      `internal-note-${hashNoteContent(content)}`,
    content: content.trim(),
    operation_type: operationType,
    timestamp,
    turn: null,
    priority: null,
  };
}

function internalNotesSummary(notes: NoteBlock[], utilization: unknown): string {
  const util =
    typeof utilization === "number" && Number.isFinite(utilization)
      ? utilization
      : 0;
  return `${notes.length} note${notes.length === 1 ? "" : "s"} · ${util.toFixed(1)}% used`;
}

function stringParam(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function normalizeNoteContent(content: string): string {
  return content.trim().replace(/\s+/g, " ");
}

function hashNoteContent(content: string): string {
  let hash = 5381;
  for (let i = 0; i < content.length; i += 1) {
    hash = ((hash << 5) + hash) ^ content.charCodeAt(i);
  }
  return (hash >>> 0).toString(16);
}
