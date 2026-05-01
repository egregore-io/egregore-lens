// Tab strip above the file viewer — IDE-style. Each open file gets a tab;
// click to activate, × to close. Tabs scroll horizontally if they overflow.
//
// Tabs reflect the file_manager scaffold's open files (snapshot-derived).
// Closing a tab calls file_manager.close on the agent side; that mutation
// flows back through the snapshot and the tab disappears.

import { memo } from "react";

interface FileTab {
  path: string;
  modified?: boolean;
}

interface Props {
  files: FileTab[];
  activePath: string | null;
  onActivate: (path: string) => void;
  onClose: (path: string) => void;
  cwd?: string | null;
}

function EditorTabsImpl({ files, activePath, onActivate, onClose, cwd }: Props) {
  if (files.length === 0) return null;
  return (
    <div className="editor-tabs" role="tablist" aria-label="Open files">
      {files.map((f) => {
        const isActive = f.path === activePath;
        return (
          <div
            key={f.path}
            className={`editor-tab ${isActive ? "is-active" : ""}`}
            role="tab"
            aria-selected={isActive}
          >
            <button
              type="button"
              className="editor-tab-label"
              onClick={() => onActivate(f.path)}
              title={f.path}
            >
              <span className="editor-tab-icon" aria-hidden>▤</span>
              <span className="editor-tab-name">{basename(f.path, cwd)}</span>
              {f.modified && <span className="editor-tab-mod" aria-label="Modified">●</span>}
            </button>
            <button
              type="button"
              className="editor-tab-close"
              onClick={(e) => {
                e.stopPropagation();
                onClose(f.path);
              }}
              title="Close tab (file stays in agent context)"
              aria-label={`Close tab ${f.path}`}
            >
              ✕
            </button>
          </div>
        );
      })}
    </div>
  );
}

export const EditorTabs = memo(EditorTabsImpl);

function basename(abs: string, cwd?: string | null): string {
  if (cwd && abs.startsWith(cwd + "/")) {
    const rel = abs.slice(cwd.length + 1);
    // For deeply nested files, keep enough context — last segment plus parent if short.
    const parts = rel.split("/");
    if (parts.length === 1) return parts[0];
    const last = parts[parts.length - 1];
    return last;
  }
  const slash = abs.lastIndexOf("/");
  return slash === -1 ? abs : abs.slice(slash + 1);
}
