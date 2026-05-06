import { memo } from "react";
import { FileText, X } from "lucide-react";

// Tab strip above the file viewer. Tabs reflect file_manager's open files
// (snapshot-derived). Closing a tab calls file_manager.close on the agent
// side; the mutation flows back through the snapshot and the tab vanishes.

export interface EditorTabItem {
  key: string;       // absolute path (file) or `note:<id>` (note)
  kind: "file" | "note";
  label: string;     // for files this is the path; we basename it for display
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
    <div
      role="tablist"
      aria-label="Editor tabs"
      className="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border bg-card/40 px-1"
    >
      {items.map((it) => {
        const isActive = it.key === activeKey;
        const display = it.kind === "file" ? basename(it.label, cwd) : it.label;
        return (
          <div
            key={it.key}
            role="tab"
            aria-selected={isActive}
            className={`group flex h-7 shrink-0 items-center gap-1 rounded-md pl-1.5 pr-0.5 text-xs ${
              isActive
                ? "bg-secondary text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            <button
              type="button"
              onClick={() => onActivate(it.key)}
              title={it.label}
              className="flex h-full items-center gap-1 outline-none"
            >
              <FileText className="size-3 opacity-70" />
              <span className="max-w-[14ch] truncate">{display}</span>
              {it.modified && (
                <span aria-label="Modified" className="text-amber-400">
                  ●
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onClose(it.key);
              }}
              title="Close tab"
              aria-label={`Close tab ${it.label}`}
              className="flex size-4 items-center justify-center rounded opacity-0 group-hover:opacity-100 hover:bg-background/60"
            >
              <X className="size-3" />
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
    return abs.slice(cwd.length + 1).split("/").pop() ?? abs;
  }
  const slash = abs.lastIndexOf("/");
  return slash === -1 ? abs : abs.slice(slash + 1);
}
