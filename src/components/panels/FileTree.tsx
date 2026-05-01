// Recursive tree view. Folders expand/collapse on click. Click a file to
// invoke the parent's `onFileOpen` callback — that's how the user opens a
// file into the FileManager scaffold (and therefore into the LLM's view).

import { useState, useMemo } from "react";
import type { FileTreeNode } from "../../lib/types";

interface Props {
  root: FileTreeNode;
  onFileOpen?: (path: string) => void | Promise<void>;
  openPaths?: Set<string>;     // paths currently in FileManager.state.files
  busyPath?: string | null;    // path currently being read
}

function fmtSize(n?: number): string | null {
  if (n == null) return null;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  if (i <= 0 || i === name.length - 1) return "";
  return name.slice(i + 1).toLowerCase();
}

function fileGlyph(ext: string): string {
  if (["py", "ts", "tsx", "js", "jsx", "rs", "go", "java", "rb"].includes(ext)) return "λ";
  if (["json", "toml", "yaml", "yml", "ini", "cfg", "env"].includes(ext)) return "⚙";
  if (["md", "txt", "rst"].includes(ext)) return "≡";
  if (["png", "jpg", "jpeg", "svg", "gif", "webp", "ico"].includes(ext)) return "▢";
  if (["lock", "log"].includes(ext)) return "·";
  return "·";
}

export function FileTree({ root, onFileOpen, openPaths, busyPath }: Props) {
  return (
    <div className="ftree">
      <Node
        node={root}
        depth={0}
        initialOpen={true}
        onFileOpen={onFileOpen}
        openPaths={openPaths}
        busyPath={busyPath}
      />
    </div>
  );
}

function Node({
  node,
  depth,
  initialOpen,
  onFileOpen,
  openPaths,
  busyPath,
}: {
  node: FileTreeNode;
  depth: number;
  initialOpen: boolean;
  onFileOpen?: (path: string) => void | Promise<void>;
  openPaths?: Set<string>;
  busyPath?: string | null;
}) {
  const [open, setOpen] = useState(initialOpen);
  const ext = useMemo(() => (node.is_dir ? "" : extOf(node.name)), [node]);
  const size = fmtSize(node.size);
  const indent = depth * 12;

  if (node.overflow) {
    return (
      <div
        className="ftree-row ftree-row-overflow"
        style={{ paddingLeft: indent + 18 }}
      >
        <span className="ftree-name muted">{node.name}</span>
      </div>
    );
  }

  if (!node.is_dir) {
    const isOpen = openPaths?.has(node.path);
    const isBusy = busyPath === node.path;
    return (
      <button
        type="button"
        className={`ftree-row ftree-row-file ${isOpen ? "is-open" : ""} ${isBusy ? "is-busy" : ""}`}
        style={{ paddingLeft: indent + 18 }}
        title={node.path}
        onClick={() => onFileOpen?.(node.path)}
        disabled={!onFileOpen || isBusy}
      >
        <span className="ftree-glyph">{fileGlyph(ext)}</span>
        <span className="ftree-name">{node.name}</span>
        {isOpen && <span className="ftree-meta ftree-open-mark">open</span>}
        {isBusy && <span className="ftree-meta">…</span>}
        {!isBusy && !isOpen && size && <span className="ftree-meta">{size}</span>}
      </button>
    );
  }

  const hasChildren = !!node.children && node.children.length > 0;
  const empty = !node.truncated && !node.error && node.children?.length === 0;

  return (
    <div className="ftree-dir">
      <button
        type="button"
        className={`ftree-row ftree-row-dir ${open ? "open" : ""}`}
        style={{ paddingLeft: indent }}
        onClick={() => setOpen((o) => !o)}
        disabled={!hasChildren && !node.truncated}
      >
        <span className="ftree-chevron">
          {hasChildren || node.truncated ? (open ? "▾" : "▸") : " "}
        </span>
        <span className="ftree-glyph ftree-glyph-dir">{open ? "▤" : "▥"}</span>
        <span className="ftree-name">{node.name}/</span>
        {node.error && <span className="ftree-meta ftree-err">{node.error}</span>}
        {node.truncated && <span className="ftree-meta">…</span>}
        {empty && <span className="ftree-meta">empty</span>}
      </button>
      {open && hasChildren && (
        <div className="ftree-children">
          {node.children!.map((child, i) => (
            <Node
              key={`${child.path || child.name}-${i}`}
              node={child}
              depth={depth + 1}
              initialOpen={false}
              onFileOpen={onFileOpen}
              openPaths={openPaths}
              busyPath={busyPath}
            />
          ))}
        </div>
      )}
    </div>
  );
}
