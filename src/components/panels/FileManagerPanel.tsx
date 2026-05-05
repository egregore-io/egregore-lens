// FileManager — Codex-shape file explorer. Single integrated tree
// view with filter input at top; clicking a file reads it (=> mounts
// into agent context) and routes to the editor tab.

import { useMemo, useState } from "react";
import type { FileBlock, FileManagerState, FileTreeNode } from "../../lib/types";
import { FileTree } from "./FileTree";
import type { InvokeFn } from "./index";

interface Props {
  summary: string;
  state: FileManagerState;
  onInvoke?: InvokeFn;
  onOpenInEditor?: (path: string) => void;
}

export function FileManagerPanel({ state, onInvoke, onOpenInEditor }: Props) {
  const cwd = state.active_directory || state.working_dir || "";
  const files = state.files || {};
  const fileEntries = Object.entries(files);
  const tree = state.tree;
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [filter, setFilter] = useState("");

  const openPaths = useMemo(() => {
    return new Set(
      Object.values(files)
        .map((b) => b?.path)
        .filter((p): p is string => !!p),
    );
  }, [files]);

  // Apply the filter recursively. A folder stays in the tree if any
  // descendant matches; matching files are kept verbatim. Empty
  // filter passes everything through.
  const filteredTree = useMemo(() => {
    if (!tree) return tree;
    const needle = filter.trim().toLowerCase();
    if (!needle) return tree;
    return filterTree(tree, needle);
  }, [tree, filter]);

  const openFile = async (path: string) => {
    if (!onInvoke || busyPath) return;
    setBusyPath(path);
    try {
      await onInvoke("file_manager", "read", { path });
    } finally {
      setBusyPath(null);
    }
  };

  const closeFile = async (path: string) => {
    if (!onInvoke) return;
    await onInvoke("file_manager", "close", { path });
  };

  const handleFileClick = (path: string) => {
    if (onOpenInEditor) onOpenInEditor(path);
    else void openFile(path);
  };

  return (
    <div className="file-explorer">
      <div className="file-explorer-search">
        <span className="file-explorer-search-icon" aria-hidden>
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          >
            <circle cx="7" cy="7" r="4" />
            <path d="M10 10l3 3" />
          </svg>
        </span>
        <input
          type="text"
          className="file-explorer-search-input"
          placeholder="Filter files…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter files"
        />
      </div>

      <div className="file-explorer-body">
        {filteredTree ? (
          <FileTree
            root={filteredTree}
            onFileOpen={onInvoke ? handleFileClick : undefined}
            openPaths={openPaths}
            busyPath={busyPath}
          />
        ) : (
          <div className="file-explorer-empty">
            No tree available. Send a message to populate.
          </div>
        )}
      </div>

      {fileEntries.length > 0 && (
        <div className="file-explorer-open">
          <div className="file-explorer-open-cap cap">Open in agent</div>
          <ul className="file-explorer-open-list">
            {fileEntries.map(([key, block]) => {
              const path = block.path || key;
              return (
                <li key={key} className="file-explorer-open-row">
                  <button
                    type="button"
                    className="file-explorer-open-row-main"
                    onClick={() => onOpenInEditor?.(path)}
                    title={path}
                  >
                    <span className="file-explorer-open-row-name">
                      {shortPath(path, cwd)}
                    </span>
                    <FileMeta block={block} />
                  </button>
                  {onInvoke && (
                    <button
                      className="file-explorer-open-row-close"
                      onClick={(e) => {
                        e.stopPropagation();
                        void closeFile(path);
                      }}
                      title="Remove from agent context"
                      aria-label="Remove from agent context"
                    >
                      ✕
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className="file-explorer-foot">
        <span>{fileEntries.length} open</span>
        {state.max_files_open != null && <span>· cap {state.max_files_open}</span>}
        {(() => {
          const total = Object.values(state.files || {}).reduce(
            (acc, b) => acc + (b?.tokens ?? 0),
            0,
          );
          const max = state.max_file_tokens;
          if (max == null) return <span>· {total} tok</span>;
          const pct = max > 0 ? Math.round((total / max) * 100) : 0;
          const warn = pct >= 90 ? "is-warn" : pct >= 70 ? "is-warn-soft" : "";
          return (
            <span className={warn}>
              · {total}/{max} tok ({pct}%)
            </span>
          );
        })()}
      </div>
    </div>
  );
}

function FileMeta({ block }: { block: FileBlock }) {
  const errors = block.lint_results?.errors?.length ?? 0;
  return (
    <span className="file-explorer-open-row-meta">
      {block.tokens != null && <span>{block.tokens} tok</span>}
      {block.modified && <span className="is-mod">●</span>}
      {errors > 0 && <span className="is-err">{errors}</span>}
    </span>
  );
}

function shortPath(abs: string, cwd: string): string {
  if (cwd && abs.startsWith(cwd + "/")) return abs.slice(cwd.length + 1);
  if (cwd && abs === cwd) return ".";
  return abs;
}

// Pure recursive filter — keeps any node whose path substring matches
// the needle, and any folder with at least one matching descendant.
function filterTree(node: FileTreeNode, needle: string): FileTreeNode | null {
  if (!node.is_dir) {
    const hay = (node.path || node.name).toLowerCase();
    return hay.includes(needle) ? node : null;
  }
  const children = (node.children || [])
    .map((c) => filterTree(c, needle))
    .filter((c): c is FileTreeNode => c !== null);
  // Match the folder name itself OR keep the folder if it has matching
  // children.
  const folderMatches = node.name.toLowerCase().includes(needle);
  if (children.length === 0 && !folderMatches) return null;
  return { ...node, children };
}
