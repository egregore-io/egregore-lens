import { useCallback, useEffect, useMemo, useState } from "react";
import {
  FileDiff,
  MoreHorizontal,
  Search,
} from "lucide-react";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { PanelSurface } from "@/shell/PanelSurface";
import {
  readWorkspaceFile,
  type WorkspaceFileReadResult,
} from "@/lib/ipc";
import {
  OverseeToggle,
  type OverseeMode,
} from "@/scaffolds/_shared/OverseeToggle";
import { useScaffold, useWorkspace } from "@/workspace/WorkspaceProvider";
import type { FileManagerState } from "@/lib/types";
import { FileTreePane } from "./FileTreePane";
import { EditorTabs, type EditorTabItem } from "./EditorTabs";
import { FileViewer } from "./FileViewer";

// User-facing right-pane Explorer backed by the file_manager scaffold.
//
// Detached mode: selecting a file only reads it through read_workspace_file,
// so the user can inspect privately. Oversee mode: selecting a file also
// calls file_manager.read, putting that file into the shared scaffold state
// the LLM sees on its next turn.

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

export function ExplorerSurface() {
  const fileManagerScaffold = useScaffold("file_manager");
  const { actions } = useWorkspace();
  const fileManagerState =
    fileManagerScaffold?.state as FileManagerState | undefined;
  const fileManagerWorkingDirectory =
    fileManagerState?.active_directory ?? fileManagerState?.working_dir ?? null;
  const agentContextFilePaths = useMemo(
    () => new Set(Object.keys(fileManagerState?.files ?? {})),
    [fileManagerState?.files],
  );

  const [overseeMode, setOverseeMode] =
    useState<OverseeMode>("oversee");
  const [fileListOpen, setFileListOpen] = useState(true);
  const [fileListFilter, setFileListFilter] = useState("");
  const [userPreviewFiles, setUserPreviewFiles] =
    useState<Record<string, PreviewFile>>({});
  const [activePreviewPath, setActivePreviewPath] = useState<string | null>(
    null,
  );

  const tabItems = useMemo<EditorTabItem[]>(
    () =>
      Object.values(userPreviewFiles).map((f) => ({
        kind: "file",
        key: f.path,
        label: f.path,
        inAgentContext: agentContextFilePaths.has(f.path),
      })),
    [agentContextFilePaths, userPreviewFiles],
  );

  useEffect(() => {
    if (activePreviewPath && userPreviewFiles[activePreviewPath]) return;
    setActivePreviewPath(tabItems[0]?.key ?? null);
  }, [activePreviewPath, tabItems, userPreviewFiles]);

  const previewWorkspaceFileForUser = useCallback(async (path: string) => {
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
  }, [fileManagerWorkingDirectory]);

  const readFileIntoAgentContext = useCallback(async (path: string) => {
    try {
      await actions.invokeScaffold("file_manager", "read", { path });
    } catch (e) {
      console.error("file_manager.read failed", e);
    }
  }, [actions]);

  const openFileFromExplorer = useCallback(async (path: string) => {
    if (overseeMode === "oversee") {
      await readFileIntoAgentContext(path);
    }
    await previewWorkspaceFileForUser(path);
  }, [overseeMode, previewWorkspaceFileForUser, readFileIntoAgentContext]);

  const closeUserPreviewFile = useCallback((path: string) => {
    setUserPreviewFiles((prev) => {
      if (!prev[path]) return prev;
      const next = { ...prev };
      delete next[path];
      return next;
    });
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
            overseeMode={overseeMode}
            onToggleFileList={() => setFileListOpen((open) => !open)}
            onOverseeModeChange={setOverseeMode}
          />
        }
      />
      <div className="min-h-0 flex-1">
        {fileListOpen ? (
          <ResizablePanelGroup
            id="explorer-content-file-list"
            orientation="horizontal"
            className="h-full w-full"
          >
            <ResizablePanel defaultSize="68%" minSize="35%">
              <div className="flex h-full min-w-0 flex-col">
                {activeViewer}
              </div>
            </ResizablePanel>
            <ResizableHandle />
            <ResizablePanel defaultSize="32%" minSize="18%" maxSize="65%">
              <FileTreePane
                filter={fileListFilter}
                onFilterChange={setFileListFilter}
                onOpenFileFromExplorer={openFileFromExplorer}
                onReadFileIntoAgentContext={readFileIntoAgentContext}
                activePath={activePreviewPath}
              />
            </ResizablePanel>
          </ResizablePanelGroup>
        ) : (
          <div className="flex h-full min-w-0 flex-col">{activeViewer}</div>
        )}
      </div>
    </PanelSurface>
  );
}

function ExplorerTabToolbar({
  fileListOpen,
  overseeMode,
  onToggleFileList,
  onOverseeModeChange,
}: {
  fileListOpen: boolean;
  overseeMode: OverseeMode;
  onToggleFileList: () => void;
  onOverseeModeChange: (mode: OverseeMode) => void;
}) {
  return (
    <>
      <ToolbarIcon title="More">
        <MoreHorizontal className="size-3.5" />
      </ToolbarIcon>
      <OverseeToggle
        mode={overseeMode}
        onChange={onOverseeModeChange}
        compact
      />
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
