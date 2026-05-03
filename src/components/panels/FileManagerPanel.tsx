// FileManager — a real file manager. Click a file in the tree to open it
// (calls file_manager.read), close opened files via the × button, click an
// open file row to inline-preview its content.

import { useMemo, useState } from "react";
import type { FileBlock, FileManagerState } from "../../lib/types";
import { FileTree } from "./FileTree";
import type { InvokeFn } from "./index";

interface Props {
  summary: string;
  state: FileManagerState;
  onInvoke?: InvokeFn;
  // When provided, clicking a row in "Open files" routes the file to the
  // editor area as a tab instead of toggling local inline preview. The ×
  // (close) button still calls file_manager.close — that one removes the
  // file from agent context entirely.
  onOpenInEditor?: (path: string) => void;
}

export function FileManagerPanel({ state, onInvoke, onOpenInEditor }: Props) {
  const cwd = state.active_directory || state.working_dir || "—";
  const files = state.files || {};
  const fileEntries = Object.entries(files);
  const tree = state.tree;
  const [treeOpen, setTreeOpen] = useState(true);
  const [filesOpen, setFilesOpen] = useState(true);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [previewPath, setPreviewPath] = useState<string | null>(null);

  const treeEntries = tree?.children?.length ?? 0;

  const openPaths = useMemo(() => {
    return new Set(
      Object.values(files)
        .map((b) => b?.path)
        .filter((p): p is string => !!p),
    );
  }, [files]);

  const openFile = async (path: string) => {
    if (!onInvoke || busyPath) return;
    setBusyPath(path);
    try {
      await onInvoke("file_manager", "read", { path });
      // No setPreviewPath — App's handleScaffoldInvoke post-processes the
      // read and tabs the file in the editor. If we're in a context with
      // no editor (modal expand), the read still completes; user can use
      // the inline preview affordance below.
    } finally {
      setBusyPath(null);
    }
  };

  const closeFile = async (path: string) => {
    if (!onInvoke) return;
    if (previewPath === path) setPreviewPath(null);
    await onInvoke("file_manager", "close", { path });
  };

  return (
    <div className="files">
      <div className="files-bar" title={cwd}>
        <span className="files-bar-icon" aria-hidden>▤</span>
        <span className="files-bar-cwd">{cwd}</span>
      </div>

      {tree && (
        <Section
          title="Tree"
          meta={`${treeEntries} entr${treeEntries === 1 ? "y" : "ies"}`}
          open={treeOpen}
          onToggle={() => setTreeOpen((o) => !o)}
        >
          <FileTree
            root={tree}
            onFileOpen={onInvoke ? openFile : undefined}
            openPaths={openPaths}
            busyPath={busyPath}
          />
        </Section>
      )}

      <Section
        title="Open files"
        meta={`${fileEntries.length} loaded`}
        open={filesOpen}
        onToggle={() => setFilesOpen((o) => !o)}
      >
        {fileEntries.length === 0 ? (
          <div className="files-empty">No files opened. Click a file in the tree above.</div>
        ) : (
          <ul className="files-list">
            {fileEntries.map(([key, block]) => {
              const path = block.path || key;
              const isPreviewing = previewPath === path;
              const useEditor = !!onOpenInEditor;
              const handleClick = () => {
                if (useEditor) onOpenInEditor!(path);
                else setPreviewPath(isPreviewing ? null : path);
              };
              return (
                <li key={key} className="files-row-wrap">
                  <div className="files-row-line">
                    <button
                      type="button"
                      className={`files-row files-row-clickable ${
                        !useEditor && isPreviewing ? "is-active" : ""
                      }`}
                      onClick={handleClick}
                      title={
                        useEditor
                          ? `Open in editor — ${path}`
                          : path
                      }
                    >
                      <span className="files-row-icon" aria-hidden>
                        {useEditor ? "↗" : isPreviewing ? "▾" : "▸"}
                      </span>
                      <span className="files-row-path">{shortPath(path, cwd)}</span>
                      <span className="files-row-meta">
                        <FileMeta block={block} />
                      </span>
                    </button>
                    {onInvoke && (
                      <button
                        className="files-row-close"
                        onClick={(e) => {
                          e.stopPropagation();
                          closeFile(path);
                        }}
                        title="Remove from agent context (file_manager.close)"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                  {!useEditor && isPreviewing && block.content && (
                    <pre className="files-preview">{block.content}</pre>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      <div className="files-foot">
        <span>{fileEntries.length} open</span>
        {state.max_files_open != null && <span>· cap {state.max_files_open}</span>}
        {(() => {
          // Live token usage across all open FileBlocks vs. the configured
          // total budget. Same number the scaffold's token_capacity_warning
          // surfaces, so users can see "where they are" before they hit it.
          const total = Object.values(state.files || {}).reduce(
            (acc, b) => acc + (b?.tokens ?? 0),
            0,
          );
          const max = state.max_file_tokens;
          if (max == null) return <span>· {total} tok</span>;
          const pct = max > 0 ? Math.round((total / max) * 100) : 0;
          const warn = pct >= 90 ? "files-foot-warn" : pct >= 70 ? "files-foot-warn-soft" : "";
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
  const warnings = block.lint_results?.warnings?.length ?? 0;
  return (
    <>
      {block.lines != null && <span>{block.lines} L</span>}
      {block.tokens != null && <span>{block.tokens} tok</span>}
      {block.modified && <span className="files-row-mod">●</span>}
      {errors > 0 && <span className="files-row-err">{errors} err</span>}
      {warnings > 0 && <span className="files-row-warn">{warnings} warn</span>}
    </>
  );
}

function shortPath(abs: string, cwd: string): string {
  if (cwd && abs.startsWith(cwd + "/")) return abs.slice(cwd.length + 1);
  if (cwd && abs === cwd) return ".";
  return abs;
}

function Section({
  title,
  meta,
  open,
  onToggle,
  children,
}: {
  title: string;
  meta?: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="files-section">
      <button
        type="button"
        className="files-section-head"
        onClick={onToggle}
      >
        <span className="cap">{title}</span>
        <span className="files-section-meta">
          {meta && <span>{meta}</span>}
          <span>{open ? "−" : "+"}</span>
        </span>
      </button>
      {open && <div className="files-section-body">{children}</div>}
    </div>
  );
}
