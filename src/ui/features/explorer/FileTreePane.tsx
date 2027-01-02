import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { ChevronDown, ChevronRight, Eye, FileText, Folder } from "lucide-react";
import { Button, Input, SkeletonList } from "@/ui/design/primitives";
import { LoadingPlaceholder } from "@/ui/design/patterns";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  OpenMenuItems,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/ui/design/primitives/overlays";
import type { FileTreeNode } from "@/lib/types";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { fileOpenActions } from "./fileOpenActions";
import { FileRowPeek } from "./FileRowPeek";

const FILE_TREE_ROW_HEIGHT_PX = 26;
const FILE_TREE_OVERSCAN_ROWS = 16;
// Stable empty set so an active filter (which forces everything expanded)
// doesn't churn the rows memo.
const EMPTY_COLLAPSED = new Set<string>();

export function FileTreePane({
  tree,
  projectId,
  loading,
  error,
  activePath,
  followVisit,
  directOpenOnTap,
  loadingLabel = egregoreChatEnabled ? "Loading Egregore file tree..." : "Loading file tree...",
  emptyLabel = "No file manager tree available.",
  onOpenFile,
  onOpenDefault,
  syncedPaths,
  readingPaths,
  onRemoveFromContext,
  hasFileVersions,
  onPrefetchFileVersions,
  onOpenFileVersions,
  initialCollapsed,
  onCollapsedChange,
}: {
  tree: FileTreeNode | null;
  projectId?: string | null;
  loading: boolean;
  error: string | null;
  activePath: string | null;
  followVisit?: number;
  directOpenOnTap?: boolean;
  loadingLabel?: string;
  emptyLabel?: string;
  onOpenFile: (node: FileTreeNode) => void;
  onOpenDefault?: (path: string) => Promise<void> | void;
  syncedPaths?: Set<string>;
  readingPaths?: Set<string>;
  onRemoveFromContext?: (path: string) => Promise<void>;
  hasFileVersions?: (path: string) => boolean;
  onPrefetchFileVersions?: (path: string) => void;
  onOpenFileVersions?: (path: string) => void;
  initialCollapsed?: readonly string[];
  onCollapsedChange?: (collapsed: string[]) => void;
}) {
  const [filter, setFilter] = useState("");
  const phone = usePhoneLayout();
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(initialCollapsed ?? []));
  const treeRef = useRef<HTMLDivElement>(null);
  const pendingFocusIndexRef = useRef<number | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [rowHeight, setRowHeight] = useState(FILE_TREE_ROW_HEIGHT_PX);
  const filteredTree = useMemo(
    () => filterFileTree(tree, filter),
    [filter, tree],
  );
  // While filtering, show every match expanded; otherwise honor collapse state.
  const activeCollapsed = filter.trim() ? EMPTY_COLLAPSED : collapsed;
  const rows = useMemo(
    () => flattenFileTree(filteredTree, activeCollapsed),
    [filteredTree, activeCollapsed],
  );
  const toggleCollapsed = useCallback((id: string) => {
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setCollapsed(next);
    onCollapsedChange?.([...next]);
  }, [collapsed, onCollapsedChange]);
  const totalHeight = rows.length * rowHeight;
  const visibleStart = Math.max(
    0,
    Math.floor(scrollTop / rowHeight) - FILE_TREE_OVERSCAN_ROWS,
  );
  const visibleEnd = Math.min(
    rows.length,
    Math.ceil((scrollTop + viewportHeight) / rowHeight) +
      FILE_TREE_OVERSCAN_ROWS,
  );
  const visibleRows = rows.slice(visibleStart, visibleEnd);

  const focusRowAt = useCallback(
    (rawIndex: number) => {
      if (rows.length === 0) return;
      const nextIndex = Math.max(0, Math.min(rows.length - 1, rawIndex));
      const node = treeRef.current;
      if (node) {
        const height = node.clientHeight;
        if (height > 0) {
          const top = nextIndex * rowHeight;
          if (top < node.scrollTop) {
            node.scrollTop = top;
            setScrollTop(top);
          } else if (top + rowHeight > node.scrollTop + height) {
            const nextScrollTop = top + rowHeight - height;
            node.scrollTop = nextScrollTop;
            setScrollTop(nextScrollTop);
          }
        }
        const target = node.querySelector<HTMLElement>(
          `[data-row-index="${nextIndex}"]`,
        );
        if (target) {
          pendingFocusIndexRef.current = null;
          target.focus();
          return;
        }
      }
      pendingFocusIndexRef.current = nextIndex;
    },
    [rowHeight, rows.length],
  );

  useLayoutEffect(() => {
    const pending = pendingFocusIndexRef.current;
    if (pending == null) return;
    const target = treeRef.current?.querySelector<HTMLElement>(
      `[data-row-index="${pending}"]`,
    );
    if (target) {
      pendingFocusIndexRef.current = null;
      target.focus();
    }
  }, [visibleRows]);

  const onRowKeyDown = useCallback(
    (
      event: KeyboardEvent<HTMLButtonElement>,
      rowIndex: number,
      row: FlatFileTreeRow,
      isCollapsed: boolean,
    ) => {
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          focusRowAt(rowIndex + 1);
          break;
        case "ArrowUp":
          event.preventDefault();
          focusRowAt(rowIndex - 1);
          break;
        case "Home":
          event.preventDefault();
          focusRowAt(0);
          break;
        case "End":
          event.preventDefault();
          focusRowAt(rows.length - 1);
          break;
        case "ArrowRight":
          if (!row.node.is_dir) return;
          event.preventDefault();
          if (isCollapsed) {
            toggleCollapsed(row.id);
          } else if (
            row.hasChildren &&
            rowIndex + 1 < rows.length &&
            rows[rowIndex + 1]!.depth > row.depth
          ) {
            focusRowAt(rowIndex + 1);
          }
          break;
        case "ArrowLeft":
          if (row.node.is_dir && !isCollapsed && !filter.trim()) {
            event.preventDefault();
            toggleCollapsed(row.id);
          } else if (row.depth > 0) {
            for (let index = rowIndex - 1; index >= 0; index -= 1) {
              if (rows[index]!.depth === row.depth - 1) {
                event.preventDefault();
                focusRowAt(index);
                break;
              }
            }
          }
          break;
        default:
          break;
      }
    },
    [filter, focusRowAt, rows, toggleCollapsed],
  );

  // The destination can be outside the virtual window or under a closed
  // folder. Reveal once per visit; a subsequent user scroll/filter wins.
  const follow = useMemo(() => activePath && followVisit !== undefined
    ? { path: activePath, visit: followVisit } : null, [activePath, followVisit]);
  const revealed = useRef<typeof follow>(null);
  useLayoutEffect(() => {
    const node = treeRef.current;
    if (!node || !follow || revealed.current === follow || !tree || loading || error) return;
    const index = rows.findIndex((row) => row.node.path === follow.path && !row.node.is_dir);
    if (index < 0) {
      if (!filter.trim() && !collapsed.size) return;
      if (!flattenFileTree(tree, EMPTY_COLLAPSED).some((row) => !row.node.is_dir && row.node.path === follow.path)) return;
      setFilter("");
      const remaining = [...collapsed].filter((folder) =>
        !follow.path.startsWith(folder.endsWith("/") ? folder : folder + "/"));
      if (remaining.length !== collapsed.size) {
        setCollapsed(new Set(remaining));
        onCollapsedChange?.(remaining);
      }
      return;
    }
    const height = node.clientHeight;
    if (!height) return;
    const top = index * rowHeight;
    if (top < node.scrollTop) node.scrollTop = top;
    else if (top + rowHeight > node.scrollTop + height) node.scrollTop = top + rowHeight - height;
    if (node.scrollTop !== scrollTop) setScrollTop(node.scrollTop);
    const selected = node.querySelector<HTMLElement>('[aria-current="true"]');
    if (!selected) return;
    revealed.current = follow;
    if (!node.closest(".explorer-browser-scroll")?.querySelector('.editor-project-files-file[aria-current="true"]')) {
      selected.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [collapsed, error, filter, follow, loading, onCollapsedChange, rowHeight, rows, scrollTop, tree, viewportHeight]);

  useEffect(() => {
    const node = treeRef.current;
    if (!node) return;
    const update = () => {
      // The phone breakpoint raises the hit target. Keep virtual offsets in sync.
      const height = parseFloat(getComputedStyle(node).getPropertyValue("--file-tree-row-height"));
      setRowHeight(height > 0 ? height : FILE_TREE_ROW_HEIGHT_PX);
      setViewportHeight((current) =>
        current === node.clientHeight ? current : node.clientHeight,
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => {
      observer.disconnect();
      if (scrollFrameRef.current != null) {
        window.cancelAnimationFrame(scrollFrameRef.current);
      }
    };
  }, []);

  const onTreeScroll = () => {
    const node = treeRef.current;
    if (!node || scrollFrameRef.current != null) return;
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      setScrollTop(node.scrollTop);
    });
  };

  return (
    <div className="file-tree-pane">
      <Input
        aria-label="Filter files"
        placeholder="Filter files..."
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape" && filter) {
            event.preventDefault();
            setFilter("");
          }
        }}
      />
      <div ref={treeRef} className="file-tree" onScroll={onTreeScroll}>
        {loading && !tree ? (
          <SkeletonList rows={8} rowHeight={rowHeight} />
        ) : loading ? (
          <LoadingPlaceholder
            className="file-tree-status"
            label={loadingLabel}
          />
        ) : null}
        {error ? (
          <div className="file-tree-error" role="alert">
            {error}
          </div>
        ) : null}
        {!loading && !error && rows.length > 0 ? (
          <div className="file-tree-virtual-space" style={{ height: totalHeight }}>
            <div
              className="file-tree-virtual-window"
              style={{
                transform: `translateY(${visibleStart * rowHeight}px)`,
              }}
            >
              {visibleRows.map((row, offset) => {
                const rowIndex = visibleStart + offset;
                const isCollapsed = activeCollapsed.has(row.id);
                return (
                  <FileTreeRow
                    phone={phone}
                    directOpenOnTap={directOpenOnTap}
                    projectId={projectId}
                    key={row.id}
                    row={row}
                    rowIndex={rowIndex}
                    activePath={activePath}
                    collapsed={isCollapsed}
                    onKeyDown={(event) =>
                      onRowKeyDown(event, rowIndex, row, isCollapsed)
                    }
                    onToggle={() => toggleCollapsed(row.id)}
                    onOpenFile={onOpenFile}
                    onOpenDefault={onOpenDefault}
                    syncedPaths={syncedPaths}
                    readingPaths={readingPaths}
                    onRemoveFromContext={onRemoveFromContext}
                    hasFileVersions={hasFileVersions}
                    onPrefetchFileVersions={onPrefetchFileVersions}
                    onOpenFileVersions={onOpenFileVersions}
                  />
                );
              })}
            </div>
          </div>
        ) : null}
        {!loading && !error && tree && rows.length === 0 ? (
          <div className="file-tree-status">No files match that filter.</div>
        ) : null}
        {!loading && !error && !tree ? (
          <div className="file-tree-status">{emptyLabel}</div>
        ) : null}
      </div>
    </div>
  );
}

function FileTreeRow({
  row,
  rowIndex,
  phone,
  directOpenOnTap,
  projectId,
  activePath,
  collapsed,
  onKeyDown,
  onToggle,
  onOpenFile,
  onOpenDefault,
  syncedPaths,
  readingPaths,
  onRemoveFromContext,
  hasFileVersions,
  onPrefetchFileVersions,
  onOpenFileVersions,
}: {
  row: FlatFileTreeRow;
  rowIndex: number;
  phone: boolean;
  directOpenOnTap?: boolean;
  projectId?: string | null;
  activePath: string | null;
  collapsed: boolean;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  onToggle: () => void;
  onOpenFile: (node: FileTreeNode) => void;
  onOpenDefault?: (path: string) => Promise<void> | void;
  syncedPaths?: Set<string>;
  readingPaths?: Set<string>;
  onRemoveFromContext?: (path: string) => Promise<void>;
  hasFileVersions?: (path: string) => boolean;
  onPrefetchFileVersions?: (path: string) => void;
  onOpenFileVersions?: (path: string) => void;
}) {
  const { depth, hasChildren, node } = row;
  const active = Boolean(node.path && activePath === node.path);
  const filePath = node.is_dir ? null : (node.path ?? null);
  const inContext = filePath != null && Boolean(syncedPaths?.has(filePath));
  const isReading = filePath != null && Boolean(readingPaths?.has(filePath));

  const open = fileOpenActions(node.path, () => onOpenFile(node), phone);
  const button = (
    <Button
      type="button"
      className="file-tree-row"
      data-active={active ? "true" : "false"}
      data-row-index={rowIndex}
      aria-current={active ? "true" : undefined}
      aria-expanded={node.is_dir ? !collapsed : undefined}
      draggable={!phone && !node.is_dir && Boolean(node.path)}
      onKeyDown={onKeyDown}
      onDragStart={(event) => {
        if (node.is_dir || !node.path) return;
        event.dataTransfer.setData("application/x-lens-file-path", node.path);
        event.dataTransfer.effectAllowed = "link";
      }}
      // Directories collapse/expand on click (real file-tree behavior);
      // files open as a view.
      {...(node.is_dir ? { onClick: onToggle } : open.button)}
      title={node.path || node.name}
      variant="ghost"
      style={{ "--file-tree-depth": depth } as CSSProperties}
    >
      <span className="file-tree-row-indent" aria-hidden="true" />
      {node.is_dir && hasChildren ? (
        collapsed ? (
          <ChevronRight size={13} />
        ) : (
          <ChevronDown size={13} />
        )
      ) : (
        <span />
      )}
      {node.is_dir ? <Folder size={14} /> : <FileText size={14} />}
      {(inContext || isReading) ? (
        <span
          aria-label={isReading ? "Agent is reading" : "In agent context"}
          className={isReading ? "file-context-eye file-context-eye--reading" : "file-context-eye"}
          title={isReading ? "Agent is reading" : "In agent context"}
        >
          <Eye size={11} aria-hidden="true" />
        </span>
      ) : (
        <span aria-hidden="true" />
      )}
      <span>{node.name}</span>
      {node.vcs_status ? <em>{node.vcs_status}</em> : null}
    </Button>
  );

  if (node.is_dir || !node.path) {
    return button;
  }

  const path = node.path;
  const synced = Boolean(syncedPaths?.has(path));
  const canRemoveFromContext = Boolean(synced && onRemoveFromContext);
  const canOpenVersions = Boolean(hasFileVersions?.(path));
  const copyPath = () => {
    void navigator.clipboard?.writeText(path).catch(() => undefined);
  };

  const withMenu = (
    <ContextMenu
      onOpenChange={(open) => {
        if (open) onPrefetchFileVersions?.(path);
      }}
    >
      <ContextMenuTrigger asChild>{button}</ContextMenuTrigger>
      <ContextMenuContent>
        <OpenMenuItems {...open.menu} />
        <ContextMenuItem onSelect={copyPath}>
          Copy path
        </ContextMenuItem>
        {onOpenDefault ? (
          <ContextMenuItem onSelect={() => void onOpenDefault(path)}>
            Open in default application
          </ContextMenuItem>
        ) : null}
        {canRemoveFromContext || canOpenVersions ? <ContextMenuSeparator /> : null}
        {canRemoveFromContext ? (
          <ContextMenuItem
            variant="destructive"
            onSelect={() => void onRemoveFromContext?.(path)}
          >
            Remove from context
          </ContextMenuItem>
        ) : null}
        {canOpenVersions ? (
          <ContextMenuItem onSelect={() => onOpenFileVersions?.(path)}>
            File versions…
          </ContextMenuItem>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
  return phone && !directOpenOnTap ? (
    <FileRowPeek path={path} projectId={projectId} onOpen={() => onOpenFile(node)}>
      {withMenu}
    </FileRowPeek>
  ) : withMenu;
}

type FlatFileTreeRow = {
  depth: number;
  hasChildren: boolean;
  id: string;
  node: FileTreeNode;
};

function flattenFileTree(
  node: FileTreeNode | null,
  collapsed: Set<string>,
): FlatFileTreeRow[] {
  if (!node) return [];
  const rows: FlatFileTreeRow[] = [];
  const visit = (current: FileTreeNode, depth: number, indexPath: string) => {
    const children = current.children ?? [];
    const id = current.path ?? `${indexPath}:${current.name}`;
    rows.push({
      depth,
      hasChildren: children.length > 0,
      id,
      node: current,
    });
    // A collapsed directory hides its descendants from the flat row list.
    if (current.is_dir && collapsed.has(id)) return;
    children.forEach((child, index) => {
      visit(child, depth + 1, `${indexPath}.${index}`);
    });
  };
  visit(node, 0, "0");
  return rows;
}

function filterFileTree(
  node: FileTreeNode | null,
  rawFilter: string,
): FileTreeNode | null {
  if (!node) return null;
  const filter = rawFilter.trim().toLowerCase();
  if (!filter) return node;

  const ownMatch =
    node.name.toLowerCase().includes(filter) ||
    Boolean(node.path?.toLowerCase().includes(filter));
  const children = (node.children ?? [])
    .map((child) => filterFileTree(child, rawFilter))
    .filter((child): child is FileTreeNode => Boolean(child));

  if (!ownMatch && children.length === 0) return null;
  return {
    ...node,
    children,
  };
}
