// The file viewer's INDIVIDUAL header (docs/contracts/surface-frame.md;
// surface header v2): path crumb and file name as identity; the saved state
// while editing, Find and the Read | Edit switch as its items.
import { Eye, FileText, Pencil, Search } from "lucide-react";
import type { SurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";

export function fileFrameDeclaration({
  path,
  editing,
  dirty,
  busy,
  findAvailable,
  editDisabledReason,
  onFind,
  onRead,
  onEdit,
}: {
  path: string;
  editing: boolean;
  dirty: boolean;
  busy: boolean;
  findAvailable: boolean;
  /** Why Edit cannot open now; null when it can. */
  editDisabledReason: string | null;
  onFind: () => void;
  onRead: () => void;
  onEdit: () => void;
}): SurfaceHeaderDeclaration {
  const segments = path.split(/[\\/]/).filter(Boolean);
  const name = segments.pop() ?? path;
  return {
    identity: {
      mark: <FileText aria-hidden="true" />,
      title: name,
      ...(segments.length ? { crumb: segments.slice(-3).join(" / ") } : {}),
    },
    items: [
      ...(editing
        ? [{
            id: "saved",
            label: dirty ? "edited" : "saved",
            tone: dirty ? ("warning" as const) : ("neutral" as const),
            icon: <span className="file-frame-saved-dot" aria-hidden="true" />,
          }]
        : []),
      {
        id: "find",
        label: "Find",
        kind: "tool" as const,
        display: "icon" as const,
        fold: 3,
        icon: <Search aria-hidden="true" />,
        disabled: findAvailable ? null : "Find works in the source view",
        onSelect: onFind,
      },
      {
        id: "mode",
        label: "File mode",
        kind: "tool" as const,
        options: [
          { id: "read", label: "Read", icon: <Eye aria-hidden="true" />, selected: !editing,
            disabled: editing && busy ? "Saving…" : null, onSelect: onRead },
          { id: "edit", label: "Edit", icon: <Pencil aria-hidden="true" />, selected: editing,
            disabled: !editing ? editDisabledReason : null, onSelect: onEdit },
        ],
      },
    ],
    link: path,
  };
}
