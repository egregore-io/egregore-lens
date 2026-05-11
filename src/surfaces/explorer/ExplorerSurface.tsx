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
  MoreHorizontal,
  Search,
} from "lucide-react";
import { PanelSurface } from "@/shell/PanelSurface";
import {
  openExternalEditor,
  readWorkspaceFile,
  type WorkspaceFileReadResult,
} from "@/lib/ipc";
import { useScaffold, useWorkspace } from "@/workspace/WorkspaceProvider";
import type { FileBlock, FileManagerState } from "@/lib/types";
import { FileTreePane } from "./FileTreePane";
import { EditorTabs, type EditorTabItem } from "./EditorTabs";
import { FileViewer } from "./FileViewer";
import {
  collectFileManagerOpenPaths,
  hasFileManagerOpenPath,
} from "@/lib/fileManagerContextPaths";
import { useSettings } from "@/shell/SettingsContext";
import { ReactExplorerSurface } from "./ReactExplorerSurface";
import type { SurfaceRenderProps } from "@/lib/surfaces";

const EXPLORER_TREE_CONTENT_STEP_PX = 28;
const EXTERNAL_EDITOR_REFRESH_MS = 1500;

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

export function ExplorerSurface({
  active: _active = true,
}: Partial<SurfaceRenderProps> = {}) {
  return <ReactExplorerSurface />;
}

export function LegacyReactExplorerSurface() {
  const fileManagerScaffold = useScaffold("file_manager");
  const {
    actions,
    queuedAgentContextPaths,
    queuedAgentContextRemovalPaths,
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
  const [fileListWidthRatio, setFileListWidthRatio] = useState(0.32);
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
    split.style.setProperty(
      "--explorer-tree-content-width",
      `${split.getBoundingClientRect().width * ratio}px`,
    );
  }, []);

  useEffect(() => {
    if (activePreviewPath && userPreviewFiles[activePreviewPath]) return;
    setActivePreviewPath(tabItems[0]?.key ?? null);
  }, [activePreviewPath, tabItems, userPreviewFiles]);

  useEffect(() => {
    latestFileListWidthRatio.current = fileListWidthRatio;
    setExplorerFileListWidth(fileListWidthRatio);
  }, [fileListOpen, fileListWidthRatio, setExplorerFileListWidth]);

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
          });
      }
    };

    const id = window.setInterval(
      refreshExternalEdits,
      EXTERNAL_EDITOR_REFRESH_MS,
    );
    return () => window.clearInterval(id);
  }, [externallyEditedPaths, fileManagerWorkingDirectory]);

  const previewWorkspaceFileForUser = useCallback(async (path: string) => {
    const cached = userPreviewFiles[path];
    if (cached && !cached.loading && cached.error == null && cached.content != null) {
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
  }, [fileManagerWorkingDirectory, userPreviewFiles]);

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
    } finally {
      setOpeningExternalEditor(false);
    }
  }, [
    activePreviewPath,
    externalEditorCommand,
    fileManagerWorkingDirectory,
    openingExternalEditor,
  ]);

  const openFileInExternalEditor = useCallback((path: string) => {
    if (openingExternalEditor) return;
    setOpeningExternalEditor(true);
    setExternallyEditedPaths((prev) => addPath(prev, path));
    void previewWorkspaceFileForUser(path);
    void openExternalEditor(path, fileManagerWorkingDirectory, externalEditorCommand)
      .catch((e) => {
        console.error("open_external_editor failed", e);
      })
      .finally(() => {
        setOpeningExternalEditor(false);
      });
  }, [
    externalEditorCommand,
    fileManagerWorkingDirectory,
    openingExternalEditor,
    previewWorkspaceFileForUser,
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
    const minRatio = 0.18;
    const maxRatio = 0.65;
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
      nextRatio = clamp(rawRatio, minRatio, maxRatio);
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
      setFileListWidthRatio(nextRatio);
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
                style={{ width: "var(--explorer-tree-content-width, 100%)" }}
              >
                <FileTreePane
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

function ExplorerTabToolbar({
  fileListOpen,
  showAgentContextSignals,
  canOpenExternalEditor,
  openingExternalEditor,
  onOpenExternalEditor,
  onToggleFileList,
  onToggleAgentContextSignals,
}: {
  fileListOpen: boolean;
  showAgentContextSignals: boolean;
  canOpenExternalEditor: boolean;
  openingExternalEditor: boolean;
  onOpenExternalEditor: () => void;
  onToggleFileList: () => void;
  onToggleAgentContextSignals: () => void;
}) {
  return (
    <>
      <ToolbarIcon
        title="Open with external editor"
        disabled={!canOpenExternalEditor || openingExternalEditor}
        onClick={onOpenExternalEditor}
      >
        <ExternalLink className="size-3.5" />
      </ToolbarIcon>
      <ToolbarIcon title="More">
        <MoreHorizontal className="size-3.5" />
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
        title={fileListOpen ? "Hide file tree" : "Show file tree"}
        active={fileListOpen}
        onClick={onToggleFileList}
      >
        <Search className="size-3.5" />
      </ToolbarIcon>
    </>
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
