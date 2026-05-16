import { setCachedScaffolds } from "@/lib/ipc";
import { addFileManagerPath, collectFileManagerOpenPaths, hasFileManagerOpenPath, normalizeFileManagerPath } from "@/lib/fileManagerContextPaths";
import type { ChatMessage, ContextSnapshot, FileManagerState, ScaffoldPanelData } from "@/lib/types";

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
