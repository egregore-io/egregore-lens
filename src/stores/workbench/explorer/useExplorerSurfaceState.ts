import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { reportRendererFailure } from "@/lib/rendererLog";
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
import {
  addsTransportTruncation,
  countTransportTruncationMarkers,
  isShortenedText,
} from "@/lib/transportTruncation";
import { runUserAction, surfaceUserActionError } from "@/stores/userActions";
import { toast as showToast } from "@/stores/toasts";
import {
  resolveScaffoldAssociations,
} from "@/ui/workbench/contracts/scaffoldAssociations";
import { useSessionStore } from "@/stores/session/sessions";
import {
  consumeExplorerFileOpenRequest,
  useExplorerFileOpenRequest,
} from "./explorerOpenRequests";
import { collectReadingPaths } from "./explorerReadingPaths";
import {
  NATIVE_AUTHORITY_UNKNOWN,
  type FileEditWriter,
  type OpenFileEdit,
  type SaveFileEdit,
} from "./useFileEditing";
import type { SurfaceInstanceStateContract } from "@/ui/workbench/contracts";
import { readFilesSurfaceState, visitedAs, visitedWith } from "@/ui/features/files/filesSurfaceState";
import {
  clearRelocatedSnapshots,
  clearSurfacePreserving,
  isRelocatedSnapshotValidForSession,
  isSurfacePreserving,
  peekRelocatedExplorerSnapshot,
  retireSuspendedFilesSurface,
  saveRelocatedExplorerSnapshot,
  usePreviewPlacementMode,
} from "./previewPlacement";

type FileManagerTreeState = {
  tree: FileTreeNode | null;
  active_directory?: string | null;
  working_dir?: string | null;
};

export type ExternalFileOpenOptions = {
  commentThreadRef?: string;
  line?: number;
  nonce?: number;
  alreadyOpen?: boolean;
};

export type ExplorerSurfaceStateInput =
  | {
      associations?: readonly ScaffoldAssociation[] | null;
      contextScopeBinding?: ContextScopeBinding;
      contextScopeSnapshot?: ContextScopeSnapshot;
      instanceState?: SurfaceInstanceStateContract;
      /** Guard invoked before an external file-open request replaces the active file. */
      onBeforeExternalOpen?: (
        path: string,
        run: () => void,
        options?: ExternalFileOpenOptions,
      ) => void;
      onExternalFileOpen?: (
        path: string,
        run: () => void,
        options?: ExternalFileOpenOptions,
      ) => void;
      preferredScaffoldKey?: string;
      surfaceId?: string | null;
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
  const previewPlacementMode = usePreviewPlacementMode();
  const isPinned = previewPlacementMode === "pinned";
  const isPinnedRef = useRef(isPinned);
  isPinnedRef.current = isPinned;
  const surfaceId = binding.surfaceId ?? null;
  const surfaceIdRef = useRef(surfaceId);
  surfaceIdRef.current = surfaceId;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const initialRelocatedRef = useRef<ReturnType<typeof peekRelocatedExplorerSnapshot>>(
    (() => {
      if (!surfaceId || !isSurfacePreserving(surfaceId)) return null;
      const candidate = peekRelocatedExplorerSnapshot(surfaceId);
      if (!candidate) return null;
      if (!isRelocatedSnapshotValidForSession(candidate.sessionId, sessionId)) {
        // Non-pinned Files tab was hidden across a main-session switch:
        // retire the stale session's visit & any suspended binary grant, while
        // letting useFileEditing surface any unsaved text as a Copy/Discard
        // retired draft without carrying the old writer into the new session.
        retireSuspendedFilesSurface(surfaceId, { keepTextDraftForRecovery: true });
        return null;
      }
      return candidate;
    })(),
  );
  const [activeFile, setActiveFile] = useState<WorkspaceFileReadResult | null>(
    () => initialRelocatedRef.current?.activeFile ?? null,
  );
  const [previewCache, setPreviewCache] = useState<
    Record<string, WorkspaceFileReadResult>
  >(() => initialRelocatedRef.current?.previewCache ?? {});
  const previewCacheRef = useRef(previewCache);
  previewCacheRef.current = previewCache;
  const filesState = readFilesSurfaceState(binding.instanceState);
  const activePath = filesState.activePath;
  const newFileTabActive = filesState.newTabOpen;
  const treeOpen = filesState.treeOpen;
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const hydrationRequestedRef = useRef<string | null>(null);

  // "This visit", for the host's edit admission: one id per pane mount and
  // session. Every Files read sends it, so the host knows which selected paths
  // this visit opened. The selected path is kept apart from the resolved
  // preview path, and every new selection moves the file-visit generation that
  // fences late edit results.
  const visitIdRef = useRef(initialRelocatedRef.current?.visitId ?? newVisitId());
  const selectedPathsRef = useRef(
    new Map<string, string>(initialRelocatedRef.current?.selectedPaths ?? []),
  );
  const fileVisitRef = useRef(initialRelocatedRef.current?.fileVisit ?? 0);
  const [fileVisit, setFileVisit] = useState(
    () => initialRelocatedRef.current?.fileVisit ?? 0,
  );
  const nextFileVisit = useCallback(() => {
    fileVisitRef.current += 1;
    setFileVisit(fileVisitRef.current);
  }, []);
  // The visit at which each path was last explicitly opened or selected. A
  // close that started earlier must not remove a path the user reopened since.
  const pathOpenedAtRef = useRef(new Map<string, number>());
  useEffect(() => {
    if (!surfaceId) return;
    saveRelocatedExplorerSnapshot(surfaceId, {
      visitId: visitIdRef.current,
      activeFile,
      previewCache,
      selectedPaths: [...selectedPathsRef.current.entries()],
      fileVisit,
      sessionId,
    });
  }, [activeFile, fileVisit, previewCache, sessionId, surfaceId]);

  useEffect(() => {
    if (surfaceId && isSurfacePreserving(surfaceId)) {
      clearSurfacePreserving(surfaceId);
    }
  }, [surfaceId]);

  // Reads for a file visit. The selected-path record and every publication of
  // the result belong to that visit only: a read that returns after the user
  // moved on changes nothing.
  // Unmounting retires every pending completion of this pane (unless relocating
  // across layout regions or suspended as a background tab, in which case state
  // transfers intact to the next mount).
  const paneAliveRef = useRef(true);
  useEffect(() => {
    paneAliveRef.current = true;
    return () => {
      const currentSurfaceId = surfaceIdRef.current;
      if (currentSurfaceId && isSurfacePreserving(currentSurfaceId)) {
        saveRelocatedExplorerSnapshot(currentSurfaceId, {
          visitId: visitIdRef.current,
          activeFile: activeFileRef.current,
          previewCache: previewCacheRef.current,
          selectedPaths: [...selectedPathsRef.current.entries()],
          fileVisit: fileVisitRef.current,
          sessionId: sessionIdRef.current,
        });
        return;
      }
      if (currentSurfaceId) clearRelocatedSnapshots(currentSurfaceId);
      paneAliveRef.current = false;
      fileVisitRef.current += 1;
      // The retired read no longer counts as one under way. React can attach
      // this same pane again with its state kept (StrictMode mounts, unmounts
      // and mounts every new pane in development): the rehydration below then
      // reads the active path anew. Left set, it waited on a read whose result
      // was just retired, and the pane showed loading for good (a file opened
      // from chat into a Files pane the click itself mounted).
      hydrationRequestedRef.current = null;
    };
  }, []);
  const readSelected = useCallback(
    async (selectedPath: string, cwd: string | null, visit = fileVisitRef.current) => {
      const file = await explorer.readFile(selectedPath, {
        cwd,
        visitId: visitIdRef.current,
      });
      if (fileVisitRef.current === visit) selectedPathsRef.current.set(file.path, selectedPath);
      return file;
    },
    [explorer],
  );

  // A session switch swaps the scaffold underneath this hook. Clear the
  // per-session preview cache and advance the edit visit so unsaved drafts and
  // grants stay fenced per session, while preserving the operator's open file
  // tabs, active selection, and expanded folders in instanceState.
  // When preview placement is "pinned", shield activeFile and live edits too.
  const lastSessionRef = useRef(sessionId);
  const sessionChanged = lastSessionRef.current !== sessionId && !isPinned;
  useEffect(() => {
    if (lastSessionRef.current === sessionId) return;
    lastSessionRef.current = sessionId;
    if (isPinnedRef.current) return;
    hydrationRequestedRef.current = null;
    visitIdRef.current = newVisitId();
    selectedPathsRef.current.clear();
    nextFileVisit();
    setActiveFile(null);
    setPreviewCache({});
    setFileLoading(false);
    setFileError(null);
  }, [nextFileVisit, sessionId]);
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
  const openPaths = useMemo(
    () => [
      ...new Set([
        ...contextOpenFiles.map((file) => file.path),
        ...filesState.openPaths,
      ]),
    ],
    [contextOpenFiles, filesState.openPaths],
  );
  const fileByPath = useMemo(() => {
    const byPath = new Map<string, WorkspaceFileReadResult>();
    for (const file of contextOpenFiles) byPath.set(file.path, file);
    for (const [path, file] of Object.entries(previewCache)) {
      byPath.set(path, file);
    }
    return byPath;
  }, [contextOpenFiles, previewCache]);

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
      nextFileVisit();
      const visit = fileVisitRef.current;
      pathOpenedAtRef.current.set(node.path, visit);
      hydrationRequestedRef.current = node.path;
      binding.instanceState.patch({
        activePath: node.path,
        newTabOpen: false,
        ...visitedWith(readFilesSurfaceState(binding.instanceState), node.path),
      });
      setFileLoading(true);
      setFileError(null);
      try {
        // View only — browsing a file in the tree must NOT sync it into the
        // model's context. Syncing is the deliberate right-click lever
        // Viewing never syncs a file into agent context.
        const file = await readSelected(
          node.path,
          treeResult?.working_dir ?? treeResult?.active_directory ?? null,
          visit,
        );
        if (fileVisitRef.current !== visit) return;
        setActiveFile(file);
        setPreviewCache((current) => ({ ...current, [file.path]: file }));
        addOpenPath(binding.instanceState, file.path);
      } catch (error) {
        if (fileVisitRef.current !== visit) return;
        setActiveFile(null);
        setFileError(formatExplorerError(error));
      } finally {
        if (fileVisitRef.current === visit) setFileLoading(false);
      }
    },
    [
      binding.instanceState,
      nextFileVisit,
      readSelected,
      treeResult?.active_directory,
      treeResult?.working_dir,
    ],
  );

  const selectOpenFile = useCallback(
    async (path: string) => {
      nextFileVisit();
      const visit = fileVisitRef.current;
      pathOpenedAtRef.current.set(path, visit);
      hydrationRequestedRef.current = path;
      binding.instanceState.patch({
        activePath: path,
        newTabOpen: false,
        ...visitedWith(readFilesSurfaceState(binding.instanceState), path),
      });
      setFileError(null);
      const cached = fileByPath.get(path);
      if (cached) {
        setActiveFile(cached);
        addOpenPath(binding.instanceState, path);
        setFileLoading(false);
        return;
      }
      setFileLoading(true);
      try {
        const file = await readSelected(
          path,
          treeResult?.working_dir ?? treeResult?.active_directory ?? null,
          visit,
        );
        if (fileVisitRef.current !== visit) return;
        setPreviewCache((current) => ({ ...current, [file.path]: file }));
        setActiveFile(file);
        addOpenPath(binding.instanceState, file.path);
      } catch (error) {
        if (fileVisitRef.current !== visit) return;
        setActiveFile(null);
        setFileError(formatExplorerError(error));
      } finally {
        if (fileVisitRef.current === visit) setFileLoading(false);
      }
    },
    [
      binding.instanceState,
      fileByPath,
      nextFileVisit,
      readSelected,
      treeResult?.active_directory,
      treeResult?.working_dir,
    ],
  );

  const selectOpenFileTab = useCallback(
    (path: string) => {
      void selectOpenFile(path);
    },
    [selectOpenFile],
  );

  const onBeforeExternalOpenRef = useRef(input?.onBeforeExternalOpen);
  onBeforeExternalOpenRef.current = input?.onBeforeExternalOpen;

  // Chat tool chips (and other surfaces) focus files here via the request
  // store; consume once handled so a remount doesn't replay a stale open.
  const onExternalFileOpenRef = useRef(
    input?.onExternalFileOpen ?? input?.onBeforeExternalOpen,
  );
  onExternalFileOpenRef.current =
    input?.onExternalFileOpen ?? input?.onBeforeExternalOpen;
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;
  const activeFileRef = useRef(activeFile);
  activeFileRef.current = activeFile;
  const fileErrorRef = useRef(fileError);
  fileErrorRef.current = fileError;
  const newFileTabActiveRef = useRef(newFileTabActive);
  newFileTabActiveRef.current = newFileTabActive;
  const openRequest = useExplorerFileOpenRequest();
  useEffect(() => {
    if (!openRequest) return;
    // Requests addressed to a specific Files seat must never be consumed by
    // another mounted Files pane (e.g. "Open in right rail" from main Files).
    if (
      openRequest.targetSurfaceId &&
      openRequest.targetSurfaceId !== binding.surfaceId
    ) {
      return;
    }
    // consume returns false on an already-handled nonce (StrictMode runs
    // effects twice) — don't fire a second read for the same request.
    if (!consumeExplorerFileOpenRequest(openRequest.nonce)) return;
    // If this Files seat is already showing this exact file (and not in an
    // error state or on the blank new-file tab), revealing it must NOT advance
    // `fileVisit` — advancing `fileVisit` discards active binary staging.
    const openOptions: ExternalFileOpenOptions | undefined =
      openRequest.commentThreadRef || openRequest.line
        ? {
            ...(openRequest.commentThreadRef ? { commentThreadRef: openRequest.commentThreadRef } : {}),
            ...(openRequest.line ? { line: openRequest.line } : {}),
            nonce: openRequest.nonce,
          }
        : undefined;
    if (
      !newFileTabActiveRef.current &&
      !fileErrorRef.current &&
      activeFileRef.current?.path === openRequest.path &&
      activePathRef.current === openRequest.path
    ) {
      if (openOptions && onExternalFileOpenRef.current) {
        onExternalFileOpenRef.current(openRequest.path, () => {}, {
          ...openOptions,
          alreadyOpen: true,
        });
      }
      return;
    }
    const run = () => {
      void selectOpenFile(openRequest.path);
    };
    if (onExternalFileOpenRef.current) {
      if (openOptions) {
        onExternalFileOpenRef.current(openRequest.path, run, openOptions);
      } else {
        onExternalFileOpenRef.current(openRequest.path, run);
      }
      return;
    }
    run();
  }, [binding.surfaceId, openRequest, selectOpenFile]);

  // Refs carry the freshest values across the awaited invoke below — other
  // opens/closes can land while it's in flight, and reading render-time
  // closures there picked replacement files from a stale list.
  const openPathsRef = useRef(openPaths);
  openPathsRef.current = openPaths;
  const contextOpenPathsRef = useRef(contextOpenPaths);
  contextOpenPathsRef.current = contextOpenPaths;
  const instanceStateRef = useRef(binding.instanceState);
  instanceStateRef.current = binding.instanceState;

  // Pane remounts intentionally discard file bytes while retaining the
  // path-backed tab state. Rehydrate only the active payload; the tabs can
  // render immediately from openPaths while this read is pending. A selection
  // whose own read was retired before it landed (the pane was attached again)
  // finishes here, so its file joins the tabs as a direct selection's does.
  useEffect(() => {
    if (sessionChanged || newFileTabActive || !activePath) return;
    const available = fileByPath.get(activePath);
    if (available) {
      setActiveFile((current) =>
        current?.path === available.path && current.contents === available.contents
          ? current
          : available,
      );
      if (hydrationRequestedRef.current !== activePath) {
        setFileLoading(false);
        setFileError(null);
      }
      return;
    }
    if (hydrationRequestedRef.current === activePath) return;
    hydrationRequestedRef.current = activePath;
    let cancelled = false;
    const visit = fileVisitRef.current;
    const owns = () => !cancelled && fileVisitRef.current === visit;
    setFileLoading(true);
    setFileError(null);
    readSelected(
      activePath,
      treeResult?.working_dir ?? treeResult?.active_directory ?? null,
      visit,
    )
      .then((file) => {
        if (!owns()) return;
        setPreviewCache((current) => ({ ...current, [file.path]: file }));
        setActiveFile(file);
        addOpenPath(instanceStateRef.current, file.path);
      })
      .catch((error) => {
        if (!owns()) return;
        setActiveFile(null);
        setFileError(formatExplorerError(error));
      })
      .finally(() => {
        if (owns()) setFileLoading(false);
      });
    return () => {
      cancelled = true;
      if (hydrationRequestedRef.current === activePath) {
        hydrationRequestedRef.current = null;
      }
    };
  }, [
    activePath,
    fileByPath,
    newFileTabActive,
    readSelected,
    sessionChanged,
    treeResult?.active_directory,
    treeResult?.working_dir,
  ]);

  const refreshFile = useCallback(
    async (path: string) => {
      const visit = fileVisitRef.current;
      const file = await readSelected(
        selectedPathsRef.current.get(path) ?? path,
        treeResult?.working_dir ?? treeResult?.active_directory ?? null,
        visit,
      );
      if (fileVisitRef.current === visit) {
        setPreviewCache((current) => ({ ...current, [file.path]: file }));
        if (activePathRef.current === path) setActiveFile(file);
      }
      return file;
    },
    [readSelected, treeResult?.active_directory, treeResult?.working_dir],
  );

  // Before Edit, the writer is known only when no session is bound (then it is
  // the workspace door). With a session, it is decided at Edit by asking the
  // backend about THIS session: a cached files map, a `{}` read or a session id
  // proves neither binding nor writability.
  const fileEditWriter: FileEditWriter | null = sessionId ? null : "workspace";

  // The workspace route alone: the exact bytes of the path the user selected in
  // this visit, admitted by the host, and their grant.
  // Edit binds only the file of the one live selection: never a file whose
  // pane has already moved to another (still loading) selection.
  const fileLoadingRef = useRef(fileLoading);
  fileLoadingRef.current = fileLoading;
  const refreshCleanPreview = useCallback(async (
    baseline: WorkspaceFileReadResult,
    stillReading: () => boolean,
  ) => {
    const selectedPath = activePathRef.current;
    if (!selectedPath) return;
    const previouslyRead = selectedPathsRef.current.get(baseline.path) === selectedPath;
    // A session save can leave a projected preview without a disk stamp.
    // Adopt a disk revision only if this pane already read that exact path.
    if ((!baseline.file_stamp || selectedPath !== baseline.path) && !previouslyRead) return;
    const visit = fileVisitRef.current;
    const session = sessionIdRef.current;
    const instance = instanceStateRef.current;
    const owns = () =>
      stillReading() && paneAliveRef.current && fileVisitRef.current === visit &&
      sessionIdRef.current === session && instanceStateRef.current === instance &&
      !fileLoadingRef.current && activePathRef.current === selectedPath && activeFileRef.current === baseline;
    if (!owns()) return;
    // Both reads are presentation only: bind the selected spelling to the
    // same canonical target, and never supply a workspace edit admission id.
    const options = {
      cwd: treeResult.working_dir ?? treeResult.active_directory ?? null,
      expectedPath: baseline.path,
    };
    try {
      const info = await explorer.readFile(selectedPath, { ...options, maxBytes: 0 });
      if (!owns() || info.path !== baseline.path || !info.file_stamp || info.file_stamp === baseline.file_stamp) return;
      const fresh = await explorer.readFile(selectedPath, options);
      if (!owns() || fresh.path !== baseline.path || !fresh.file_stamp || fresh.file_stamp === baseline.file_stamp) return;
      setPreviewCache((current) => current[baseline.path] === baseline
        ? { ...current, [baseline.path]: fresh }
        : current);
      setActiveFile((current) => current === baseline ? fresh : current);
    } catch (error) {
      // An atomic replacement or transient error may briefly make the path
      // unavailable. Keep the last good preview and try on the next check.
      reportRendererFailure(
        "files.preview.refresh_failed",
        "lens.explorer.preview",
        `clean file preview refresh failed (${selectedPath})`,
        { error, details: { path: selectedPath } },
      );
    }
  }, [explorer, treeResult.active_directory, treeResult.working_dir]);
  const assertLiveSelection = useCallback((file: WorkspaceFileReadResult) => {
    const active = activePathRef.current;
    const live =
      !fileLoadingRef.current &&
      active !== null &&
      (active === file.path || selectedPathsRef.current.get(file.path) === active);
    if (!live) throw new Error("This file is no longer the one shown. Press Edit again.");
  }, []);

  const retired = () => new Error("This file is no longer the one shown. Press Edit again.");
  // A shortened preview (it carries the bridge's truncation note) is never an
  // editable buffer, nor saved over the file: it would cut its tail.
  const shortenedPreview = () =>
    new Error("Lens holds only a shortened preview of this file, so it cannot be edited here.");
  const openWorkspaceFileEdit = useCallback<OpenFileEdit>(
    async (file) => {
      assertLiveSelection(file);
      const visit = fileVisitRef.current;
      const selectedPath = activePathRef.current ?? file.path;
      const visitId = visitIdRef.current;
      // The host admits only a path Files read in this visit. A tab shown from
      // a scaffold or context cache was never read by the host, and cached
      // bytes never count as a host read: take the exact visit-tagged preview
      // of the selected path first.
      const fresh = await readSelected(
        selectedPath,
        treeResult?.working_dir ?? treeResult?.active_directory ?? null,
        visit,
      );
      if (fileVisitRef.current !== visit) throw retired();
      const opened = await explorer.beginWorkspaceFileEdit(selectedPath, visitId);
      if (fileVisitRef.current !== visit) throw retired();
      if (!opened.editable || !opened.grant_id || opened.text == null) {
        throw new Error(opened.reason ?? "It cannot be edited here.");
      }
      // The grant must name the file this pane DISPLAYED. (The host already
      // binds the grant to what the tagged read showed.) If the path now names
      // another file, show that file and require a new explicit Edit.
      if (opened.path !== file.path) {
        setPreviewCache((current) => ({ ...current, [fresh.path]: fresh }));
        setActiveFile(fresh);
        throw new Error(
          "This path now names a different file than the one shown. It is shown now. Press Edit again.",
        );
      }
      return {
        writer: "workspace",
        path: selectedPath,
        grantId: opened.grant_id,
        baseContents: opened.text,
        bom: opened.bom,
        visitId,
        owner: visitId,
      };
    },
    [assertLiveSelection, explorer, readSelected, treeResult?.active_directory, treeResult?.working_dir],
  );

  // Binary workspace edit preparation: binds to the live selection, takes a
  // fresh visit-tagged host read of the selected spelling so cached tabs and
  // symlinks go through real host admission, and returns the exact selected
  // spelling + pane admission token.
  const prepareBinaryFileEdit = useCallback(
    async (file: WorkspaceFileReadResult): Promise<{ selectedPath: string; visitId: string }> => {
      assertLiveSelection(file);
      const visit = fileVisitRef.current;
      const selectedPath = activePathRef.current ?? file.path;
      const visitId = visitIdRef.current;
      const fresh = await readSelected(
        selectedPath,
        treeResult?.working_dir ?? treeResult?.active_directory ?? null,
        visit,
      );
      if (fileVisitRef.current !== visit) throw retired();
      if (fresh.path !== file.path) {
        setPreviewCache((current) => ({ ...current, [fresh.path]: fresh }));
        setActiveFile(fresh);
        throw new Error(
          "This path now names a different file than the one shown. It is shown now. Press Edit again.",
        );
      }
      return { selectedPath, visitId };
    },
    [assertLiveSelection, readSelected, treeResult?.active_directory, treeResult?.working_dir],
  );

  // Chooses the writer when the edit begins; the binding never changes after.
  const openFileEdit = useCallback<OpenFileEdit>(
    async (file) => {
      assertLiveSelection(file);
      const visit = fileVisitRef.current;
      const sessionAtStart = sessionIdRef.current;
      if (!sessionAtStart) return openWorkspaceFileEdit(file);
      let native: "bound" | "absent";
      try {
        native = await explorer.probeNativeFileManager(sessionAtStart);
      } catch {
        throw Object.assign(
          new Error("Lens could not confirm whether this chat's file manager is running."),
          { code: NATIVE_AUTHORITY_UNKNOWN },
        );
      }
      if (sessionIdRef.current !== sessionAtStart) {
        throw new Error("This Files pane changed chats while opening. Press Edit again.");
      }
      if (fileVisitRef.current !== visit) throw retired();
      if (native === "bound") {
        // The session writer edits the preview text itself, unverified by any
        // door: a preview that carries a truncation note is not the file.
        if (countTransportTruncationMarkers(file.contents) > 0) throw shortenedPreview();
        return {
          writer: "session",
          path: file.path,
          sessionId: sessionAtStart,
          baseContents: file.contents,
          owner: visitIdRef.current,
        };
      }
      return openWorkspaceFileEdit(file);
    },
    [assertLiveSelection, explorer, openWorkspaceFileEdit],
  );

  const saveFile = useCallback<SaveFileEdit>(
    async (binding, contents, actionId) => {
      const path = binding.path;
      // The owner of this save's follow-ups: the visit (selection), the pane
      // visit id and the session it was dispatched in. A save that outlives its
      // owner still completes as its own action (its result and fact), but its
      // follow-up reads, cache writes and toasts are reserved for the owner.
      const visitAtStart = fileVisitRef.current;
      const paneVisitId = visitIdRef.current;
      const sessionAtStart = sessionIdRef.current;
      const owns = () =>
        fileVisitRef.current === visitAtStart && sessionIdRef.current === sessionAtStart;
      // Dispatch-time proof: the binding belongs to this pane visit. A binding
      // made in another pane mount or session is refused before any port call.
      const bindingOwner = binding.owner ?? (binding.writer === "workspace" ? binding.visitId : null);
      if (bindingOwner && bindingOwner !== paneVisitId) {
        throw new Error(
          "This edit belongs to an earlier visit of this file (another chat or pane). Your text is still here.",
        );
      }
      // Defence in depth: never send a shortened buffer to any writer.
      // The workspace baseline was proven whole at Edit; the session baseline
      // is the preview, so a truncation note anywhere in it refuses too.
      if (
        binding.writer === "session"
          ? isShortenedText(binding.baseContents, contents)
          : addsTransportTruncation(binding.baseContents, contents)
      ) {
        throw new Error(
          "This text is a shortened preview, not the whole file, so it was not saved. Your text is still here.",
        );
      }
      if (binding.writer === "session") {
        if (sessionIdRef.current !== binding.sessionId) {
          throw new Error(
            "This edit was started in a chat that is no longer bound to this Files pane. Your text is still here.",
          );
        }
        await fileManagerControl.invoke("read", { path });
        // The write itself is never sent for a pane visit that ended meanwhile.
        if (!owns()) {
          throw new Error(
            "This Files pane moved on before the save was sent. Your text is still here.",
          );
        }
        await fileManagerControl.invoke(
          "edit_exact",
          {
            path,
            expected_content: binding.baseContents,
            content: contents,
          },
          { actionId },
        );
        if (!owns()) return workspaceReadFromContents(path, contents);
        const afterRecord = await fileManagerControl.refresh();
        const saved =
          workspaceReadFromFileManagerState(
            (afterRecord?.state ?? null) as FileManagerState | null,
            path,
          ) ?? workspaceReadFromContents(path, contents);
        if (owns()) {
          setPreviewCache((current) => ({ ...current, [saved.path]: saved }));
          if (activePathRef.current === path) setActiveFile(saved);
        }
        return saved;
      }
      // Workspace route: not a PACT edit, version, restore point or context sync.
      const result = await explorer.saveWorkspaceFileEdit({
        grantId: binding.grantId,
        path,
        content: contents,
        actionId,
        visitId: binding.visitId ?? null,
      });
      if (result.status === "refused" || result.status === "failed") {
        throw new Error(result.message ?? "The file was not saved. Your text is still here.");
      }
      const uncertain = result.status === "uncertain";
      if (uncertain) {
        // Published, but durability is unknown: say so (to the owner), never retry.
        surfaceUserActionError(new Error(result.message ?? ""), {
          action: "file.edit.durability",
          area: "files",
          details: { source: "file-viewer", mode: "workspace" },
          message: () =>
            result.message ??
            "The file was replaced, but the system could not confirm it reached the disk.",
          target: { kind: "file", id: path },
          toast: owns(),
        });
      }
      const outcome = (saved: WorkspaceFileReadResult) =>
        uncertain ? { ...saved, durability: "unknown" as const } : saved;
      if (!owns()) return outcome(workspaceReadFromContents(path, contents));
      let saved: WorkspaceFileReadResult;
      try {
        // The follow-up read belongs to the owner's visit id, never a later one.
        saved = await explorer.readFile(path, { cwd: null, visitId: paneVisitId });
      } catch {
        saved = workspaceReadFromContents(path, contents);
      }
      if (owns()) {
        selectedPathsRef.current.set(saved.path, path);
        setPreviewCache((current) => ({ ...current, [saved.path]: saved }));
        if (activePathRef.current === saved.path || activePathRef.current === path) {
          setActiveFile(saved);
        }
      }
      return outcome(saved);
    },
    [explorer, fileManagerControl],
  );

  const closeOpenFile = useCallback(
    async (path: string) => {
      // Closing the shown file is a selection transition: it retires that
      // file's pending reads and edits at once (synchronously, at the click).
      const paneAtStart = visitIdRef.current;
      if (activePathRef.current === path) nextFileVisit();
      const visitAtStart = fileVisitRef.current;
      if (contextOpenPathsRef.current.has(path)) {
        try {
          await fileManagerControl.invoke("close", { path });
        } catch (error) {
          console.error("file_manager.close failed", error);
        }
        // After the await: a rebound or unmounted pane is someone else's now.
        // Touch nothing: not its tabs, cache, selection or visit.
        if (!paneAliveRef.current || visitIdRef.current !== paneAtStart) return;
        // The user reopened this path while the close was pending: that newer
        // open owns its tab, cache and selection. (Merely selecting another
        // file does not protect it; the ordinary close goes on.)
        if ((pathOpenedAtRef.current.get(path) ?? -1) > visitAtStart) return;
      }
      pathOpenedAtRef.current.delete(path);
      const currentPaths = openPathsRef.current;
      const closingIndex = currentPaths.indexOf(path);
      const nextPaths = currentPaths.filter((openPath) => openPath !== path);
      const stored = readFilesSurfaceState(binding.instanceState);
      binding.instanceState.patch({
        openPaths: stored.openPaths.filter((openPath) => openPath !== path),
      });
      setPreviewCache((current) => {
        const nextCache = { ...current };
        delete nextCache[path];
        return nextCache;
      });
      // The selection is replaced only if it is still this close's own
      // transition (no other selection happened during the await).
      if (activePathRef.current === path && fileVisitRef.current === visitAtStart) {
        const replacementPath =
          nextPaths[Math.min(closingIndex, nextPaths.length - 1)] ?? null;
        const replacement = replacementPath
          ? fileByPath.get(replacementPath) ?? null
          : null;
        nextFileVisit();
        binding.instanceState.patch({
          activePath: replacementPath,
          ...(replacementPath ? visitedWith(readFilesSurfaceState(binding.instanceState), replacementPath) : {}),
        });
        setActiveFile(replacement);
        setFileError(null);
        setFileLoading(false);
      }
    },
    [binding.instanceState, fileByPath, fileManagerControl, nextFileVisit],
  );

  const removeFileFromContext = useCallback(
    async (path: string) => {
      const sessionAtStart = sessionIdRef.current;
      await runUserAction(
        () => fileManagerControl.invoke("close", { path }),
        {
          area: "explorer",
          action: "file.remove",
          details: { path },
          message: "Could not remove file from context.",
          sessionId,
          target: { kind: "file", id: path },
          toast: false,
          setError: (message) => {
            if (paneAliveRef.current && sessionIdRef.current === sessionAtStart) {
              showToast({ kind: "error", message });
            }
          },
        },
      );
    },
    [fileManagerControl, sessionId],
  );

  /** The file has another name on disk: its place among the open files stays. */
  const renameOpenFile = useCallback(
    async (path: string, renamedTo: string) => {
      const stored = readFilesSurfaceState(binding.instanceState);
      const shown = activePathRef.current === path;
      binding.instanceState.patch({
        openPaths: [...new Set(stored.openPaths.map((open) => (open === path ? renamedTo : open)))],
        ...visitedAs(stored, (shownThen) => (shownThen === path ? renamedTo : shownThen)),
      });
      setPreviewCache((current) => {
        const next = { ...current };
        delete next[path];
        return next;
      });
      selectedPathsRef.current.delete(path);
      pathOpenedAtRef.current.delete(path);
      if (shown) void selectOpenFile(renamedTo);
      // The agent's own list still names a file that is gone.
      if (contextOpenPathsRef.current.has(path)) await removeFileFromContext(path);
    },
    [binding.instanceState, removeFileFromContext, selectOpenFile],
  );

  const startNewFileTab = useCallback(() => {
    // A new tab is a UI-owned path draft, not a synthetic filesystem or
    // file_manager record. Existing real tabs and their preview cache remain.
    // It is a selection transition: pending reads of the old file are retired.
    nextFileVisit();
    binding.instanceState.patch({ activePath: null, newTabOpen: true });
    setActiveFile(null);
    setFileError(null);
    setFileLoading(false);
  }, [binding.instanceState, nextFileVisit]);

  const setTreeOpen = useCallback(
    (open: boolean) => binding.instanceState.patch({ treeOpen: open }),
    [binding.instanceState],
  );
  const toggleTree = useCallback(() => {
    setTreeOpen(!readFilesSurfaceState(binding.instanceState).treeOpen);
  }, [binding.instanceState, setTreeOpen]);

  const beginBinaryFileEdit = useCallback(
    async (path: string, visitIdOverride?: string | null) => {
      const visitId = visitIdOverride ?? visitIdRef.current;
      const selectedPath = selectedPathsRef.current.get(path) ?? path;
      // Ensure the host admitted this path in the current visit before minting
      // a binary staging grant.
      if (!selectedPathsRef.current.has(path)) {
        try {
          await readSelected(
            selectedPath,
            treeResult?.working_dir ?? treeResult?.active_directory ?? null,
            fileVisitRef.current,
          );
        } catch {
          // Let beginBinaryWorkspaceFileEdit surface the authoritative refusal.
        }
      }
      return explorer.beginBinaryWorkspaceFileEdit(selectedPath, visitId);
    },
    [explorer, readSelected, treeResult?.active_directory, treeResult?.working_dir],
  );

  const saveBinaryFileEdit = useCallback(
    async (input: {
      grantId: string;
      path: string;
      stagedPath: string;
      actionId: string;
      visitId: string | null;
    }) => {
      return explorer.saveBinaryWorkspaceFileEdit({
        ...input,
        visitId: input.visitId ?? visitIdRef.current,
      });
    },
    [explorer],
  );

  const discardBinaryFileEdit = useCallback(
    async (grantId: string, visitIdOverride?: string | null) => {
      return explorer.discardBinaryWorkspaceFileEdit(
        grantId,
        visitIdOverride ?? visitIdRef.current,
      );
    },
    [explorer],
  );

  return {
    activeFile,
    activePath,
    beginBinaryFileEdit,
    // A missing or stale session never hides the workspace edit; a selection
    // still loading never offers the previous file.
    canEditFile: !fileLoading,
    closeOpenFile,
    discardBinaryFileEdit,
    // The pane visit an edit started now would belong to.
    editOwner: visitIdRef.current,
    fileEditWriter,
    fileVisit,
    openFileEdit,
    openWorkspaceFileEdit,
    prepareBinaryFileEdit,
    fileError,
    fileLoading,
    openFile,
    openPaths,
    newFileTabActive,
    readingPaths,
    refreshFile,
    refreshCleanPreview,
    renameOpenFile,
    saveBinaryFileEdit,
    saveFile,
    removeFileFromContext,
    selectOpenFile,
    selectOpenFileTab,
    startNewFileTab,
    // The resolved C17 session this explorer reads from (null when unscoped).
    // Exposed so callers/tests can observe the context resolution outcome.
    sessionId,
    setTreeOpen,
    syncedPaths: contextOpenPaths,
    tree: treeResult?.tree ?? null,
    treeError,
    treeLoading,
    treeOpen,
    toggleTree,
    workingDir: treeResult?.working_dir ?? treeResult?.active_directory ?? null,
  };
}

function newVisitId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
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
  const unwrapped = message.startsWith(bridgePrefix)
    ? message.slice(bridgePrefix.length).trim()
    : message;
  // The bridge names the failed command first ("workspace.read_workspace_file:
  // No file at …"); the pane shows only what went wrong.
  return unwrapped.replace(/^workspace\.[a-z_]+:\s*/, "");
}

function normalizeExplorerSurfaceInput(input: ExplorerSurfaceStateInput): {
  associations: readonly ScaffoldAssociation[];
  contextScopeBinding?: ContextScopeBinding;
  contextScopeSnapshot?: ContextScopeSnapshot;
  instanceState: SurfaceInstanceStateContract;
  preferredScaffoldKey?: string;
  surfaceId?: string | null;
} {
  if (!input) {
    return { associations: [], instanceState: unavailableFilesState };
  }
  return {
    associations: input.associations ?? [],
    instanceState: input.instanceState ?? unavailableFilesState,
    ...(input.contextScopeBinding !== undefined
      ? { contextScopeBinding: input.contextScopeBinding }
      : {}),
    ...(input.contextScopeSnapshot !== undefined
      ? { contextScopeSnapshot: input.contextScopeSnapshot }
      : {}),
    ...(input.preferredScaffoldKey !== undefined
      ? { preferredScaffoldKey: input.preferredScaffoldKey }
      : {}),
    ...(input.surfaceId !== undefined
      ? { surfaceId: input.surfaceId }
      : {}),
  };
}

const unavailableFilesState: SurfaceInstanceStateContract = {
  snapshot: Object.freeze({}),
  patch() {
    throw new Error("Files instance state is unavailable outside its renderer.");
  },
  reset() {
    throw new Error("Files instance state is unavailable outside its renderer.");
  },
};

function addOpenPath(
  contract: SurfaceInstanceStateContract,
  path: string,
): void {
  const current = readFilesSurfaceState(contract);
  contract.patch({
    openPaths: current.openPaths.includes(path)
      ? current.openPaths
      : [...current.openPaths, path],
  });
}
