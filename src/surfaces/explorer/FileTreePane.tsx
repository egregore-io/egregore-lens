import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FileCode2,
  FileText,
  Folder,
  MoreHorizontal,
  Search,
  X,
} from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { PretextText } from "@/components/PretextText";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useScaffold, useWorkspace } from "@/workspace/WorkspaceProvider";
import { PanelSurface } from "@/shell/PanelSurface";
import type { FileManagerState, FileTreeNode, ToolCallChip } from "@/lib/types";
import {
  collectFileManagerOpenPaths,
  hasFileManagerOpenPath,
} from "@/lib/fileManagerContextPaths";

// File tree pane — drawer companion to ExplorerSurface. Mirrors
// file_manager.state.tree. Toolbar controls live in ExplorerSurface so the
// tree body stays focused on rows and scrolling.

interface Props {
  tree?: FileTreeNode | null;
  loading?: boolean;
  filter: string;
  onFilterChange: (value: string) => void;
  onOpenFileFromExplorer?: (path: string) => void;
  onOpenFileInEditor?: (path: string) => void;
  onReadFileIntoAgentContext?: (path: string) => void;
  onRemoveFileFromAgentContext?: (path: string) => void;
  showAgentContextSignals?: boolean;
  pendingAgentContextPaths?: Set<string>;
  pendingAgentContextRemovalPaths?: Set<string>;
  activePath?: string | null;
}

export function FileTreePane({
  tree,
  loading = false,
  filter,
  onFilterChange,
  onOpenFileFromExplorer,
  onOpenFileInEditor,
  onReadFileIntoAgentContext,
  onRemoveFileFromAgentContext,
  showAgentContextSignals = true,
  pendingAgentContextPaths,
  pendingAgentContextRemovalPaths,
  activePath,
}: Props) {
  const fileManagerScaffold = useScaffold("file_manager");
  const { toolCalls } = useWorkspace();
  const fileManagerState =
    fileManagerScaffold?.state as FileManagerState | undefined;
  const fileManagerTree = tree ?? fileManagerState?.tree ?? null;
  const agentContextOpenPaths = useMemo(
    () => collectFileManagerOpenPaths(fileManagerState?.files),
    [fileManagerState?.files],
  );
  // Paths the agent is currently touching. Close operations are separated
  // from reads/edits so rows don't keep showing the "in context" eye while
  // the model is actively removing them from context.
  const agentToolPaths = useMemo(
    () => collectAgentContextToolPaths(toolCalls),
    [toolCalls],
  );
  const [showDotFolders, setShowDotFolders] = useState(false);
  const [showAgentContextOnly, setShowAgentContextOnly] = useState(false);
  const normalizedFilter = filter.toLowerCase();

  return (
    <PanelSurface>
      <div className="shrink-0 px-2 py-2">
        <div className="flex h-7 items-center gap-1.5 rounded-md bg-card px-2 text-xs">
          <Search className="size-3.5 text-muted-foreground" />
          <input
            type="text"
            value={filter}
            onChange={(e) => onFilterChange(e.target.value)}
            placeholder="Filter files..."
            className="h-7 min-w-0 flex-1 border-0 bg-transparent outline-none placeholder:text-muted-foreground"
          />
          <button
            type="button"
            title={
              showAgentContextOnly
                ? "Show all files"
                : "Show model-opened files only"
            }
            aria-label={
              showAgentContextOnly
                ? "Show all files"
                : "Show model-opened files only"
            }
            aria-pressed={showAgentContextOnly}
            onClick={() => setShowAgentContextOnly((only) => !only)}
            className={`flex size-5 items-center justify-center rounded hover:bg-accent hover:text-foreground ${
              showAgentContextOnly
                ? "bg-secondary text-amber-400"
                : "text-muted-foreground"
            }`}
          >
            <Eye className="size-3" />
          </button>
          <button
            type="button"
            title={showDotFolders ? "Hide dot folders" : "Show dot folders"}
            aria-label={showDotFolders ? "Hide dot folders" : "Show dot folders"}
            aria-pressed={showDotFolders}
            onClick={() => setShowDotFolders((visible) => !visible)}
            className={`relative flex size-5 items-center justify-center rounded hover:bg-accent hover:text-foreground ${
              showDotFolders ? "bg-secondary text-foreground" : "text-muted-foreground"
            }`}
          >
            <Folder className="size-3" />
            <span className="absolute bottom-0.5 right-0.5 size-1 rounded-full bg-current" />
          </button>
          {filter && (
            <button
              type="button"
              title="Clear filter"
              aria-label="Clear filter"
              onClick={() => onFilterChange("")}
              className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
      </div>
      <ScrollArea
        className="flex-1"
        viewportClassName="px-1 pb-2 text-xs"
      >
        {fileManagerTree ? (
          <div role="tree" aria-label="Workspace files">
            <TreeNode
              node={fileManagerTree}
              depth={0}
              filter={normalizedFilter}
              filterAncestorMatched={false}
              showDotFolders={showDotFolders}
              showAgentContextOnly={showAgentContextOnly}
              agentContextOpenPaths={agentContextOpenPaths}
              readingPaths={agentToolPaths.reading}
              closingPaths={agentToolPaths.closing}
              showAgentContextSignals={showAgentContextSignals}
              pendingAgentContextPaths={pendingAgentContextPaths}
              pendingAgentContextRemovalPaths={pendingAgentContextRemovalPaths}
              activePath={activePath ?? null}
              onOpenFileFromExplorer={onOpenFileFromExplorer}
              onOpenFileInEditor={onOpenFileInEditor}
              onReadFileIntoAgentContext={onReadFileIntoAgentContext}
              onRemoveFileFromAgentContext={onRemoveFileFromAgentContext}
            />
          </div>
        ) : (
          <div className="px-3 py-2 text-muted-foreground">
            {loading
              ? "Loading files..."
              : fileManagerScaffold
              ? "No matching files"
              : "file_manager scaffold is not mounted"}
          </div>
        )}
      </ScrollArea>
    </PanelSurface>
  );
}

interface TreeNodeProps {
  node: FileTreeNode;
  depth: number;
  filter: string;
  filterAncestorMatched: boolean;
  showDotFolders: boolean;
  showAgentContextOnly: boolean;
  agentContextOpenPaths: Set<string>;
  readingPaths: Set<string>;
  closingPaths: Set<string>;
  showAgentContextSignals: boolean;
  pendingAgentContextPaths?: Set<string>;
  pendingAgentContextRemovalPaths?: Set<string>;
  activePath: string | null;
  onOpenFileFromExplorer?: (path: string) => void;
  onOpenFileInEditor?: (path: string) => void;
  onReadFileIntoAgentContext?: (path: string) => void;
  onRemoveFileFromAgentContext?: (path: string) => void;
}

function TreeNode({
  node,
  depth,
  filter,
  filterAncestorMatched,
  showDotFolders,
  showAgentContextOnly,
  agentContextOpenPaths,
  readingPaths,
  closingPaths,
  showAgentContextSignals,
  pendingAgentContextPaths,
  pendingAgentContextRemovalPaths,
  activePath,
  onOpenFileFromExplorer,
  onOpenFileInEditor,
  onReadFileIntoAgentContext,
  onRemoveFileFromAgentContext,
}: TreeNodeProps) {
  const [open, setOpen] = useState(depth < 2);
  const hiddenDotDirectory = !showDotFolders && isDotDirectory(node, depth);
  const filterMatchesSelf = nodeMatchesFilter(node, filter);
  const descendantFilterMatched = filterAncestorMatched || filterMatchesSelf;
  const matches = useMemo(
    () =>
      nodeMatches(
        node,
        filter,
        filterAncestorMatched,
        showDotFolders,
        depth,
        agentContextOpenPaths,
        showAgentContextOnly,
      ),
    [
      node,
      filter,
      filterAncestorMatched,
      showDotFolders,
      depth,
      agentContextOpenPaths,
      showAgentContextOnly,
    ],
  );
  if (hiddenDotDirectory || !matches) return null;

  const inAgentContext = hasFileManagerOpenPath(
    agentContextOpenPaths,
    node.path,
  );
  const agentIsReading = hasFileManagerOpenPath(readingPaths, node.path);
  const agentIsClosing = hasFileManagerOpenPath(closingPaths, node.path);
  const queuedForAgentContext =
    !inAgentContext &&
    pendingAgentContextPaths != null &&
    hasFileManagerOpenPath(pendingAgentContextPaths, node.path);
  const queuedForAgentContextRemoval =
    inAgentContext &&
    pendingAgentContextRemovalPaths != null &&
    hasFileManagerOpenPath(pendingAgentContextRemovalPaths, node.path);
  const showContextMarker =
    showAgentContextSignals &&
    (inAgentContext ||
      queuedForAgentContext ||
      queuedForAgentContextRemoval ||
      agentIsReading ||
      agentIsClosing);
  const tooltip = getNodeTooltip(
    node,
    inAgentContext,
    queuedForAgentContext,
    queuedForAgentContextRemoval,
    agentIsReading,
    agentIsClosing,
  );
  const isActive =
    !node.is_dir && activePath != null && node.path === activePath;

  if (node.is_dir) {
    const descendantFilePaths = collectDescendantFilePaths(node);
    const descendantContextPaths = descendantFilePaths.filter((path) =>
      hasFileManagerOpenPath(agentContextOpenPaths, path) ||
      (pendingAgentContextPaths != null &&
        hasFileManagerOpenPath(pendingAgentContextPaths, path)),
    );
    return (
      <div className="flex flex-col" role="none">
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button
              role="treeitem"
              aria-expanded={open}
              aria-selected={false}
              aria-level={depth + 1}
              onClick={() => setOpen((v) => !v)}
              style={{ paddingLeft: `${depth * 12 + 4}px` }}
              title={tooltip}
              className="flex h-6 items-center gap-1 rounded px-1 text-left hover:bg-accent"
            >
              {open ? (
                <ChevronDown className="size-3 text-muted-foreground" />
              ) : (
                <ChevronRight className="size-3 text-muted-foreground" />
              )}
              <PretextText className="min-w-0 flex-1 overflow-hidden">
                {node.name}
              </PretextText>
              {showContextMarker && (
                <ContextMarker
                  inAgentContext={inAgentContext}
                  queuedForAgentContext={queuedForAgentContext}
                  queuedForAgentContextRemoval={queuedForAgentContextRemoval}
                  agentIsReading={agentIsReading}
                  agentIsClosing={agentIsClosing}
                />
              )}
              <TreeStateBadges node={node} />
              {node.vcs_status && <VcsBadge status={node.vcs_status} />}
            </button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem onSelect={() => setOpen((v) => !v)}>
              {open ? "Collapse" : "Expand"}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => onOpenFileInEditor?.(node.path)}>
              Open with external editor
            </ContextMenuItem>
            <ContextMenuItem
              disabled={descendantFilePaths.length === 0}
              onSelect={() => {
                for (const path of descendantFilePaths) {
                  onReadFileIntoAgentContext?.(path);
                }
              }}
            >
              Add visible files to context ({descendantFilePaths.length})
            </ContextMenuItem>
            <ContextMenuItem
              disabled={descendantContextPaths.length === 0}
              onSelect={() => {
                for (const path of descendantContextPaths) {
                  onRemoveFileFromAgentContext?.(path);
                }
              }}
            >
              Remove visible files from context ({descendantContextPaths.length})
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              onSelect={() => navigator.clipboard?.writeText(node.path)}
            >
              Copy path
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
        {open && (
          <div role="group">
            {node.children?.map((child) => (
              <TreeNode
                key={child.path || child.name}
                node={child}
                depth={depth + 1}
                filter={filter}
                filterAncestorMatched={descendantFilterMatched}
                showDotFolders={showDotFolders}
                showAgentContextOnly={showAgentContextOnly}
                agentContextOpenPaths={agentContextOpenPaths}
                readingPaths={readingPaths}
                closingPaths={closingPaths}
                showAgentContextSignals={showAgentContextSignals}
                pendingAgentContextPaths={pendingAgentContextPaths}
                pendingAgentContextRemovalPaths={pendingAgentContextRemovalPaths}
                activePath={activePath}
                onOpenFileFromExplorer={onOpenFileFromExplorer}
                onOpenFileInEditor={onOpenFileInEditor}
                onReadFileIntoAgentContext={onReadFileIntoAgentContext}
                onRemoveFileFromAgentContext={onRemoveFileFromAgentContext}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  // Synthetic overflow row "… +N more" — non-clickable.
  if (node.overflow) {
    const overflowCount = node.overflow_count ?? 0;
    return (
      <div
        role="treeitem"
        aria-disabled={true}
        aria-level={depth + 1}
        style={{ paddingLeft: `${depth * 12 + 16}px` }}
        title={
          overflowCount > 0
            ? `${overflowCount} entries omitted by the tree item limit`
            : "More entries omitted by the tree item limit"
        }
        className="flex h-6 items-center gap-1.5 px-1 text-amber-300"
      >
        <MoreHorizontal className="size-3 shrink-0" />
        <PretextText className="min-w-0 flex-1 overflow-hidden italic">
          {node.name}
        </PretextText>
        <span className="rounded bg-amber-400/10 px-1 text-[10px] uppercase tracking-wide text-amber-300">
          more
        </span>
      </div>
    );
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          role="treeitem"
          aria-selected={isActive}
          aria-level={depth + 1}
          onClick={() => onOpenFileFromExplorer?.(node.path)}
          style={{ paddingLeft: `${depth * 12 + 16}px` }}
          title={tooltip}
          className={`flex h-6 items-center gap-1.5 rounded px-1 text-left hover:bg-accent ${
            isActive ? "bg-secondary text-foreground" : ""
          } ${inAgentContext ? "text-foreground" : ""}`}
        >
          <FileGlyph name={node.name} />
          {showContextMarker && (
            <ContextMarker
              inAgentContext={inAgentContext}
              queuedForAgentContext={queuedForAgentContext}
              queuedForAgentContextRemoval={queuedForAgentContextRemoval}
              agentIsReading={agentIsReading}
              agentIsClosing={agentIsClosing}
            />
          )}
          <PretextText className="min-w-0 flex-1 overflow-hidden">
            {node.name}
          </PretextText>
          <TreeStateBadges node={node} />
          {node.vcs_status && <VcsBadge status={node.vcs_status} />}
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onOpenFileFromExplorer?.(node.path)}>
          Open
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => onOpenFileInEditor?.(node.path)}>
          Open with external editor
        </ContextMenuItem>
        <AgentContextMenuItem
          inAgentContext={inAgentContext}
          queuedForAgentContext={queuedForAgentContext}
          queuedForAgentContextRemoval={queuedForAgentContextRemoval}
          path={node.path}
          onReadFileIntoAgentContext={onReadFileIntoAgentContext}
          onRemoveFileFromAgentContext={onRemoveFileFromAgentContext}
        />
        <ContextMenuSeparator />
        <ContextMenuItem
          onSelect={() => navigator.clipboard?.writeText(node.path)}
        >
          Copy path
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function ContextMarker({
  inAgentContext,
  queuedForAgentContext,
  queuedForAgentContextRemoval,
  agentIsReading,
  agentIsClosing,
}: {
  inAgentContext: boolean;
  queuedForAgentContext: boolean;
  queuedForAgentContextRemoval: boolean;
  agentIsReading: boolean;
  agentIsClosing: boolean;
}) {
  if (queuedForAgentContextRemoval || agentIsClosing) {
    return (
      <EyeOff
        aria-label={
          agentIsClosing
            ? "Agent is removing from context"
            : "Queued for removal from agent context"
        }
        className="size-3 shrink-0 animate-pulse text-muted-foreground"
      />
    );
  }
  return (
    <Eye
      aria-label={
        inAgentContext
          ? "In agent context"
          : queuedForAgentContext
            ? "Queued for agent context"
            : agentIsReading
              ? "Agent is reading"
              : "Context marker"
      }
      className={`size-3 shrink-0 ${
        queuedForAgentContext || agentIsReading
          ? "animate-pulse text-amber-300"
          : "text-amber-400"
      }`}
    />
  );
}

function AgentContextMenuItem({
  inAgentContext,
  queuedForAgentContext,
  queuedForAgentContextRemoval,
  path,
  onReadFileIntoAgentContext,
  onRemoveFileFromAgentContext,
}: {
  inAgentContext: boolean;
  queuedForAgentContext: boolean;
  queuedForAgentContextRemoval: boolean;
  path: string;
  onReadFileIntoAgentContext?: (path: string) => void;
  onRemoveFileFromAgentContext?: (path: string) => void;
}) {
  if (queuedForAgentContext) {
    return (
      <ContextMenuItem onSelect={() => onRemoveFileFromAgentContext?.(path)}>
        Cancel pending context add
      </ContextMenuItem>
    );
  }
  if (queuedForAgentContextRemoval) {
    return (
      <ContextMenuItem onSelect={() => onReadFileIntoAgentContext?.(path)}>
        Keep in agent context
      </ContextMenuItem>
    );
  }
  if (inAgentContext) {
    return (
      <ContextMenuItem onSelect={() => onRemoveFileFromAgentContext?.(path)}>
        Remove from agent context
      </ContextMenuItem>
    );
  }
  return (
    <ContextMenuItem onSelect={() => onReadFileIntoAgentContext?.(path)}>
      Add to agent context
    </ContextMenuItem>
  );
}

function TreeStateBadges({ node }: { node: FileTreeNode }) {
  return (
    <>
      {node.error && (
        <span
          title={`Tree error: ${node.error}`}
          className="ml-1 flex shrink-0 items-center gap-0.5 rounded bg-destructive/10 px-1 text-[10px] text-destructive"
        >
          <AlertTriangle className="size-3" />
          error
        </span>
      )}
      {node.truncated && (
        <span
          title="Tree listing truncated: more children may exist"
          className="ml-1 shrink-0 rounded bg-amber-400/10 px-1 text-[10px] text-amber-300"
        >
          partial
        </span>
      )}
      {node.hidden_child_count != null && node.hidden_child_count > 0 && (
        <span
          title={`Hidden by tree defaults: ${formatHiddenChildNames(node)}`}
          className="ml-1 shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground"
        >
          hidden {node.hidden_child_count}
        </span>
      )}
    </>
  );
}

function getNodeTooltip(
  node: FileTreeNode,
  inAgentContext: boolean,
  queuedForAgentContext: boolean,
  queuedForAgentContextRemoval: boolean,
  agentIsReading: boolean,
  agentIsClosing: boolean,
): string {
  const details: string[] = [];
  if (node.error) details.push(`tree error: ${node.error}`);
  if (node.truncated) details.push("tree listing truncated");
  if (inAgentContext) {
    details.push(
      queuedForAgentContextRemoval
        ? "queued for removal from agent context"
        : "in agent context",
    );
  } else if (queuedForAgentContext) {
    details.push("queued for agent context");
  } else if (agentIsClosing) {
    details.push("agent is removing from context...");
  } else if (agentIsReading) {
    details.push("agent is reading...");
  }
  if (details.length === 0) return node.path || node.name;
  return `${node.path || node.name} - ${details.join(", ")}`;
}

function FileGlyph({ name }: { name: string }) {
  const ext = name.split(".").pop()?.toLowerCase();
  if (ext === "js" || ext === "ts" || ext === "tsx" || ext === "jsx") {
    return <FileCode2 className="size-3 text-amber-400" />;
  }
  if (ext === "md") return <FileText className="size-3 text-sky-400" />;
  return <FileText className="size-3 text-muted-foreground" />;
}

// Git porcelain code → tiny letter badge. Color matches porcelain
// convention: green for additions, amber for modified, red for deleted,
// muted for untracked.
function VcsBadge({ status }: { status: string }) {
  const trimmed = status.trim();
  const letter = trimmed[0] ?? "";
  const color =
    letter === "A" || trimmed === "A"
      ? "text-emerald-400"
      : letter === "M"
        ? "text-amber-400"
        : letter === "D"
          ? "text-destructive"
          : "text-muted-foreground";
  return (
    <span
      aria-label={`vcs ${trimmed}`}
      className={`ml-1 font-mono text-[10px] ${color}`}
    >
      {trimmed === "??" ? "U" : letter}
    </span>
  );
}

// Build the sets of paths the agent is actively touching right now.
function collectAgentContextToolPaths(toolCalls: ToolCallChip[]): {
  reading: Set<string>;
  closing: Set<string>;
} {
  const reading = new Set<string>();
  const closing = new Set<string>();
  for (const c of toolCalls) {
    if (c.status !== "running") continue;
    const p = c.params?.path;
    if (typeof p !== "string" || p.length === 0) continue;
    if (isFileManagerCloseTool(c.name)) {
      closing.add(p);
    } else if (isFileContextTool(c.name)) {
      reading.add(p);
    }
  }
  return { reading, closing };
}

function isFileManagerCloseTool(name: string): boolean {
  return name === "file_manager_close" || name === "file_manager.close";
}

function isFileContextTool(name: string): boolean {
  return (
    name === "file_manager_read" ||
    name === "file_manager.read" ||
    name === "file_manager_write" ||
    name === "file_manager.write" ||
    name === "file_editor_edit" ||
    name === "file_editor.edit"
  );
}

function nodeMatches(
  node: FileTreeNode,
  filter: string,
  filterAncestorMatched: boolean,
  showDotFolders: boolean,
  depth: number,
  agentContextOpenPaths: Set<string>,
  agentContextOnly: boolean,
): boolean {
  if (!showDotFolders && isDotDirectory(node, depth)) return false;
  const filterMatchesSelf = nodeMatchesFilter(node, filter);
  const filterAllowsNode = filterAncestorMatched || filterMatchesSelf;
  if (!node.is_dir) {
    return (
      filterAllowsNode &&
      (!agentContextOnly ||
        hasFileManagerOpenPath(agentContextOpenPaths, node.path))
    );
  }

  if (node.is_dir && node.children) {
    const childMatches = node.children.some((c) =>
      nodeMatches(
        c,
        filter,
        filterAllowsNode,
        showDotFolders,
        depth + 1,
        agentContextOpenPaths,
        agentContextOnly,
      ),
    );
    if (agentContextOnly) {
      return (
        childMatches ||
        (filterAllowsNode &&
          hasFileManagerOpenPath(agentContextOpenPaths, node.path))
      );
    }
    return filterAllowsNode || childMatches;
  }
  return (
    filterAllowsNode &&
    (!agentContextOnly ||
      hasFileManagerOpenPath(agentContextOpenPaths, node.path))
  );
}

function nodeMatchesFilter(node: FileTreeNode, filter: string): boolean {
  if (filter === "") return true;
  const normalizedPath = node.path.toLowerCase();
  return (
    node.name.toLowerCase().includes(filter) || normalizedPath.includes(filter)
  );
}

function collectDescendantFilePaths(node: FileTreeNode): string[] {
  if (!node.is_dir) return node.path && !node.overflow ? [node.path] : [];
  if (!node.children) return [];
  return node.children.flatMap((child) => collectDescendantFilePaths(child));
}

function formatHiddenChildNames(node: FileTreeNode): string {
  const names = node.hidden_child_names ?? node.skipped_child_names ?? [];
  if (names.length === 0) {
    return `${node.hidden_child_count ?? node.skipped_child_count ?? 0} entries`;
  }
  return names.join(", ");
}

function isDotDirectory(node: FileTreeNode, depth: number): boolean {
  return depth > 0 && node.is_dir && node.name.startsWith(".");
}
