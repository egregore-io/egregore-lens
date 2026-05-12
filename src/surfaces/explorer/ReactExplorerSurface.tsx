import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
} from "react";
import {
  Eye,
  EyeOff,
  ExternalLink,
  FileDiff,
  PanelRight,
  X,
} from "lucide-react";
import { PanelSurface } from "@/shell/PanelSurface";
import {
  getFileManagerTree,
  openExternalEditor,
  readWorkspaceFile,
  type WorkspaceFileReadResult,
} from "@/lib/ipc";
import { useScaffold, useWorkspace } from "@/workspace/WorkspaceProvider";
import type { FileBlock, FileManagerState, FileTreeNode } from "@/lib/types";
import { FileTreePane } from "./FileTreePane";
import { EditorTabs, type EditorTabItem } from "./EditorTabs";
import { FileViewer } from "./FileViewer";
import {
  collectFileManagerOpenPaths,
  hasFileManagerOpenPath,
} from "@/lib/fileManagerContextPaths";
import { useSettings } from "@/shell/SettingsContext";

const EXPLORER_TREE_CONTENT_STEP_PX = 28;
const EXTERNAL_EDITOR_REFRESH_MS = 1500;
const FILE_LIST_WIDTH_RATIO_STORAGE_KEY =
  "egregore-lens.explorer.fileListWidthRatio";
const FILE_LIST_WIDTH_RATIO_DEFAULT = 0.32;
const FILE_LIST_WIDTH_RATIO_MIN = 0.18;
const FILE_LIST_WIDTH_RATIO_MAX = 0.65;

// User-facing right-pane Explorer.
//
// Selecting a file is a UI-only preview path. The scaffold/backend context path
// is only touched by explicit "add to agent context" actions, so browsing files
// never silently changes what the agent sees.

interface PreviewFile {
  path: string;
  content?: string;
  lines?: number;
  tokens?: number;
  loading?: boolean;
  error?: string | null;
  truncated?: boolean;
  binary?: boolean;
}

interface ExplorerStatus {
  kind: "error";
  message: string;
}

export function ReactExplorerSurface() {
  const fileManagerScaffold = useScaffold("file_manager");
  const {
    actions,
    queuedAgentContextPaths,
    queuedAgentContextRemovalPaths,
    sessionId,
  } = useWorkspace();
  const { experimental } = useSettings();
  const externalEditorCommand =
    experimental.externalEditorCommand.trim() || null;
  const fileManagerState =
    fileManagerScaffold?.state as FileManagerState | undefined;
  const fileManagerWorkingDirectory =
    fileManagerState?.active_directory ?? fileManagerState?.working_dir ?? null;
  const agentContextFilePaths = useMemo(
    () => collectFileManagerOpenPaths(fileManagerState?.files),
    [fileManagerState?.files],
  );
  const agentContextPreviewFiles = useMemo(
    () => collectAgentContextPreviewFiles(fileManagerState?.files),
    [fileManagerState?.files],
  );

  const [showAgentContextSignals, setShowAgentContextSignals] =
    useState(true);
  const [fileListOpen, setFileListOpen] = useState(true);
  const [fileListFilter, setFileListFilter] = useState("");
  const [fileListWidthRatio, setFileListWidthRatio] = useState(
    readStoredFileListWidthRatio,
  );
  const [explorerResizeDragging, setExplorerResizeDragging] =
    useState(false);
  const explorerSplitRef = useRef<HTMLDivElement | null>(null);
  const latestFileListWidthRatio = useRef(fileListWidthRatio);
  const [userPreviewFiles, setUserPreviewFiles] =
    useState<Record<string, PreviewFile>>({});
  const [activePreviewPath, setActivePreviewPath] = useState<string | null>(
    null,
  );
  const [openingExternalEditor, setOpeningExternalEditor] = useState(false);
  const [externallyEditedPaths, setExternallyEditedPaths] = useState(
    () => new Set<string>(),
  );
  const [explorerStatus, setExplorerStatus] =
    useState<ExplorerStatus | null>(null);
  const [lazyTree, setLazyTree] = useState<FileTreeNode | null>(
    fileManagerState?.tree ?? null,
  );
  const [treeLoading, setTreeLoading] = useState(false);
  const treeRequestKeyRef = useRef<string | null>(null);

  useEffect(() => {
    latestFileListWidthRatio.current = fileListWidthRatio;
  }, [fileListWidthRatio]);

  useEffect(() => {
    if (explorerResizeDragging) return;
    explorerSplitRef.current?.style.removeProperty(
      "--explorer-tree-content-width",
    );
  }, [explorerResizeDragging, fileListOpen]);

  const reportExplorerError = useCallback((summary: string, error: unknown) => {
    setExplorerStatus({
      kind: "error",
      message: `${summary}: ${formatErrorMessage(error)}`,
    });
  }, []);

  const tabItems = useMemo<EditorTabItem[]>(
    () =>
      Object.values(userPreviewFiles).map((f) => ({
        kind: "file",
        key: f.path,
        label: f.path,
        inAgentContext:
          showAgentContextSignals &&
          hasFileManagerOpenPath(agentContextFilePaths, f.path),
      })),
    [
      agentContextFilePaths,
      showAgentContextSignals,
      userPreviewFiles,
    ],
  );

  const setExplorerFileListWidth = useCallback((ratio: number) => {
    const split = explorerSplitRef.current;
    if (!split) return;
    split.style.setProperty(
      "--explorer-file-list-width",
      `${ratio * 100}%`,
    );
  }, []);

  useEffect(() => {
    if (activePreviewPath && userPreviewFiles[activePreviewPath]) return;
    setActivePreviewPath(tabItems[0]?.key ?? null);
  }, [activePreviewPath, tabItems, userPreviewFiles]);

  useEffect(() => {
    setExplorerFileListWidth(fileListWidthRatio);
  }, [fileListOpen, fileListWidthRatio, setExplorerFileListWidth]);

  useEffect(() => {
    if (!explorerStatus) return;
    const id = window.setTimeout(() => setExplorerStatus(null), 8000);
    return () => window.clearTimeout(id);
  }, [explorerStatus]);

  useEffect(() => {
    treeRequestKeyRef.current = null;
    if (!fileManagerState?.tree) {
      setLazyTree(null);
      setTreeLoading(false);
      return;
    }
    setLazyTree(fileManagerState.tree);
    setTreeLoading(false);
  }, [sessionId, fileManagerWorkingDirectory, fileManagerState?.tree]);

  useEffect(() => {
    if (fileManagerState?.tree) return;
    if (!fileListOpen) return;
    if (!fileManagerScaffold || !sessionId) {
      setTreeLoading(false);
      return;
    }
    const requestKey = `${sessionId}:${fileManagerWorkingDirectory ?? "auto"}`;
    if (treeRequestKeyRef.current === requestKey) return;
    treeRequestKeyRef.current = requestKey;
    let cancelled = false;
    setTreeLoading(true);
    void getFileManagerTree(sessionId)
      .then((result) => {
        if (cancelled) return;
        setLazyTree(result.tree ?? null);
      })
      .catch((error) => {
        if (cancelled) return;
        treeRequestKeyRef.current = null;
        reportExplorerError("Could not load the file tree", error);
      })
      .finally(() => {
        if (cancelled) return;
        setTreeLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    fileListOpen,
    fileManagerScaffold,
    fileManagerState?.tree,
    fileManagerWorkingDirectory,
    reportExplorerError,
    sessionId,
  ]);

  useEffect(() => {
    if (agentContextPreviewFiles.length === 0) return;

    setUserPreviewFiles((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const file of agentContextPreviewFiles) {
        const existing = next[file.path];
        if (existing && previewFileEqual(existing, file)) continue;
        next[file.path] = { ...existing, ...file };
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [agentContextPreviewFiles]);

  useEffect(() => {
    if (externallyEditedPaths.size === 0) return;

    const refreshExternalEdits = () => {
      for (const path of externallyEditedPaths) {
        void readWorkspaceFile(path, fileManagerWorkingDirectory)
          .then((file) => {
            setUserPreviewFiles((prev) => {
              const next = { ...prev };
              if (file.path !== path) delete next[path];
              const preview = toPreviewFile(file);
              const existing = next[file.path];
              if (existing && previewFileEqual(existing, preview)) {
                return prev;
              }
              next[file.path] = preview;
              return next;
            });
          })
          .catch((e) => {
            console.error("external editor refresh failed", e);
            reportExplorerError(
              "Could not refresh the externally edited file",
              e,
            );
          });
      }
    };

    const id = window.setInterval(
      refreshExternalEdits,
      EXTERNAL_EDITOR_REFRESH_MS,
    );
    return () => window.clearInterval(id);
  }, [
    externallyEditedPaths,
    fileManagerWorkingDirectory,
    reportExplorerError,
  ]);

  const previewWorkspaceFileForUser = useCallback(async (path: string) => {
    const cached = userPreviewFiles[path];
    if (
      cached &&
      !cached.loading &&
      cached.error == null &&
      cached.content != null
    ) {
      setActivePreviewPath(path);
      return;
    }

    setActivePreviewPath(path);
    setUserPreviewFiles((prev) => ({
      ...prev,
      [path]: {
        ...prev[path],
        path,
        loading: true,
        error: null,
      },
    }));

    try {
      const file = await readWorkspaceFile(path, fileManagerWorkingDirectory);
      if (file.path !== path) setActivePreviewPath(file.path);
      setUserPreviewFiles((prev) => {
        const next = { ...prev };
        if (file.path !== path) delete next[path];
        next[file.path] = toPreviewFile(file);
        return next;
      });
    } catch (e) {
      console.error("read_workspace_file failed", e);
      reportExplorerError("Could not read file", e);
      setUserPreviewFiles((prev) => ({
        ...prev,
        [path]: {
          ...prev[path],
          path,
          loading: false,
          error: e instanceof Error ? e.message : String(e),
        },
      }));
    }
  }, [fileManagerWorkingDirectory, reportExplorerError, userPreviewFiles]);

  const readFileIntoAgentContext = useCallback((path: string) => {
    actions.queueFileForAgentContext(path);
  }, [actions]);

  const removeFileFromAgentContext = useCallback((path: string) => {
    actions.removeFileFromAgentContext(path);
  }, [actions]);

  const openActiveTargetInExternalEditor = useCallback(async () => {
    if (openingExternalEditor || !activePreviewPath) return;
    setOpeningExternalEditor(true);
    setExternallyEditedPaths((prev) => addPath(prev, activePreviewPath));
    try {
      await openExternalEditor(
        activePreviewPath,
        fileManagerWorkingDirectory,
        externalEditorCommand,
      );
    } catch (e) {
      console.error("open_external_editor failed", e);
      setExternallyEditedPaths((prev) => removePath(prev, activePreviewPath));
      reportExplorerError("Could not open the external editor", e);
    } finally {
      setOpeningExternalEditor(false);
    }
  }, [
    activePreviewPath,
    externalEditorCommand,
    fileManagerWorkingDirectory,
    openingExternalEditor,
    reportExplorerError,
  ]);

  const openFileInExternalEditor = useCallback((path: string) => {
    if (openingExternalEditor) return;
    setOpeningExternalEditor(true);
    setExternallyEditedPaths((prev) => addPath(prev, path));
    void previewWorkspaceFileForUser(path);
    void openExternalEditor(path, fileManagerWorkingDirectory, externalEditorCommand)
      .catch((e) => {
        console.error("open_external_editor failed", e);
        setExternallyEditedPaths((prev) => removePath(prev, path));
        reportExplorerError("Could not open the external editor", e);
      })
      .finally(() => {
        setOpeningExternalEditor(false);
      });
  }, [
    externalEditorCommand,
    fileManagerWorkingDirectory,
    openingExternalEditor,
    previewWorkspaceFileForUser,
    reportExplorerError,
  ]);

  const openFileFromExplorer = useCallback((path: string) => {
    void previewWorkspaceFileForUser(path);
  }, [previewWorkspaceFileForUser]);

  useEffect(() => {
    const openFile = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const path = event.detail?.path;
      if (typeof path !== "string" || !path.trim()) return;
      void previewWorkspaceFileForUser(path);
    };
    window.addEventListener("lens:open-file", openFile);
    return () => window.removeEventListener("lens:open-file", openFile);
  }, [previewWorkspaceFileForUser]);

  const closeUserPreviewFile = useCallback((path: string) => {
    setUserPreviewFiles((prev) => {
      if (!prev[path]) return prev;
      const next = { ...prev };
      delete next[path];
      return next;
    });
    setExternallyEditedPaths((prev) => removePath(prev, path));
  }, []);

  const activePreviewFile =
    activePreviewPath ? userPreviewFiles[activePreviewPath] : undefined;
  const activeViewer = activePreviewPath ? (
    <FileViewer
      path={activePreviewPath}
      content={activePreviewFile?.content}
      lines={activePreviewFile?.lines}
      tokens={activePreviewFile?.tokens}
      loading={activePreviewFile?.loading}
      error={activePreviewFile?.error}
      truncated={activePreviewFile?.truncated}
      binary={activePreviewFile?.binary}
    />
  ) : (
    <ExplorerEmptyState />
  );

  const beginExplorerResize = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const split = explorerSplitRef.current;
    if (!split) return;

    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);

    const bounds = split.getBoundingClientRect();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    let committedTreeWidthPx = bounds.width * latestFileListWidthRatio.current;
    let frameId: number | null = null;
    let pendingClientX = event.clientX;
    let nextRatio = latestFileListWidthRatio.current;

    const applyPanelWidth = (ratio: number) => {
      latestFileListWidthRatio.current = ratio;
      split.style.setProperty(
        "--explorer-file-list-width",
        `${ratio * 100}%`,
      );
    };

    const commitTreeContentWidth = (widthPx: number) => {
      committedTreeWidthPx = widthPx;
      split.style.setProperty(
        "--explorer-tree-content-width",
        `${widthPx}px`,
      );
    };

    const updateFromPointer = (clientX: number, commit = false) => {
      const rawRatio = (bounds.right - clientX) / bounds.width;
      nextRatio = clamp(
        rawRatio,
        FILE_LIST_WIDTH_RATIO_MIN,
        FILE_LIST_WIDTH_RATIO_MAX,
      );
      applyPanelWidth(nextRatio);

      const nextWidthPx = bounds.width * nextRatio;
      if (
        commit ||
        Math.abs(nextWidthPx - committedTreeWidthPx) >=
          EXPLORER_TREE_CONTENT_STEP_PX
      ) {
        commitTreeContentWidth(nextWidthPx);
      }
    };

    const flushPendingPointer = () => {
      frameId = null;
      updateFromPointer(pendingClientX);
    };

    const move = (moveEvent: globalThis.PointerEvent) => {
      moveEvent.preventDefault();
      pendingClientX = moveEvent.clientX;
      if (frameId == null) {
        frameId = window.requestAnimationFrame(flushPendingPointer);
      }
    };

    const stop = (stopEvent?: Event) => {
      if (frameId != null) {
        window.cancelAnimationFrame(frameId);
        frameId = null;
      }
      if (stopEvent instanceof globalThis.PointerEvent) {
        pendingClientX = stopEvent.clientX;
      }
      updateFromPointer(pendingClientX, true);
      if (handle.hasPointerCapture(pointerId)) {
        handle.releasePointerCapture(pointerId);
      }
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", stop);
      setExplorerResizeDragging(false);
      split.style.removeProperty("--explorer-tree-content-width");
      setFileListWidthRatio(nextRatio);
      persistFileListWidthRatio(nextRatio);
    };

    setExplorerResizeDragging(true);
    commitTreeContentWidth(committedTreeWidthPx);
    updateFromPointer(event.clientX);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("blur", stop);
  }, []);

  return (
    <PanelSurface>
      <EditorTabs
        items={tabItems}
        activeKey={activePreviewPath}
        onActivate={setActivePreviewPath}
        onClose={closeUserPreviewFile}
        cwd={fileManagerWorkingDirectory}
        rightSlot={
          <ExplorerTabToolbar
            fileListOpen={fileListOpen}
            showAgentContextSignals={showAgentContextSignals}
            canOpenExternalEditor={Boolean(activePreviewPath)}
            openingExternalEditor={openingExternalEditor}
            onOpenExternalEditor={openActiveTargetInExternalEditor}
            onToggleFileList={() => setFileListOpen((open) => !open)}
            onToggleAgentContextSignals={() =>
              setShowAgentContextSignals((visible) => !visible)
            }
            status={explorerStatus}
            onClearStatus={() => setExplorerStatus(null)}
          />
        }
      />
      <div className="min-h-0 flex-1">
        {fileListOpen ? (
          <div
            ref={explorerSplitRef}
            className={`relative flex h-full min-w-0 ${
              explorerResizeDragging ? "select-none cursor-col-resize" : ""
            }`}
            style={{
              "--explorer-file-list-width": `${fileListWidthRatio * 100}%`,
            } as CSSProperties}
          >
            <div
              className={`flex h-full min-w-0 flex-1 flex-col [contain:layout_paint_style] ${
                explorerResizeDragging ? "pointer-events-none" : ""
              }`}
            >
              {activeViewer}
            </div>
            <ExplorerResizeHandle
              dragging={explorerResizeDragging}
              onPointerDown={beginExplorerResize}
            />
            <div
              className={`h-full min-w-0 shrink-0 overflow-hidden will-change-[width] [contain:layout_paint_style] ${
                explorerResizeDragging ? "pointer-events-none" : ""
              }`}
              style={{ width: "var(--explorer-file-list-width)" }}
            >
              <div
                className="h-full min-w-0"
                style={{
                  width: explorerResizeDragging
                    ? "var(--explorer-tree-content-width, 100%)"
                    : "100%",
                }}
              >
                <FileTreePane
                  tree={lazyTree}
                  loading={treeLoading}
                  filter={fileListFilter}
                  onFilterChange={setFileListFilter}
                  onOpenFileFromExplorer={openFileFromExplorer}
                  onOpenFileInEditor={openFileInExternalEditor}
                  onReadFileIntoAgentContext={readFileIntoAgentContext}
                  onRemoveFileFromAgentContext={removeFileFromAgentContext}
                  showAgentContextSignals={showAgentContextSignals}
                  pendingAgentContextPaths={queuedAgentContextPaths}
                  pendingAgentContextRemovalPaths={
                    queuedAgentContextRemovalPaths
                  }
                  activePath={activePreviewPath}
                />
              </div>
            </div>
          </div>
        ) : (
          <div className="flex h-full min-w-0 flex-col">{activeViewer}</div>
        )}
      </div>
    </PanelSurface>
  );
}

function ExplorerResizeHandle({
  dragging,
  onPointerDown,
}: {
  dragging: boolean;
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      onPointerDown={onPointerDown}
      className={`relative z-20 h-full w-px shrink-0 touch-none cursor-col-resize select-none bg-border after:absolute after:inset-y-0 after:left-1/2 after:w-3 after:-translate-x-1/2 ${
        dragging ? "bg-border/90" : ""
      }`}
    />
  );
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max));
}

function readStoredFileListWidthRatio() {
  if (typeof window === "undefined") return FILE_LIST_WIDTH_RATIO_DEFAULT;
  try {
    const stored = window.localStorage.getItem(
      FILE_LIST_WIDTH_RATIO_STORAGE_KEY,
    );
    if (!stored) return FILE_LIST_WIDTH_RATIO_DEFAULT;
    const parsed = Number(stored);
    if (!Number.isFinite(parsed)) return FILE_LIST_WIDTH_RATIO_DEFAULT;
    return clamp(
      parsed,
      FILE_LIST_WIDTH_RATIO_MIN,
      FILE_LIST_WIDTH_RATIO_MAX,
    );
  } catch {
    return FILE_LIST_WIDTH_RATIO_DEFAULT;
  }
}

function persistFileListWidthRatio(ratio: number) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      FILE_LIST_WIDTH_RATIO_STORAGE_KEY,
      String(
        clamp(ratio, FILE_LIST_WIDTH_RATIO_MIN, FILE_LIST_WIDTH_RATIO_MAX),
      ),
    );
  } catch {
    // Ignore storage failures; resizing should still work for this mount.
  }
}

function formatErrorMessage(error: unknown) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function ExplorerTabToolbar({
  fileListOpen,
  showAgentContextSignals,
  canOpenExternalEditor,
  openingExternalEditor,
  onOpenExternalEditor,
  onToggleFileList,
  onToggleAgentContextSignals,
  status,
  onClearStatus,
}: {
  fileListOpen: boolean;
  showAgentContextSignals: boolean;
  canOpenExternalEditor: boolean;
  openingExternalEditor: boolean;
  onOpenExternalEditor: () => void;
  onToggleFileList: () => void;
  onToggleAgentContextSignals: () => void;
  status: ExplorerStatus | null;
  onClearStatus: () => void;
}) {
  return (
    <>
      {status && (
        <ExplorerStatusChip status={status} onClear={onClearStatus} />
      )}
      <ToolbarIcon
        title="Open with external editor"
        disabled={!canOpenExternalEditor || openingExternalEditor}
        onClick={onOpenExternalEditor}
      >
        <ExternalLink className="size-3.5" />
      </ToolbarIcon>
      <ToolbarIcon
        title={
          showAgentContextSignals
            ? "Hide agent context markers"
            : "Show agent context markers"
        }
        active={showAgentContextSignals}
        onClick={onToggleAgentContextSignals}
      >
        {showAgentContextSignals ? (
          <Eye className="size-3.5" />
        ) : (
          <EyeOff className="size-3.5" />
        )}
      </ToolbarIcon>
      <ToolbarIcon
        title={fileListOpen ? "Hide file tree panel" : "Show file tree panel"}
        active={fileListOpen}
        onClick={onToggleFileList}
      >
        <PanelRight className="size-3.5" />
      </ToolbarIcon>
    </>
  );
}

function ExplorerStatusChip({
  status,
  onClear,
}: {
  status: ExplorerStatus;
  onClear: () => void;
}) {
  return (
    <div
      role="status"
      title={status.message}
      className="flex h-6 max-w-64 items-center gap-1 rounded border border-destructive/40 bg-destructive/10 pl-2 pr-1 text-xs text-destructive"
    >
      <span className="truncate">{status.message}</span>
      <button
        type="button"
        title="Dismiss"
        aria-label="Dismiss Explorer status"
        onClick={onClear}
        className="flex size-4 shrink-0 items-center justify-center rounded hover:bg-destructive/15"
      >
        <X className="size-3" />
      </button>
    </div>
  );
}

function ToolbarIcon({
  children,
  title,
  active,
  disabled,
  onClick,
}: {
  children: React.ReactNode;
  title: string;
  active?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={`flex size-6 items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 ${
        active ? "bg-secondary text-foreground" : "text-muted-foreground"
      }`}
    >
      {children}
    </button>
  );
}

function ExplorerEmptyState() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
      <FileDiff className="size-10 stroke-[1.25] text-muted-foreground" />
      <div className="text-sm text-foreground">No file open</div>
      <div className="text-xs text-muted-foreground">
        Pick a file from the file list to preview it here.
      </div>
    </div>
  );
}

function toPreviewFile(file: WorkspaceFileReadResult): PreviewFile {
  return {
    path: file.path,
    content: file.contents,
    lines: file.lines,
    tokens: file.tokens,
    loading: false,
    error: null,
    truncated: file.truncated,
    binary: file.binary,
  };
}

function collectAgentContextPreviewFiles(
  files: FileManagerState["files"],
): PreviewFile[] {
  if (!files) return [];

  if (Array.isArray(files)) {
    return files.flatMap((file) => previewFileFromBlock(file));
  }

  return Object.entries(files).flatMap(([path, file]) =>
    previewFileFromBlock(file, path),
  );
}

function previewFileFromBlock(
  block: FileBlock | undefined,
  fallbackPath?: string,
): PreviewFile[] {
  const path = block?.path ?? fallbackPath;
  if (!path) return [];
  return [
    {
      path,
      content: block?.content ?? "",
      lines: block?.lines,
      tokens: block?.tokens,
      loading: false,
      error: null,
      truncated: false,
      binary: false,
    },
  ];
}

function previewFileEqual(a: PreviewFile, b: PreviewFile) {
  return (
    a.path === b.path &&
    a.content === b.content &&
    a.lines === b.lines &&
    a.tokens === b.tokens &&
    a.loading === b.loading &&
    a.error === b.error &&
    a.truncated === b.truncated &&
    a.binary === b.binary
  );
}

function addPath(paths: Set<string>, path: string) {
  if (paths.has(path)) return paths;
  const next = new Set(paths);
  next.add(path);
  return next;
}

function removePath(paths: Set<string>, path: string) {
  if (!paths.has(path)) return paths;
  const next = new Set(paths);
  next.delete(path);
  return next;
}
