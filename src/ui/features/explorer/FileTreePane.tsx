import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, FileText, Folder } from "lucide-react";
import { Button, Input } from "@/ui/design/primitives";
import type { FileTreeNode } from "@/lib/types";

export function FileTreePane({
  tree,
  loading,
  error,
  activePath,
  onOpenFile,
}: {
  tree: FileTreeNode | null;
  loading: boolean;
  error: string | null;
  activePath: string | null;
  onOpenFile: (node: FileTreeNode) => void;
}) {
  const [filter, setFilter] = useState("");
  const filteredTree = useMemo(
    () => filterFileTree(tree, filter),
    [filter, tree],
  );

  return (
    <div className="file-tree-pane">
      <Input
        aria-label="Filter files"
        placeholder="Filter files..."
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
      <div className="file-tree">
        {loading ? <div className="file-tree-status">Loading Egregore file tree...</div> : null}
        {error ? <div className="file-tree-error">{error}</div> : null}
        {!loading && !error && filteredTree ? (
          <FileTreeRow
            node={filteredTree}
            depth={0}
            activePath={activePath}
            onOpenFile={onOpenFile}
          />
        ) : null}
        {!loading && !error && tree && !filteredTree ? (
          <div className="file-tree-status">No files match that filter.</div>
        ) : null}
        {!loading && !error && !tree ? (
          <div className="file-tree-status">No file manager tree available.</div>
        ) : null}
      </div>
    </div>
  );
}

function FileTreeRow({
  node,
  depth,
  activePath,
  onOpenFile,
}: {
  node: FileTreeNode;
  depth: number;
  activePath: string | null;
  onOpenFile: (node: FileTreeNode) => void;
}) {
  const children = node.children ?? [];
  const hasChildren = children.length > 0;
  const active = Boolean(node.path && activePath === node.path);

  return (
    <>
      <Button
        type="button"
        className="file-tree-row"
        data-active={active ? "true" : "false"}
        onClick={() => onOpenFile(node)}
        title={node.path || node.name}
        variant="ghost"
      >
        <span className="file-tree-row-indent" aria-hidden="true">
          {Array.from({ length: depth }, (_, index) => (
            <span key={index} />
          ))}
        </span>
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
      {hasChildren
        ? children.map((child) => (
            <FileTreeRow
              key={`${child.path}:${child.name}`}
              node={child}
              depth={depth + 1}
              activePath={activePath}
              onOpenFile={onOpenFile}
            />
          ))
        : null}
    </>
  );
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
