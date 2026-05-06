// Tab strip above the file viewer — IDE-style. Each open file gets a tab;
// click to activate, × to close. Tabs scroll horizontally if they overflow.
//
// Tabs reflect the file_manager scaffold's open files (snapshot-derived).
// Closing a tab calls file_manager.close on the agent side; that mutation
// flows back through the snapshot and the tab disappears.

import { memo } from "react";

// Editor tab can be a file (path-keyed) or a note (id-keyed). Single
// strip handles both; the `kind` lets us pick the right icon and label
// derivation. The `key` field is whatever string activates the tab —
// for files that's the absolute path, for notes that's `note:<id>`.
export interface EditorTabItem {
  kind: "file" | "note";
  key: string;
  // Display label. For files, App passes the path and we basename it;
  // for notes, App passes a derived title (first line, capped).
  label: string;
  modified?: boolean;
}

interface Props {
  items: EditorTabItem[];
  activeKey: string | null;
  onActivate: (key: string) => void;
  onClose: (key: string) => void;
  cwd?: string | null;
}

function EditorTabsImpl({ items, activeKey, onActivate, onClose, cwd }: Props) {
  if (items.length === 0) return null;
  return (
    <div className="editor-tabs" role="tablist" aria-label="Editor tabs">
      {items.map((it) => {
        const isActive = it.key === activeKey;
        const display = it.kind === "file" ? basename(it.label, cwd) : it.label;
        const icon = it.kind === "file" ? "▤" : "📝";
        const closeTitle =
          it.kind === "file"
            ? "Close tab (file stays in agent context)"
            : "Close tab (note stays in agent context)";
        return (
          <div
            key={it.key}
            className={`editor-tab editor-tab-${it.kind} ${isActive ? "is-active" : ""}`}
            role="tab"
            aria-selected={isActive}
          >
            <button
              type="button"
              className="editor-tab-label"
              onClick={() => onActivate(it.key)}
              title={it.label}
            >
              <span className="editor-tab-icon" aria-hidden>{icon}</span>
              <span className="editor-tab-name">{display}</span>
              {it.modified && <span className="editor-tab-mod" aria-label="Modified">●</span>}
            </button>
            <button
              type="button"
              className="editor-tab-close"
              onClick={(e) => {
                e.stopPropagation();
                onClose(it.key);
              }}
              title={closeTitle}
              aria-label={`Close tab ${it.label}`}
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
