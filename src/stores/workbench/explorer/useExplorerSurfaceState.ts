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
// Direct submodule import (not the barrel) so tests that mock
// "@/stores/ai/scaffolds" do not clobber this pure resolver.
import { resolveScaffoldContextSessionIds } from "@/stores/ai/scaffolds/scaffoldPortAdapter";
import type {
  ContextScopeBinding,
  ContextScopeSnapshot,
} from "@/ui/workbench/protocol/contextScopeBinding";
import { hasFileManagerOpenPath } from "@/lib/fileManagerContextPaths";
import { runUserAction } from "@/stores/userActions";
import {
  resolveScaffoldAssociations,
} from "@/ui/workbench/contracts/scaffoldAssociations";
import { useSessionStore } from "@/stores/session/sessions";
import {
  consumeExplorerFileOpenRequest,
  useExplorerFileOpenRequest,
} from "./explorerOpenRequests";
import { collectReadingPaths } from "./explorerReadingPaths";

type FileManagerTreeState = {
  tree: FileTreeNode | null;
  active_directory?: string | null;
  working_dir?: string | null;
};

export type ExplorerSurfaceStateInput =
  | {
      associations?: readonly ScaffoldAssociation[] | null;
      contextScopeBinding?: ContextScopeBinding;
      contextScopeSnapshot?: ContextScopeSnapshot;
      preferredScaffoldKey?: string;
    }
  | null
  | undefined;

export function useExplorerSurfaceState(input?: ExplorerSurfaceStateInput) {
  const explorer = useExplorerPort();
  const activeSessionId = explorer.useCurrentSessionId();
  const binding = useMemo(() => normalizeExplorerSurfaceInput(input), [input]);
  const associations = useMemo<ScaffoldAssociation[]>(
    () => [...binding.associations],
    [binding.associations],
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
  // C17: explicit scaffold association wins, then the surface's own
  // ContextScopeBinding (resolved via the active main-region snapshot), then
  // null. NEVER the ambient current session — an unscoped explorer stays empty.
  const sessionId =
    scaffoldAssociation?.sessionId ??
    resolveScaffoldContextSessionIds({
      associations: [],
      contextScopeBinding: binding.contextScopeBinding,
      contextScopeSnapshot: binding.contextScopeSnapshot,
    })[0] ??
    null;
  const scaffoldKey = scaffoldAssociation?.scaffoldKey ?? preferredScaffoldKey;
  const fileManager = useScaffoldState<FileManagerState>(
    sessionId,
    scaffoldKey,
  );
  const fileManagerControl = useScaffoldControl(sessionId, scaffoldKey);
  const state = fileManager.state;
  const workingDir = state?.working_dir ?? null;
  const activeDirectory = state?.active_directory ?? null;
  const [userHomePath, setUserHomePath] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (workingDir || activeDirectory) return;
    explorer
      .getUserHomePath()
      .then((homePath) => {
        if (cancelled) return;
        setUserHomePath(normalizeTreeRoot(homePath));
      })
      .catch(() => {
        if (!cancelled) setUserHomePath(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeDirectory, explorer, workingDir]);
  // The browsable tree is a VIEW of the filesystem (decoupled from the model's
  // open set, which is `state.files`/the tabs). file_manager carries NO `tree`
  // field, so source it from the workspace command rooted at the agent's
  // working dir. Unbound files panes root at the OS home resolved by the
  // desktop main process.
  const treeRoot = workingDir ?? activeDirectory ?? userHomePath;
  const [tree, setTree] = useState<FileTreeNode | null>(null);
  const [treeLoading, setTreeLoading] = useState(true);
  const [treeError, setTreeError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (!treeRoot) {
      setTree(null);
      setTreeLoading(true);
      setTreeError(null);
      return () => {
        cancelled = true;
      };
    }
    setTreeLoading(true);
    setTreeError(null);
    explorer
      .readWorkspaceTree(treeRoot)
      .then((result) => {
        if (cancelled) return;
        setTree(result.root ?? null);
      })
      .catch((error) => {
        if (cancelled) return;
        setTree(null);
        setTreeError(formatExplorerError(error));
      })
      .finally(() => {
        if (!cancelled) setTreeLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [explorer, treeRoot]);
  const treeResult = useMemo<FileManagerTreeState>(
    () => ({
      active_directory: activeDirectory,
      tree,
      working_dir: workingDir,
    }),
    [activeDirectory, tree, workingDir],
  );
  const [activeFile, setActiveFile] = useState<WorkspaceFileReadResult | null>(
    null,
  );
  const [previewCache, setPreviewCache] = useState<
    Record<string, WorkspaceFileReadResult>
  >({});
  const [localOpenPaths, setLocalOpenPaths] = useState<string[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [newFileTabActive, setNewFileTabActive] = useState(false);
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
    setNewFileTabActive(false);
    setPreviewCache({});
    setLocalOpenPaths([]);
    setFileLoading(false);
    setFileError(null);
  }, [sessionId]);
  const contextOpenFiles = useMemo(
    () =>
      collectFileBlocks(state?.files).map(({ key, block }) => {
        const path = fileBlockPath(block, key);
        return workspaceReadFromFileBlock(block, path, previewCache[path]);
      }),
    [previewCache, state?.files],
  );
  const contextOpenPaths = useMemo(
    () => new Set(contextOpenFiles.map((file) => file.path)),
    [contextOpenFiles],
  );
  const openFiles = useMemo(() => {
    const byPath = new Map<string, WorkspaceFileReadResult>();
    for (const file of contextOpenFiles) {
      byPath.set(file.path, file);
    }
    for (const path of localOpenPaths) {
      if (byPath.has(path)) continue;
      const file = previewCache[path];
      if (file) byPath.set(path, file);
    }
    return [...byPath.values()];
  }, [contextOpenFiles, localOpenPaths, previewCache]);

  // Running tool calls from the active session — used to highlight files the
  // agent is currently touching in the explorer. Fall back to an empty array
  // when there are no running calls so the Set is stable.
  const activeToolCalls = useSessionStore().toolCalls;
  const readingPaths = useMemo(
    () => collectReadingPaths(activeToolCalls),
    [activeToolCalls],
  );

  const openFile = useCallback(
    async (node: FileTreeNode) => {
      if (node.is_dir || !node.path) return;
      setNewFileTabActive(false);
      setActivePath(node.path);
      setFileLoading(true);
      setFileError(null);
      try {
        // View only — browsing a file in the tree must NOT sync it into the
        // model's context. Syncing is the deliberate right-click lever
        // (syncFileToContext). Viewing ≠ syncing.
        const file = await explorer.readFile(node.path, {
          cwd: treeResult?.working_dir ?? treeResult?.active_directory ?? null,
        });
        setActiveFile(file);
        setPreviewCache((current) => ({ ...current, [file.path]: file }));
        setLocalOpenPaths((current) =>
          current.includes(file.path) ? current : [...current, file.path],
        );
      } catch (error) {
        setActiveFile(null);
        setFileError(formatExplorerError(error));
      } finally {
        setFileLoading(false);
      }
    },
    [
      explorer,
      treeResult?.active_directory,
      treeResult?.working_dir,
    ],
  );

  const selectOpenFile = useCallback(
    async (path: string) => {
      setNewFileTabActive(false);
      setActivePath(path);
      setFileError(null);
      const cached = previewCache[path];
      if (cached) {
        setActiveFile(cached);
        setLocalOpenPaths((current) =>
          current.includes(path) || contextOpenPaths.has(path)
            ? current
            : [...current, path],
        );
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
        setLocalOpenPaths((current) =>
          current.includes(file.path) || contextOpenPaths.has(file.path)
            ? current
            : [...current, file.path],
        );
      } catch (error) {
        setActiveFile(null);
        setFileError(formatExplorerError(error));
      } finally {
        setFileLoading(false);
      }
    },
    [
      explorer,
      contextOpenPaths,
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
  const contextOpenPathsRef = useRef(contextOpenPaths);
  contextOpenPathsRef.current = contextOpenPaths;
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;
  const previewCacheRef = useRef(previewCache);
  previewCacheRef.current = previewCache;

  const refreshFile = useCallback(
    async (path: string) => {
      const file = await explorer.readFile(path, {
        cwd: treeResult?.working_dir ?? treeResult?.active_directory ?? null,
      });
      setPreviewCache((current) => ({ ...current, [file.path]: file }));
      if (activePathRef.current === path) setActiveFile(file);
      return file;
    },
    [explorer, treeResult?.active_directory, treeResult?.working_dir],
  );

  const saveFile = useCallback(
    async (
      path: string,
      contents: string,
      expectedContents: string,
      actionId: string,
    ): Promise<WorkspaceFileReadResult> => {
      if (!sessionId) {
        throw new Error("Bind this Files pane to a session before editing.");
      }
      await fileManagerControl.invoke("read", { path });
      await fileManagerControl.invoke(
        "edit_exact",
        {
          path,
          expected_content: expectedContents,
          content: contents,
        },
        { actionId },
      );
      const afterRecord = await fileManagerControl.refresh();
      const saved =
        workspaceReadFromFileManagerState(
          (afterRecord?.state ?? null) as FileManagerState | null,
          path,
        ) ?? workspaceReadFromContents(path, contents);
      setPreviewCache((current) => ({ ...current, [saved.path]: saved }));
      if (activePathRef.current === path) setActiveFile(saved);
      return saved;
    },
    [
      fileManagerControl,
      sessionId,
    ],
  );

  const closeOpenFile = useCallback(
    async (path: string) => {
      if (contextOpenPathsRef.current.has(path)) {
        try {
          await fileManagerControl.invoke("close", { path });
        } catch (error) {
          console.error("file_manager.close failed", error);
        }
      }
      const currentPaths = openFilesRef.current.map((openFile) => openFile.path);
      const closingIndex = currentPaths.indexOf(path);
      const nextPaths = currentPaths.filter((openPath) => openPath !== path);
      setLocalOpenPaths((current) => current.filter((openPath) => openPath !== path));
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

  const startNewFileTab = useCallback(() => {
    // A new tab is a UI-owned path draft, not a synthetic filesystem or
    // file_manager record. Existing real tabs and their preview cache remain.
    setNewFileTabActive(true);
    setActivePath(null);
    setActiveFile(null);
    setFileError(null);
    setFileLoading(false);
  }, []);

  const syncFileToContext = useCallback(
    async (path: string) => {
      // Deliberate sync: add this file to the model's context (the file_manager
      // open set). No-op if already synced. The ONLY place an invoke belongs in
      // this surface — viewing/browsing never syncs.
      if (hasFileManagerOpenPath(contextOpenPathsRef.current, path)) return;
      await runUserAction(
        () => fileManagerControl.invoke("read", { path }),
        {
          area: "explorer",
          action: "file.sync",
          details: { path },
          message: "Could not sync file into context.",
          sessionId,
          target: { kind: "file", id: path },
        },
      );
    },
    [fileManagerControl, sessionId],
  );

  const removeFileFromContext = useCallback(
    async (path: string) => {
      await runUserAction(
        () => fileManagerControl.invoke("close", { path }),
        {
          area: "explorer",
          action: "file.remove",
          details: { path },
          message: "Could not remove file from context.",
          sessionId,
          target: { kind: "file", id: path },
        },
      );
    },
    [fileManagerControl, sessionId],
  );

  return {
    activeFile,
    activePath,
    canEditFile:
      Boolean(sessionId) &&
      (fileManager.status === "ready" || fileManager.status === "stale"),
    closeOpenFile,
    fileError,
    fileLoading,
    openFile,
    openFiles,
    newFileTabActive,
    readingPaths,
    refreshFile,
    saveFile,
    removeFileFromContext,
    selectOpenFile,
    startNewFileTab,
    // The resolved C17 session this explorer reads from (null when unscoped).
    // Exposed so callers/tests can observe the context resolution outcome.
    sessionId,
    syncedPaths: contextOpenPaths,
    syncFileToContext,
    tree: treeResult?.tree ?? null,
    treeError,
    treeLoading,
  };
}

function normalizeTreeRoot(path: string | null | undefined): string | null {
  if (!path || path === "/") return null;
  return path;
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

function workspaceReadFromFileManagerState(
  state: FileManagerState | null,
  path: string,
): WorkspaceFileReadResult | null {
  const match = collectFileBlocks(state?.files).find(
    ({ key, block }) => fileBlockPath(block, key) === path,
  );
  return match ? workspaceReadFromFileBlock(match.block, path) : null;
}

function workspaceReadFromContents(
  path: string,
  contents: string,
): WorkspaceFileReadResult {
  return {
    binary: false,
    contents,
    lines: contents ? contents.split("\n").length : 0,
    path,
    size_bytes: new TextEncoder().encode(contents).byteLength,
    tokens: Math.max(0, Math.ceil(contents.length / 4)),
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
  contextScopeBinding?: ContextScopeBinding;
  contextScopeSnapshot?: ContextScopeSnapshot;
  preferredScaffoldKey?: string;
} {
  if (!input) {
    return { associations: [] };
  }
  return {
    associations: input.associations ?? [],
    ...(input.contextScopeBinding !== undefined
      ? { contextScopeBinding: input.contextScopeBinding }
      : {}),
    ...(input.contextScopeSnapshot !== undefined
      ? { contextScopeSnapshot: input.contextScopeSnapshot }
      : {}),
    ...(input.preferredScaffoldKey !== undefined
      ? { preferredScaffoldKey: input.preferredScaffoldKey }
      : {}),
  };
}
