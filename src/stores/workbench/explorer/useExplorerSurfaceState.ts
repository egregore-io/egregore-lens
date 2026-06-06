import { useCallback, useEffect, useState } from "react";
import type {
  FileManagerTreeResult,
  FileTreeNode,
  WorkspaceFileReadResult,
} from "@/lib/types";
import { useExplorerPort } from "@/ports";

export function useExplorerSurfaceState() {
  const explorer = useExplorerPort();
  const sessionId = explorer.useCurrentSessionId();
  const [treeResult, setTreeResult] = useState<FileManagerTreeResult | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [activeFile, setActiveFile] = useState<WorkspaceFileReadResult | null>(
    null,
  );
  const [openFiles, setOpenFiles] = useState<WorkspaceFileReadResult[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setTreeLoading(true);
    setTreeError(null);
    explorer
      .getFileTree(sessionId)
      .then((result) => {
        if (cancelled) return;
        setTreeResult(result);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setTreeResult(null);
        setTreeError(formatExplorerError(error));
      })
      .finally(() => {
        if (!cancelled) setTreeLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [explorer, sessionId]);

  const openFile = useCallback(
    async (node: FileTreeNode) => {
      if (node.is_dir || !node.path) return;
      setActivePath(node.path);
      setFileLoading(true);
      setFileError(null);
      try {
        const file = await explorer.readFile(node.path, {
          cwd: treeResult?.working_dir ?? treeResult?.active_directory ?? null,
        });
        setActiveFile(file);
        setOpenFiles((current) => {
          const existingIndex = current.findIndex(
            (openFile) => openFile.path === file.path,
          );
          if (existingIndex === -1) return [...current, file];
          return current.map((openFile) =>
            openFile.path === file.path ? file : openFile,
          );
        });
      } catch (error) {
        setActiveFile(null);
        setFileError(formatExplorerError(error));
      } finally {
        setFileLoading(false);
      }
    },
    [explorer, treeResult?.active_directory, treeResult?.working_dir],
  );

  const selectOpenFile = useCallback(
    (path: string) => {
      const file = openFiles.find((openFile) => openFile.path === path);
      if (!file) return;
      setActivePath(path);
      setActiveFile(file);
      setFileError(null);
      setFileLoading(false);
    },
    [openFiles],
  );

  const closeOpenFile = useCallback(
    (path: string) => {
      setOpenFiles((current) => {
        const closingIndex = current.findIndex((openFile) => openFile.path === path);
        const next = current.filter((openFile) => openFile.path !== path);
        if (activePath === path) {
          const replacement = next[Math.min(closingIndex, next.length - 1)] ?? null;
          setActivePath(replacement?.path ?? null);
          setActiveFile(replacement);
          setFileError(null);
          setFileLoading(false);
        }
        return next;
      });
    },
    [activePath],
  );

  return {
    activeFile,
    activePath,
    closeOpenFile,
    fileError,
    fileLoading,
    openFile,
    openFiles,
    selectOpenFile,
    tree: treeResult?.tree ?? null,
    treeError,
    treeLoading,
  };
}

function formatExplorerError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("no active session for file_manager tree")) {
    return "No active session is available for the file tree yet.";
  }
  const bridgePrefix = "Error invoking remote method 'lens:invoke': Error:";
  return message.startsWith(bridgePrefix)
    ? message.slice(bridgePrefix.length).trim()
    : message;
}
