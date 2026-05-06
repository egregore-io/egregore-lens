import { useCallback, useEffect, useMemo, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ChevronDown,
  FileDiff,
  Folder,
  GitBranch,
  MoreHorizontal,
  ScrollText,
} from "lucide-react";
import { PanelSurface } from "@/shell/PanelSurface";
import { invokeScaffold } from "@/lib/ipc";
import { useScaffold } from "@/workspace/WorkspaceProvider";
import type { FileBlock, FileManagerState } from "@/lib/types";
import { FileTreePane } from "./FileTreePane";
import { EditorTabs, type EditorTabItem } from "./EditorTabs";
import { FileViewer } from "./FileViewer";

// Right-pane primary surface — Explorer.
//
// File tree drawer (right) + tabs+viewer (left) inside one surface. Tabs
// are derived from the file_manager scaffold's `state.files`; tree clicks
// invoke `file_manager.read` to push a file into that map and the snapshot
// effect makes it appear as a tab. Closing a tab calls `file_manager.close`.

export function ExplorerSurface() {
  const [drawerOpen, setDrawerOpen] = useState(true);
  const fm = useScaffold("file_manager");
  const state = fm?.state as FileManagerState | undefined;
  const filesMap = state?.files ?? {};
  const cwd = state?.active_directory ?? state?.working_dir ?? null;

  const tabItems = useMemo<EditorTabItem[]>(
    () =>
      Object.values(filesMap).map((f: FileBlock) => ({
        kind: "file",
        key: f.path ?? "",
        label: f.path ?? "",
        modified: !!f.modified,
      })),
    [filesMap],
  );

  const [activeKey, setActiveKey] = useState<string | null>(null);

  // Keep activeKey valid as files come and go. New file open → activate it
  // (handled in onOpen). File closed externally → fall back to any
  // remaining tab. No tabs → null.
  useEffect(() => {
    if (activeKey && filesMap[activeKey]) return;
    const first = tabItems[0]?.key ?? null;
    setActiveKey(first);
  }, [filesMap, activeKey, tabItems]);

  const openFile = useCallback(async (path: string) => {
    setActiveKey(path);
    try {
      await invokeScaffold("file_manager", "read", { path });
    } catch (e) {
      console.error("file_manager.read failed", e);
    }
  }, []);

  const closeFile = useCallback(async (path: string) => {
    try {
      await invokeScaffold("file_manager", "close", { path });
    } catch (e) {
      console.error("file_manager.close failed", e);
    }
  }, []);

  const activeFile = activeKey ? filesMap[activeKey] : undefined;

  return (
    <PanelSurface>
      <SubHeader
        drawerOpen={drawerOpen}
        onToggleDrawer={() => setDrawerOpen((v) => !v)}
      />
      <div className="relative flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          {tabItems.length > 0 ? (
            <>
              <EditorTabs
                items={tabItems}
                activeKey={activeKey}
                onActivate={setActiveKey}
                onClose={closeFile}
                cwd={cwd}
              />
              <div className="min-h-0 flex-1">
                {activeKey && (
                  <FileViewer
                    path={activeKey}
                    content={activeFile?.content}
                    lines={activeFile?.lines}
                    tokens={activeFile?.tokens}
                  />
                )}
              </div>
            </>
          ) : (
            <ExplorerEmptyState />
          )}
        </div>
        <FileTreeDrawer
          open={drawerOpen}
          onOpen={openFile}
          onAddToContext={openFile}
          activePath={activeKey}
        />
      </div>
    </PanelSurface>
  );
}

// Two animations layered for a true slide rather than a uniform wipe:
//   - outer wrapper width transitions from 0 → 16rem (push-content)
//   - inner panel translate-x slides from off-screen into place
function FileTreeDrawer({
  open,
  onOpen,
  onAddToContext,
  activePath,
}: {
  open: boolean;
  onOpen: (path: string) => void;
  onAddToContext: (path: string) => void;
  activePath: string | null;
}) {
  return (
    <div
      aria-hidden={!open}
      className={`shrink-0 overflow-hidden transition-[width] duration-200 ease-out ${
        open ? "w-64 border-l border-border" : "w-0"
      }`}
    >
      <div
        className={`h-full w-64 transform transition-transform duration-200 ease-out ${
          open ? "translate-x-0" : "translate-x-full"
        }`}
      >
        <FileTreePane
          onOpen={onOpen}
          onAddToContext={onAddToContext}
          activePath={activePath}
        />
      </div>
    </div>
  );
}

function SubHeader({
  drawerOpen,
  onToggleDrawer,
}: {
  drawerOpen: boolean;
  onToggleDrawer: () => void;
}) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-3 text-xs">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="flex h-6 items-center gap-1 rounded px-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <span>Last turn</span>
            <ChevronDown className="size-3" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem>Last turn</DropdownMenuItem>
          <DropdownMenuItem>All turns</DropdownMenuItem>
          <DropdownMenuItem disabled>This file</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <DiffStats added={0} removed={0} />

      <div className="flex-1" />

      <SubHeaderIcon title="More">
        <MoreHorizontal className="size-3.5" />
      </SubHeaderIcon>
      <SubHeaderIcon title="Explorer actions" active>
        <ScrollText className="size-3.5" />
      </SubHeaderIcon>
      <SubHeaderIcon title="Open in branch view">
        <GitBranch className="size-3.5" />
      </SubHeaderIcon>
      <SubHeaderIcon
        title={drawerOpen ? "Close file tree" : "Open file tree"}
        active={drawerOpen}
        onClick={onToggleDrawer}
      >
        <Folder className="size-3.5" />
      </SubHeaderIcon>
    </div>
  );
}

function DiffStats({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="font-mono text-[11px]">
      <span className="text-emerald-400">+{added}</span>
      <span className="ml-1 text-destructive">-{removed}</span>
    </span>
  );
}

function ExplorerEmptyState() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
      <FileDiff className="size-10 stroke-[1.25] text-muted-foreground" />
      <div className="text-sm text-foreground">No file open</div>
      <div className="text-xs text-muted-foreground">
        Pick a file from the tree to open it here.
      </div>
    </div>
  );
}

function SubHeaderIcon({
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
      disabled={disabled}
      onClick={onClick}
      className={`flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40 ${
        active ? "bg-secondary text-foreground" : ""
      }`}
    >
      {children}
    </button>
  );
}
