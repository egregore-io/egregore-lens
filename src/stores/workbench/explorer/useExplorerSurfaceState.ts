import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FileBlock,
  FileManagerState,
  FileTreeNode,
  WorkspaceFileReadResult,
} from "@/lib/types";
import { useExplorerPort, type ScaffoldAssociation } from "@/ports";
import {
  useScaffoldControl,
  useScaffoldState,
} from "@/stores/ai/scaffolds";
import {
  resolveScaffoldAssociations,
  scaffoldAssociationsFromSurfaceAssociations,
  surfaceAssociationsForBinding,
} from "@/ui/workbench/contracts/scaffoldAssociations";
import {
  type SurfaceBindingDescriptor,
} from "@/ui/workbench/protocol";
import {
  consumeExplorerFileOpenRequest,
  useExplorerFileOpenRequest,
} from "./explorerOpenRequests";

type FileManagerTreeState = {
  tree: FileTreeNode | null;
  active_directory?: string | null;
  working_dir?: string | null;
};

export type ExplorerSurfaceStateInput =
  | SurfaceBindingDescriptor
  | {
      associations?: readonly ScaffoldAssociation[] | null;
      preferredScaffoldKey?: string;
      surfaceBinding?: SurfaceBindingDescriptor | null;
    }
  | null
  | undefined;

export function useExplorerSurfaceState(input?: ExplorerSurfaceStateInput) {
  const explorer = useExplorerPort();
  const activeSessionId = explorer.useCurrentSessionId();
  const binding = useMemo(() => normalizeExplorerSurfaceInput(input), [input]);
  const associations = useMemo<ScaffoldAssociation[]>(
    () =>
      binding.associations.length > 0
        ? [...binding.associations]
        : scaffoldAssociationsFromSurfaceAssociations(
            surfaceAssociationsForBinding(
              binding.surfaceBinding,
              activeSessionId,
            ),
          ),
    [activeSessionId, binding.associations, binding.surfaceBinding],
  );
  const resolvedAssociations = useMemo(
    () => resolveScaffoldAssociations(associations, activeSessionId),
    [activeSessionId, associations],
  );
  const preferredScaffoldKey = binding.preferredScaffoldKey ?? "file_manager";
  const scaffoldAssociation = useMemo(
    () =>
      resolvedAssociations.find(
        (association) => association.scaffoldKey === preferredScaffoldKey,
      ) ?? null,
    [preferredScaffoldKey, resolvedAssociations],
  );
  const sessionId = scaffoldAssociation?.sessionId ?? activeSessionId;
  const scaffoldKey = scaffoldAssociation?.scaffoldKey ?? preferredScaffoldKey;
  const fileManager = useScaffoldState<FileManagerState>(
    sessionId,
    scaffoldKey,
  );
  const fileManagerControl = useScaffoldControl(sessionId, scaffoldKey);
  const state = fileManager.state;
  const treeResult = useMemo<FileManagerTreeState | null>(
    () =>
      state
        ? {
            active_directory: state.active_directory ?? null,
            tree: state.tree ?? null,
            working_dir: state.working_dir ?? null,
          }
        : null,
    [state],
  );
  const treeLoading =
    fileManager.status === "idle" ||
    fileManager.status === "loading" ||
    fileManager.status === "stale";
  const treeError = fileManager.status === "error" ? fileManager.error ?? null : null;
  const [activeFile, setActiveFile] = useState<WorkspaceFileReadResult | null>(
    null,
  );
  const [previewCache, setPreviewCache] = useState<
    Record<string, WorkspaceFileReadResult>
  >({});
  const [activePath, setActivePath] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);

  // A session switch swaps the scaffold underneath this hook. The preview
  // cache is keyed by path alone, so without a reset the previous session's
  // file content would be served on a cache hit in the new session — and the
  // active selection would point at a file the new tree may not contain.
  const lastSessionRef = useRef(sessionId);
  useEffect(() => {
    if (lastSessionRef.current === sessionId) return;
    lastSessionRef.current = sessionId;
    setActiveFile(null);
    setActivePath(null);
    setPreviewCache({});
    setFileLoading(false);
    setFileError(null);
  }, [sessionId]);
  const openFiles = useMemo(
    () =>
      collectFileBlocks(state?.files).map(({ key, block }) => {
        const path = fileBlockPath(block, key);
        return workspaceReadFromFileBlock(block, path, previewCache[path]);
      }),
    [previewCache, state?.files],
  );

  const openFile = useCallback(
    async (node: FileTreeNode) => {
      if (node.is_dir || !node.path) return;
      setActivePath(node.path);
      setFileLoading(true);
      setFileError(null);
      try {
        await fileManagerControl.invoke("read", {
          path: node.path,
        });
        const file = await explorer.readFile(node.path, {
          cwd: treeResult?.working_dir ?? treeResult?.active_directory ?? null,
        });
        setActiveFile(file);
        setPreviewCache((current) => ({ ...current, [file.path]: file }));
      } catch (error) {
        setActiveFile(null);
        setFileError(formatExplorerError(error));
      } finally {
        setFileLoading(false);
      }
    },
    [
      explorer,
      fileManagerControl,
      treeResult?.active_directory,
      treeResult?.working_dir,
    ],
  );

  const selectOpenFile = useCallback(
    async (path: string) => {
      setActivePath(path);
      setFileError(null);
      const cached = previewCache[path];
      if (cached) {
        setActiveFile(cached);
        setFileLoading(false);
        return;
      }
      setFileLoading(true);
      try {
        const file = await explorer.readFile(path, {
          cwd: treeResult?.working_dir ?? treeResult?.active_directory ?? null,
        });
        setPreviewCache((current) => ({ ...current, [file.path]: file }));
        setActiveFile(file);
      } catch (error) {
        setActiveFile(null);
        setFileError(formatExplorerError(error));
      } finally {
        setFileLoading(false);
      }
    },
    [
      explorer,
      previewCache,
      treeResult?.active_directory,
      treeResult?.working_dir,
    ],
  );

  // Chat tool chips (and other surfaces) focus files here via the request
  // store; consume once handled so a remount doesn't replay a stale open.
  const openRequest = useExplorerFileOpenRequest();
  useEffect(() => {
    if (!openRequest) return;
    // consume returns false on an already-handled nonce (StrictMode runs
    // effects twice) — don't fire a second read for the same request.
    if (!consumeExplorerFileOpenRequest(openRequest.nonce)) return;
    void selectOpenFile(openRequest.path);
  }, [openRequest, selectOpenFile]);

  // Refs carry the freshest values across the awaited invoke below — other
  // opens/closes can land while it's in flight, and reading render-time
  // closures there picked replacement files from a stale list.
  const openFilesRef = useRef(openFiles);
  openFilesRef.current = openFiles;
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;
  const previewCacheRef = useRef(previewCache);
  previewCacheRef.current = previewCache;

  const closeOpenFile = useCallback(
    async (path: string) => {
      try {
        await fileManagerControl.invoke("close", { path });
      } catch (error) {
        console.error("file_manager.close failed", error);
      }
      const currentPaths = openFilesRef.current.map((openFile) => openFile.path);
      const closingIndex = currentPaths.indexOf(path);
      const nextPaths = currentPaths.filter((openPath) => openPath !== path);
      setPreviewCache((current) => {
        const nextCache = { ...current };
        delete nextCache[path];
        return nextCache;
      });
      if (activePathRef.current === path) {
        const replacementPath =
          nextPaths[Math.min(closingIndex, nextPaths.length - 1)] ?? null;
        const replacement = replacementPath
          ? previewCacheRef.current[replacementPath] ?? null
          : null;
        setActivePath(replacementPath);
        setActiveFile(replacement);
        setFileError(null);
        setFileLoading(false);
      }
    },
    [fileManagerControl],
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

function collectFileBlocks(
  files: FileManagerState["files"],
): Array<{ key: string | null; block: FileBlock }> {
  if (!files) return [];
  if (Array.isArray(files)) {
    return files.map((block) => ({ key: null, block }));
  }
  // The record key IS the file path in egregore's FileManagerState.
  return Object.entries(files).map(([key, block]) => ({ key, block }));
}

// Egregore's FileBlock is a serialized ScaffoldComponent: path rides in
// attrs.path (and as the files-record key), the raw text in aux.source.
// Top-level `content` is the rendered line-numbered body — last resort only.
function fileBlockPath(block: FileBlock, key: string | null): string {
  const attrPath = block.attrs?.path;
  if (typeof attrPath === "string" && attrPath) return attrPath;
  if (typeof block.path === "string" && block.path) return block.path;
  if (key) return key;
  return "untitled";
}

function workspaceReadFromFileBlock(
  block: FileBlock,
  path: string,
  cached?: WorkspaceFileReadResult,
): WorkspaceFileReadResult {
  if (cached) return cached;
  const auxSource = block.aux?.source;
  const contents =
    typeof auxSource === "string" ? auxSource : block.content ?? "";
  const auxLines = numberish(block.aux?.total_lines) ?? numberish(block.aux?.lines);
  const auxTokens = numberish(block.aux?.tokens);
  return {
    binary: false,
    contents,
    lines:
      auxLines ??
      block.lines ??
      (contents ? contents.split("\n").length : 0),
    path,
    size_bytes: contents.length,
    tokens:
      auxTokens ?? block.tokens ?? Math.max(0, Math.ceil(contents.length / 4)),
    truncated: false,
  };
}

function numberish(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value && !Number.isNaN(Number(value))) {
    return Number(value);
  }
  return null;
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

function normalizeExplorerSurfaceInput(input: ExplorerSurfaceStateInput): {
  associations: readonly ScaffoldAssociation[];
  preferredScaffoldKey?: string;
  surfaceBinding?: SurfaceBindingDescriptor | null;
} {
  if (!input) {
    return { associations: [] };
  }
  if ("mode" in input) {
    return {
      associations: [],
      surfaceBinding: input,
    };
  }
  return {
    associations: input.associations ?? [],
    ...(input.preferredScaffoldKey !== undefined
      ? { preferredScaffoldKey: input.preferredScaffoldKey }
      : {}),
    ...(input.surfaceBinding !== undefined
      ? { surfaceBinding: input.surfaceBinding }
      : {}),
  };
}
