import {
  addFileManagerPath,
  collectFileManagerOpenPaths,
  hasFileManagerOpenPath,
  normalizeFileManagerPath,
} from "@/lib/fileManagerContextPaths";
import type {
  ChatMessage,
  ContextSnapshot,
  FileManagerState,
  NoteBlock,
  ScaffoldPanelData,
  ToolCallChip,
} from "@/lib/types";

export type AgentContextQueueState = {
  addPaths: Set<string>;
  removalPaths: Set<string>;
};

export type InvokeScaffold = (
  scaffoldType: string,
  operation: string,
  params?: Record<string, unknown>,
  sessionId?: string | null,
) => Promise<{ result: unknown; snapshot: ContextSnapshot }>;

export type ApplyScaffoldSnapshot = (
  snapshot: ContextSnapshot,
  source: string,
) => void;

export type RemoveQueuedAgentContextPath = (path: string) => void;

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

export function uniqueFileManagerPaths(paths: Iterable<string>): string[] {
  return Array.from(
    new Map(
      Array.from(paths).map((path) => [
        normalizeFileManagerPath(path),
        path,
      ]),
    ).values(),
  );
}

export function queueAgentContextFile(
  state: AgentContextQueueState,
  snapshot: ContextSnapshot | null | undefined,
  path: string,
): AgentContextQueueState {
  const removalNext = removePathFromSet(state.removalPaths, path);
  if (removalNext !== state.removalPaths) {
    return {
      addPaths: state.addPaths,
      removalPaths: removalNext,
    };
  }

  if (snapshot && snapshotHasFileManagerPath(snapshot, path)) {
    return state;
  }

  const addNext = addPathToSet(state.addPaths, path);
  if (addNext === state.addPaths) return state;
  return {
    addPaths: addNext,
    removalPaths: state.removalPaths,
  };
}

export function removeAgentContextFile(
  state: AgentContextQueueState,
  snapshot: ContextSnapshot | null | undefined,
  path: string,
): AgentContextQueueState {
  const addNext = removePathFromSet(state.addPaths, path);
  if (addNext !== state.addPaths) {
    return {
      addPaths: addNext,
      removalPaths: state.removalPaths,
    };
  }

  if (!snapshot || !snapshotHasFileManagerPath(snapshot, path)) {
    return state;
  }

  const removalNext = addPathToSet(state.removalPaths, path);
  if (removalNext === state.removalPaths) return state;
  return {
    addPaths: state.addPaths,
    removalPaths: removalNext,
  };
}

export function reconcileAgentContextQueueWithSnapshot(
  state: AgentContextQueueState,
  snapshot: ContextSnapshot,
): AgentContextQueueState {
  const openPaths = snapshotFileManagerPaths(snapshot);
  let addPaths = state.addPaths;
  for (const path of addPaths) {
    if (hasFileManagerOpenPath(openPaths, path)) {
      addPaths = removePathFromSet(addPaths, path);
    }
  }

  let removalPaths = state.removalPaths;
  for (const path of removalPaths) {
    if (!hasFileManagerOpenPath(openPaths, path)) {
      removalPaths = removePathFromSet(removalPaths, path);
    }
  }

  return {
    addPaths,
    removalPaths,
  };
}

export async function refreshAgentContextFilesFromDisk({
  snapshot,
  removalPaths,
  sessionId,
  invokeScaffold,
  applySnapshot,
}: {
  snapshot: ContextSnapshot | null | undefined;
  removalPaths: Set<string>;
  sessionId: string | null;
  invokeScaffold: InvokeScaffold;
  applySnapshot: ApplyScaffoldSnapshot;
}) {
  const paths = snapshot ? Array.from(snapshotFileManagerPaths(snapshot)) : [];
  if (paths.length === 0) return;

  for (const path of paths) {
    if (hasFileManagerOpenPath(removalPaths, path)) continue;
    try {
      const result = await invokeScaffold("file_manager", "read", {
        path,
      }, sessionId);
      applySnapshot(result.snapshot, "file-refresh");
    } catch (e) {
      console.error("file_manager.read refresh failed", e);
    }
  }
}

export async function drainQueuedAgentContext({
  addPaths,
  removalPaths,
  sessionId,
  invokeScaffold,
  applySnapshot,
  removeQueuedAdd,
  removeQueuedRemoval,
}: {
  addPaths: Set<string>;
  removalPaths: Set<string>;
  sessionId: string | null;
  invokeScaffold: InvokeScaffold;
  applySnapshot: ApplyScaffoldSnapshot;
  removeQueuedAdd: RemoveQueuedAgentContextPath;
  removeQueuedRemoval: RemoveQueuedAgentContextPath;
}) {
  const removalList = uniqueFileManagerPaths(removalPaths);
  const addList = uniqueFileManagerPaths(addPaths);
  if (removalList.length === 0 && addList.length === 0) return;

  for (const path of removalList) {
    try {
      const result = await invokeScaffold("file_manager", "close", {
        path,
      }, sessionId);
      applySnapshot(result.snapshot, "queued-context-remove");

      const op = result.result;
      if (isScaffoldOperationFailure(op)) {
        console.error("file_manager.close refused", op.message ?? op);
        removeQueuedRemoval(path);
        continue;
      }

      if (!snapshotHasFileManagerPath(result.snapshot, path)) {
        removeQueuedRemoval(path);
      } else {
        console.error(
          "file_manager.close returned without confirmed scaffold state for",
          path,
        );
      }
    } catch (e) {
      console.error("file_manager.close failed", e);
      removeQueuedRemoval(path);
    }
  }

  for (const path of addList) {
    try {
      const result = await invokeScaffold("file_manager", "read", {
        path,
      }, sessionId);
      applySnapshot(result.snapshot, "queued-context-add");

      const op = result.result;
      if (isScaffoldOperationFailure(op)) {
        console.error("file_manager.read refused", op.message ?? op);
        removeQueuedAdd(path);
        continue;
      }

      if (snapshotHasFileManagerPath(result.snapshot, path)) {
        removeQueuedAdd(path);
      } else {
        console.error(
          "file_manager.read returned without confirmed scaffold state for",
          path,
        );
      }
    } catch (e) {
      console.error("file_manager.read failed", e);
      removeQueuedAdd(path);
    }
  }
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
  void sessionId;
  void snap;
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
