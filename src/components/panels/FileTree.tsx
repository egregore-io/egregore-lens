// Recursive tree view — Codex-shape file explorer rows. Folder rows
// expand/collapse on click; file rows fire onFileOpen. Single-child
// folder chains compress (e.g. src-tauri / src-python / lens) so the
// tree reads as project structure, not nested boxes.

import { useState, useMemo } from "react";
import type { FileTreeNode } from "../../lib/types";

interface Props {
  root: FileTreeNode;
  onFileOpen?: (path: string) => void | Promise<void>;
  openPaths?: Set<string>;
  busyPath?: string | null;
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

// Compress a folder chain where each folder has exactly one child
// folder (no files, no siblings). Returns the joined display name +
// the deepest folder node in the chain.
function compressChain(node: FileTreeNode): { label: string; deepest: FileTreeNode } {
  let cur = node;
  const parts: string[] = [cur.name];
  while (
    cur.is_dir &&
    cur.children &&
    cur.children.length === 1 &&
    cur.children[0].is_dir &&
    !cur.error &&
    !cur.truncated
  ) {
    cur = cur.children[0];
    parts.push(cur.name);
  }
  return { label: parts.join(" / "), deepest: cur };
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
        <FileGlyph name={node.name} />
        <span className="ftree-name">{node.name}</span>
        {isOpen && <span className="ftree-meta ftree-open-mark" aria-hidden>●</span>}
        {isBusy && <span className="ftree-meta">…</span>}
      </button>
    );
  }

  // Compress single-child folder chains so deep flat hierarchies read
  // cleanly (Codex pattern: "src-tauri / src-python / lens").
  const compressed = useMemo(() => compressChain(node), [node]);
  const display = compressed.deepest;
  const hasChildren = !!display.children && display.children.length > 0;
  const empty = !display.truncated && !display.error && display.children?.length === 0;

  return (
    <div className="ftree-dir">
      <button
        type="button"
        className={`ftree-row ftree-row-dir ${open ? "is-open" : ""}`}
        style={{ paddingLeft: indent }}
        onClick={() => setOpen((o) => !o)}
        disabled={!hasChildren && !display.truncated}
      >
        <span className="ftree-chevron" aria-hidden>
          {hasChildren || display.truncated ? (open ? "▾" : "▸") : ""}
        </span>
        <span className="ftree-name">{compressed.label}</span>
        {display.error && <span className="ftree-meta ftree-err">{display.error}</span>}
        {display.truncated && <span className="ftree-meta">…</span>}
        {empty && <span className="ftree-meta">empty</span>}
      </button>
      {open && hasChildren && (
        <div className="ftree-children">
          {display.children!.map((child, i) => (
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

// Lightweight extension-driven glyph. Pure visual hint — keeps
// punctuation neutral so the tree reads as code, not emoji-soup.
function FileGlyph({ name }: { name: string }) {
  const ext = useMemo(() => {
    const i = name.lastIndexOf(".");
    return i <= 0 ? "" : name.slice(i + 1).toLowerCase();
  }, [name]);
  const cls =
    ext === "py"
      ? "ftree-glyph-py"
      : ["ts", "tsx", "js", "jsx"].includes(ext)
        ? "ftree-glyph-ts"
        : ["json", "toml", "yaml", "yml", "ini", "cfg", "env"].includes(ext)
          ? "ftree-glyph-cfg"
          : ["md", "rst", "txt"].includes(ext)
            ? "ftree-glyph-doc"
            : "ftree-glyph-default";
  return <span className={`ftree-glyph ${cls}`} aria-hidden />;
}
