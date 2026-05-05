// FileManager — Codex-shape file explorer. Single integrated tree
// view with filter input at top; clicking a file reads it (=> mounts
// into agent context) and routes to the editor tab.

import { useMemo, useState, type ReactNode } from "react";
import type { FileBlock, FileManagerState, FileTreeNode } from "../../lib/types";
import { FileTree } from "./FileTree";
import type { InvokeFn } from "./index";

interface Props {
  summary: string;
  state: FileManagerState;
  onInvoke?: InvokeFn;
  onOpenInEditor?: (path: string) => void;
}

type FileScope = "all" | "open" | "changed";

export function FileManagerPanel({ summary, state, onInvoke, onOpenInEditor }: Props) {
  const cwd = state.active_directory || state.working_dir || "";
  const files = state.files || {};
  const fileEntries = Object.entries(files);
  const tree = state.tree;
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [scope, setScope] = useState<FileScope>("all");
  const [activePath, setActivePath] = useState<string | null>(null);

  const openPaths = useMemo(() => {
    return new Set(
      Object.values(files)
        .map((b) => b?.path)
        .filter((p): p is string => !!p),
    );
  }, [files]);

  const treeStats = useMemo(() => countTree(tree), [tree]);
  const changedCount = useMemo(() => countChanged(tree), [tree]);
  const totalTokens = useMemo(() => {
    return Object.values(files).reduce((acc, b) => acc + (b?.tokens ?? 0), 0);
  }, [files]);

  // Apply search + scope recursively. A folder stays visible if any
  // descendant remains, giving the review-style "only relevant tree"
  // behavior instead of dumping flat search results.
  const filteredTree = useMemo(() => {
    if (!tree) return tree;
    const needle = filter.trim().toLowerCase();
    if (!needle && scope === "all") return tree;
    return filterTree(tree, needle, scope, openPaths);
  }, [tree, filter, scope, openPaths]);

  const openFile = async (path: string) => {
    if (!onInvoke || busyPath) return;
    setActivePath(path);
    setBusyPath(path);
    try {
      await onInvoke("file_manager", "read", { path });
      onOpenInEditor?.(path);
    } finally {
      setBusyPath(null);
    }
  };

  const closeFile = async (path: string) => {
    if (!onInvoke) return;
    await onInvoke("file_manager", "close", { path });
  };

  const handleFileClick = async (path: string) => {
    setActivePath(path);
    if (openPaths.has(path)) {
      onOpenInEditor?.(path);
      return;
    }
    await openFile(path);
  };

  return (
    <div className="file-explorer">
      <div className="file-manager-head">
        <div className="file-manager-title-row">
          <span className="file-manager-title">Files</span>
          <span className="file-manager-summary" title={summary}>
            {summary || `${treeStats.files} files`}
          </span>
        </div>
        <div className="file-manager-cwd mono" title={cwd || "No working directory"}>
          {cwd ? compactPath(cwd) : "No working directory"}
        </div>
      </div>

      <div className="file-manager-scope" role="tablist" aria-label="File manager scope">
        <ScopeButton id="all" active={scope} onPick={setScope}>
          All <span>{treeStats.files}</span>
        </ScopeButton>
        <ScopeButton id="open" active={scope} onPick={setScope}>
          Open <span>{fileEntries.length}</span>
        </ScopeButton>
        <ScopeButton id="changed" active={scope} onPick={setScope}>
          Changed <span>{changedCount}</span>
        </ScopeButton>
      </div>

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
        <div className="file-manager-section-head">
          <span>Project</span>
          <span>{treeStats.dirs} dirs · {treeStats.files} files</span>
        </div>
        {filteredTree ? (
          <FileTree
            root={filteredTree}
            onFileOpen={onInvoke ? (path) => void handleFileClick(path) : undefined}
            openPaths={openPaths}
            busyPath={busyPath}
            activePath={activePath}
            expandDepth={scope === "all" && !filter.trim() ? 2 : 6}
          />
        ) : (
          <div className="file-explorer-empty">
            {tree ? "No matching files" : "No tree available. Send a message to populate."}
          </div>
        )}
      </div>

      {fileEntries.length > 0 && (
        <div className="file-explorer-open">
          <div className="file-explorer-open-cap cap">
            <span>Agent Context</span>
            <span>{totalTokens} tok</span>
          </div>
          <ul className="file-explorer-open-list">
            {fileEntries.map(([key, block]) => {
              const path = block.path || key;
              return (
                <li key={key} className="file-explorer-open-row">
                  <button
                    type="button"
                    className="file-explorer-open-row-main"
                    onClick={() => {
                      setActivePath(path);
                      onOpenInEditor?.(path);
                    }}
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
          const max = state.max_file_tokens;
          if (max == null) return <span>· {totalTokens} tok</span>;
          const pct = max > 0 ? Math.round((totalTokens / max) * 100) : 0;
          const warn = pct >= 90 ? "is-warn" : pct >= 70 ? "is-warn-soft" : "";
          return (
            <span className={warn}>
              · {totalTokens}/{max} tok ({pct}%)
            </span>
          );
        })()}
      </div>
    </div>
  );
}

function ScopeButton({
  id,
  active,
  onPick,
  children,
}: {
  id: FileScope;
  active: FileScope;
  onPick: (id: FileScope) => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active === id}
      className={`file-manager-scope-btn ${active === id ? "is-active" : ""}`}
      onClick={() => onPick(id)}
    >
      {children}
    </button>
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

function compactPath(path: string): string {
  const home = "/home/";
  if (path.startsWith(home)) {
    const rest = path.slice(home.length);
    const slash = rest.indexOf("/");
    return slash === -1 ? "~" : `~/${rest.slice(slash + 1)}`;
  }
  return path;
}

function countTree(node?: FileTreeNode | null): { dirs: number; files: number } {
  if (!node) return { dirs: 0, files: 0 };
  if (!node.is_dir) return node.overflow ? { dirs: 0, files: 0 } : { dirs: 0, files: 1 };
  return (node.children || []).reduce(
    (acc, child) => {
      const c = countTree(child);
      acc.dirs += child.is_dir ? 1 : 0;
      acc.dirs += c.dirs;
      acc.files += c.files;
      return acc;
    },
    { dirs: 0, files: 0 },
  );
}

function countChanged(node?: FileTreeNode | null): number {
  if (!node) return 0;
  if (!node.is_dir) return node.vcs_status ? 1 : 0;
  return (node.children || []).reduce((acc, child) => acc + countChanged(child), 0);
}

// Pure recursive filter — keeps any node whose path substring matches
// the needle/scope, and any folder with at least one matching descendant.
function filterTree(
  node: FileTreeNode,
  needle: string,
  scope: FileScope,
  openPaths: Set<string>,
): FileTreeNode | null {
  if (!node.is_dir) {
    const hay = (node.path || node.name).toLowerCase();
    const matchesSearch = !needle || hay.includes(needle);
    const matchesScope =
      scope === "all" ||
      (scope === "open" && openPaths.has(node.path)) ||
      (scope === "changed" && !!node.vcs_status);
    return matchesSearch && matchesScope ? node : null;
  }
  const children = (node.children || [])
    .map((c) => filterTree(c, needle, scope, openPaths))
    .filter((c): c is FileTreeNode => c !== null);
  // Match the folder name itself OR keep the folder if it has matching
  // children.
  const folderMatches = !!needle && node.name.toLowerCase().includes(needle);
  if (children.length === 0 && !folderMatches) return null;
  return { ...node, children };
}
