import { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Eye,
  FileCode2,
  FileText,
  Search,
} from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useScaffold, useWorkspace } from "@/workspace/WorkspaceProvider";
import { OverseeToggle, type OverseeMode } from "@/scaffolds/_shared/OverseeToggle";
import { PanelSurface } from "@/shell/PanelSurface";
import type { FileManagerState, FileTreeNode, ToolCallChip } from "@/lib/types";

// File tree pane — drawer companion to ExplorerSurface. Mirrors the
// file_manager scaffold's `state.tree`. Two operators drive it:
//   - oversee mode (default): user clicks land in agent context via
//     file_manager.read
//   - detached mode: user reads stay local (TODO once egregore exposes
//     a non-context-bleed read channel)
// Right-click on a file row exposes "Add to context" — explicit override
// that always invokes file_manager.read regardless of mode.

interface Props {
  onOpen?: (path: string) => void;
  onAddToContext?: (path: string) => void;
  activePath?: string | null;
}

export function FileTreePane({ onOpen, onAddToContext, activePath }: Props) {
  const fm = useScaffold("file_manager");
  const { toolCalls } = useWorkspace();
  const state = fm?.state as FileManagerState | undefined;
  const tree = state?.tree ?? null;
  const openPaths = useMemo(
    () => new Set(Object.keys(state?.files ?? {})),
    [state?.files],
  );
  // Paths the agent is *currently* reading — derived from running tool
  // calls whose `params.path` matches a tree node. Catches anything the
  // agent has open under a file_manager / file_editor tool so edits-in-
  // flight pulse too.
  const readingPaths = useMemo(
    () => collectReadingPaths(toolCalls),
    [toolCalls],
  );
  const [filter, setFilter] = useState("");
  const [mode, setMode] = useState<OverseeMode>("oversee");

  return (
    <PanelSurface>
      <div className="flex items-center gap-1 px-2 py-2">
        <div className="flex h-7 flex-1 items-center gap-1.5 rounded-md bg-card px-2 text-xs">
          <Search className="size-3.5 text-muted-foreground" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter files…"
            className="h-7 flex-1 border-0 bg-transparent outline-none placeholder:text-muted-foreground"
          />
        </div>
        <OverseeToggle mode={mode} onChange={setMode} compact />
      </div>
      <div className="flex-1 overflow-auto px-1 pb-2 text-xs">
        {tree ? (
          <TreeNode
            node={tree}
            depth={0}
            filter={filter.toLowerCase()}
            openPaths={openPaths}
            readingPaths={readingPaths}
            activePath={activePath ?? null}
            onOpen={onOpen}
            onAddToContext={onAddToContext}
          />
        ) : (
          <div className="px-3 py-2 text-muted-foreground">
            No matching files
          </div>
        )}
      </div>
    </PanelSurface>
  );
}

interface TreeNodeProps {
  node: FileTreeNode;
  depth: number;
  filter: string;
  openPaths: Set<string>;
  readingPaths: Set<string>;
  activePath: string | null;
  onOpen?: (path: string) => void;
  onAddToContext?: (path: string) => void;
}

function TreeNode({
  node,
  depth,
  filter,
  openPaths,
  readingPaths,
  activePath,
  onOpen,
  onAddToContext,
}: TreeNodeProps) {
  const [open, setOpen] = useState(depth < 2);
  const matches = useMemo(
    () => filter === "" || nodeMatches(node, filter),
    [node, filter],
  );
  if (!matches) return null;

  if (node.is_dir) {
    return (
      <div className="flex flex-col">
        <button
          onClick={() => setOpen((v) => !v)}
          style={{ paddingLeft: `${depth * 12 + 4}px` }}
          className="flex h-6 items-center gap-1 rounded px-1 text-left hover:bg-accent"
        >
          {open ? (
            <ChevronDown className="size-3 text-muted-foreground" />
          ) : (
            <ChevronRight className="size-3 text-muted-foreground" />
          )}
          <span className="truncate">{node.name}</span>
          {node.vcs_status && <VcsBadge status={node.vcs_status} />}
        </button>
        {open &&
          node.children?.map((child) => (
            <TreeNode
              key={child.path || child.name}
              node={child}
              depth={depth + 1}
              filter={filter}
              openPaths={openPaths}
              readingPaths={readingPaths}
              activePath={activePath}
              onOpen={onOpen}
              onAddToContext={onAddToContext}
            />
          ))}
      </div>
    );
  }

  // Synthetic overflow row "… +N more" — non-clickable.
  if (node.overflow) {
    return (
      <div
        style={{ paddingLeft: `${depth * 12 + 16}px` }}
        className="flex h-6 items-center gap-1.5 px-1 text-muted-foreground"
      >
        <span className="truncate italic">{node.name}</span>
      </div>
    );
  }

  const inContext = openPaths.has(node.path);
  const isReading = readingPaths.has(node.path);
  const isActive = activePath != null && node.path === activePath;
  const tooltip = isReading
    ? `${node.path} — agent is reading…`
    : inContext
      ? `${node.path} — in agent context`
      : node.path;

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          onClick={() => onOpen?.(node.path)}
          onDoubleClick={() => onAddToContext?.(node.path)}
          style={{ paddingLeft: `${depth * 12 + 16}px` }}
          title={tooltip}
          className={`flex h-6 items-center gap-1.5 rounded px-1 text-left hover:bg-accent ${
            isActive ? "bg-secondary text-foreground" : ""
          } ${inContext ? "text-foreground" : ""}`}
        >
          <FileGlyph name={node.name} />
          <span className="truncate">{node.name}</span>
          {node.vcs_status && <VcsBadge status={node.vcs_status} />}
          {(inContext || isReading) && (
            <Eye
              aria-label={
                isReading ? "Agent is reading" : "In agent context"
              }
              className={`ml-auto size-3 shrink-0 ${
                isReading
                  ? "animate-pulse text-amber-300"
                  : "text-amber-400/70"
              }`}
            />
          )}
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onOpen?.(node.path)}>
          Open
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => onAddToContext?.(node.path)}>
          Add to agent context
        </ContextMenuItem>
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

// Build the set of paths the agent is actively touching right now —
// running tool calls whose params include a `path`. Catches file_manager
// (read/write/close) and file_editor (edit) and any future scaffold tool
// that follows the same convention without needing a hardcoded list.
function collectReadingPaths(toolCalls: ToolCallChip[]): Set<string> {
  const paths = new Set<string>();
  for (const c of toolCalls) {
    if (c.status !== "running") continue;
    const p = c.params?.path;
    if (typeof p === "string" && p.length > 0) paths.add(p);
  }
  return paths;
}

function nodeMatches(node: FileTreeNode, filter: string): boolean {
  if (node.name.toLowerCase().includes(filter)) return true;
  if (node.is_dir && node.children) {
    return node.children.some((c) => nodeMatches(c, filter));
  }
  return false;
}
