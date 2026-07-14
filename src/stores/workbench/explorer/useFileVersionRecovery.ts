import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { useExplorerPort } from "@/ports";
import type {
  FileVersionItem,
  FileVersionReadResult,
  FileVersionsResult,
} from "@/runtime/types/fileVersions";

const VERSION_PREVIEW_LIMIT_BYTES = 2 * 1024 * 1024;

export type FileVersionPreview = {
  item: FileVersionItem;
  result: FileVersionReadResult;
  file: WorkspaceFileReadResult;
};

export function useFileVersionRecovery({
  sessionId,
  activePath,
  refreshCurrentFile,
  closeDeletedFile,
}: {
  sessionId: string | null;
  activePath: string | null;
  refreshCurrentFile: (path: string) => Promise<WorkspaceFileReadResult>;
  closeDeletedFile: (path: string) => Promise<void>;
}) {
  const explorer = useExplorerPort();
  const [catalogs, setCatalogs] = useState<Record<string, FileVersionsResult>>({});
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(() => new Set());
  const [panelPath, setPanelPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<FileVersionPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [compare, setCompare] = useState(false);
  const [restoreConfirmation, setRestoreConfirmation] = useState(false);
  const [restorePending, setRestorePending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const readCache = useRef(new Map<string, FileVersionReadResult>());
  const lastSessionRef = useRef(sessionId);

  useEffect(() => {
    if (lastSessionRef.current === sessionId) return;
    lastSessionRef.current = sessionId;
    setCatalogs({});
    setLoadingPaths(new Set());
    setPanelPath(null);
    setPreview(null);
    setCompare(false);
    setRestoreConfirmation(false);
    setRestorePending(false);
    setError(null);
    readCache.current.clear();
  }, [sessionId]);

  const catalog = panelPath ? catalogs[panelPath] ?? null : null;

  const loadVersions = useCallback(
    async (
      path: string,
      options: { force?: boolean; cursor?: Record<string, unknown> | null } = {},
    ) => {
      if (!sessionId) return null;
      if (!options.force && options.cursor == null && catalogs[path]) {
        return catalogs[path];
      }
      setLoadingPaths((current) => new Set(current).add(path));
      try {
        const page = await explorer.listFileVersions(sessionId, path, {
          cursor: options.cursor ?? null,
          limit: 40,
        });
        setCatalogs((current) => {
          const existing = current[path];
          const merged = options.cursor && existing
            ? { ...page, items: [...existing.items, ...page.items] }
            : page;
          return { ...current, [path]: merged };
        });
        return page;
      } catch (caught) {
        setError(formatFileVersionError(caught));
        return null;
      } finally {
        setLoadingPaths((current) => {
          const next = new Set(current);
          next.delete(path);
          return next;
        });
      }
    },
    [catalogs, explorer, sessionId],
  );

  useEffect(() => {
    if (activePath) void loadVersions(activePath);
  }, [activePath, loadVersions]);

  const openVersions = useCallback(
    async (path: string) => {
      setError(null);
      const next = await loadVersions(path);
      if (!next?.available || next.items.length === 0) return false;
      setPanelPath(path);
      setPreview(null);
      setCompare(false);
      setRestoreConfirmation(false);
      return true;
    },
    [loadVersions],
  );

  const closeVersions = useCallback(() => {
    setPanelPath(null);
    setPreview(null);
    setCompare(false);
    setRestoreConfirmation(false);
    setError(null);
  }, []);

  const backToCurrent = useCallback(() => {
    setPreview(null);
    setCompare(false);
    setRestoreConfirmation(false);
    setError(null);
  }, []);

  const selectVersion = useCallback(
    async (item: FileVersionItem) => {
      if (!sessionId || !panelPath || !catalog) return;
      setPreviewLoading(true);
      setRestoreConfirmation(false);
      setError(null);
      const key = versionCacheKey({
        sessionId,
        agentId: catalog.agent_id,
        scopeId: catalog.scope_id,
        path: panelPath,
        checkpointId: item.ref.record_id,
      });
      try {
        let result = readCache.current.get(key);
        if (!result) {
          result = await explorer.readFileVersion(
            sessionId,
            panelPath,
            item.ref,
            VERSION_PREVIEW_LIMIT_BYTES,
          );
          readCache.current.set(key, result);
        }
        setPreview({ item, result, file: versionReadAsWorkspaceFile(result) });
        // File history is a temporary chooser. Once a version is selected,
        // return the whole surface to the file so narrow panes never squeeze
        // the preview beside a second rail.
        setPanelPath(null);
      } catch (caught) {
        setError(formatFileVersionError(caught));
      } finally {
        setPreviewLoading(false);
      }
    },
    [catalog, explorer, panelPath, sessionId],
  );

  const loadOlder = useCallback(async () => {
    if (!panelPath || !catalog?.before_cursor) return;
    await loadVersions(panelPath, { cursor: catalog.before_cursor });
  }, [catalog, loadVersions, panelPath]);

  const restoreSelected = useCallback(async () => {
    if (!sessionId || !preview) return;
    const restorePath = preview.result.path;
    setRestorePending(true);
    setError(null);
    try {
      const candidate = await explorer.prepareFileRestore(
        sessionId,
        restorePath,
        preview.item.ref,
      );
      const applied = await explorer.applyFileRestore(
        sessionId,
        candidate.candidate_id,
      );
      if (applied.deleted) await closeDeletedFile(restorePath);
      else await refreshCurrentFile(restorePath);
      await loadVersions(restorePath, { force: true });
      setPreview(null);
      setCompare(false);
      setRestoreConfirmation(false);
    } catch (caught) {
      setError(formatFileVersionError(caught));
    } finally {
      setRestorePending(false);
    }
  }, [
    explorer,
    closeDeletedFile,
    loadVersions,
    preview,
    refreshCurrentFile,
    sessionId,
  ]);

  const hasVersions = useCallback(
    (path: string) => Boolean(catalogs[path]?.available && catalogs[path].items.length),
    [catalogs],
  );

  return useMemo(
    () => ({
      catalog,
      backToCurrent,
      closeVersions,
      compare,
      error,
      hasVersions,
      isLoadingPath: (path: string) => loadingPaths.has(path),
      loadOlder,
      loadVersions,
      openVersions,
      panelPath,
      preview,
      previewLoading,
      restoreConfirmation,
      restorePending,
      restoreSelected,
      selectVersion,
      setCompare,
      setRestoreConfirmation,
    }),
    [
      catalog,
      backToCurrent,
      closeVersions,
      compare,
      error,
      hasVersions,
      loadOlder,
      loadVersions,
      loadingPaths,
      openVersions,
      panelPath,
      preview,
      previewLoading,
      restoreConfirmation,
      restorePending,
      restoreSelected,
      selectVersion,
    ],
  );
}

export function versionCacheKey({
  sessionId,
  agentId,
  scopeId,
  path,
  checkpointId,
}: {
  sessionId: string;
  agentId?: string | null;
  scopeId?: string | null;
  path: string;
  checkpointId: string;
}) {
  return [sessionId, agentId ?? "-", scopeId ?? "-", path, checkpointId].join("\u001f");
}

function versionReadAsWorkspaceFile(
  result: FileVersionReadResult,
): WorkspaceFileReadResult {
  return {
    binary: result.binary,
    contents: result.contents,
    lines: result.lines,
    path: result.path,
    size_bytes: result.size_bytes,
    tokens: result.tokens,
    truncated: false,
  };
}

function formatFileVersionError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const prefix = "Error invoking remote method 'lens:invoke': Error:";
  return message.startsWith(prefix) ? message.slice(prefix.length).trim() : message;
}
