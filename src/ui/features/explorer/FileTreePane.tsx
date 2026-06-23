import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { ChevronDown, ChevronRight, FileText, Folder } from "lucide-react";
import { Button, Input, SkeletonList } from "@/ui/design/primitives";
import type { FileTreeNode } from "@/lib/types";

const FILE_TREE_ROW_HEIGHT_PX = 26;
const FILE_TREE_OVERSCAN_ROWS = 16;

export function FileTreePane({
  tree,
  loading,
  error,
  activePath,
  loadingLabel = "Loading Egregore file tree...",
  emptyLabel = "No file manager tree available.",
  onOpenFile,
}: {
  tree: FileTreeNode | null;
  loading: boolean;
  error: string | null;
  activePath: string | null;
  loadingLabel?: string;
  emptyLabel?: string;
  onOpenFile: (node: FileTreeNode) => void;
}) {
  const [filter, setFilter] = useState("");
  const treeRef = useRef<HTMLDivElement>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const filteredTree = useMemo(
    () => filterFileTree(tree, filter),
    [filter, tree],
  );
  const rows = useMemo(() => flattenFileTree(filteredTree), [filteredTree]);
  const totalHeight = rows.length * FILE_TREE_ROW_HEIGHT_PX;
  const visibleStart = Math.max(
    0,
    Math.floor(scrollTop / FILE_TREE_ROW_HEIGHT_PX) - FILE_TREE_OVERSCAN_ROWS,
  );
  const visibleEnd = Math.min(
    rows.length,
    Math.ceil((scrollTop + viewportHeight) / FILE_TREE_ROW_HEIGHT_PX) +
      FILE_TREE_OVERSCAN_ROWS,
  );
  const visibleRows = rows.slice(visibleStart, visibleEnd);

  useEffect(() => {
    const node = treeRef.current;
    if (!node) return;
    const update = () => {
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
      />
      <div ref={treeRef} className="file-tree" onScroll={onTreeScroll}>
        {loading && !tree ? (
          <SkeletonList rows={8} rowHeight={26} />
        ) : loading ? (
          <div className="file-tree-status">{loadingLabel}</div>
        ) : null}
        {error ? <div className="file-tree-error">{error}</div> : null}
        {!loading && !error && rows.length > 0 ? (
          <div className="file-tree-virtual-space" style={{ height: totalHeight }}>
            <div
              className="file-tree-virtual-window"
              style={{
                transform: `translateY(${
                  visibleStart * FILE_TREE_ROW_HEIGHT_PX
                }px)`,
              }}
            >
              {visibleRows.map((row) => (
                <FileTreeRow
                  key={row.id}
                  row={row}
                  activePath={activePath}
                  onOpenFile={onOpenFile}
                />
              ))}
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
  activePath,
  onOpenFile,
}: {
  row: FlatFileTreeRow;
  activePath: string | null;
  onOpenFile: (node: FileTreeNode) => void;
}) {
  const { depth, hasChildren, node } = row;
  const active = Boolean(node.path && activePath === node.path);

  return (
    <Button
      type="button"
      className="file-tree-row"
      data-active={active ? "true" : "false"}
      onClick={() => onOpenFile(node)}
      title={node.path || node.name}
      variant="ghost"
      style={{ "--file-tree-depth": depth } as CSSProperties}
    >
      <span className="file-tree-row-indent" aria-hidden="true" />
      {node.is_dir ? (
        hasChildren ? (
          <ChevronDown size={13} />
        ) : (
          <ChevronRight size={13} />
        )
      ) : (
        <span />
      )}
      {node.is_dir ? <Folder size={14} /> : <FileText size={14} />}
      <span>{node.name}</span>
      {node.vcs_status ? <em>{node.vcs_status}</em> : null}
    </Button>
  );
}

type FlatFileTreeRow = {
  depth: number;
  hasChildren: boolean;
  id: string;
  node: FileTreeNode;
};

function flattenFileTree(node: FileTreeNode | null): FlatFileTreeRow[] {
  if (!node) return [];
  const rows: FlatFileTreeRow[] = [];
  const visit = (current: FileTreeNode, depth: number, indexPath: string) => {
    const children = current.children ?? [];
    rows.push({
      depth,
      hasChildren: children.length > 0,
      id: current.path ?? `${indexPath}:${current.name}`,
      node: current,
    });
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
