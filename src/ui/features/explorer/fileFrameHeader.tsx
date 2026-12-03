// The file viewer's INDIVIDUAL header (docs/contracts/surface-frame.md;
// surface header v2): path crumb and file name as identity; the saved state
// while editing, Find, placement, optional seated actions, and the Read | Edit
// switch as its items.
import type { ReactNode } from "react";
import { Copy, Download, ExternalLink, Eye, FileText, Pencil, Search } from "lucide-react";
import type { SurfaceHeaderDeclaration, SurfaceHeaderOption } from "@/ui/workbench/frame/surfaceHeader";

export function fileFrameDeclaration({
  path,
  editing,
  dirty,
  busy,
  findAvailable,
  editDisabledReason,
  ownerControl,
  hideModeSwitch = false,
  placementOptions,
  onCopyPath,
  onFind,
  onRead,
  onEdit,
  onExportPdf,
  onOpenDefault,
}: {
  path: string;
  editing: boolean;
  dirty: boolean;
  busy: boolean;
  findAvailable: boolean;
  /** Why Edit cannot open now; null when it can. */
  editDisabledReason: string | null;
  /** Optional one-click File Owner chip + popover control (T-660). */
  ownerControl?: ReactNode;
  /** True for unified single-surface editors (e.g. PDF) with no Read/Edit wall. */
  hideModeSwitch?: boolean;
  /** Preview placement options kept in ⋯ (v23 B-179). */
  placementOptions?: readonly SurfaceHeaderOption[];
  /** Copy the active file's absolute path (kept in ⋯). */
  onCopyPath?: (() => void) | null;
  onFind: () => void;
  onRead: () => void;
  onEdit: () => void;
  /** Present when a seated file editor registers an Export PDF handler. */
  onExportPdf?: (() => void) | null;
  /** Open the file in the default external application (kept in ⋯). */
  onOpenDefault?: (() => void) | null;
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
      ...(editing || (hideModeSwitch && dirty)
        ? [{
            id: "saved",
            label: dirty ? "edited" : "saved",
            tone: dirty ? ("warning" as const) : ("neutral" as const),
            icon: <span className="file-frame-saved-dot" aria-hidden="true" />,
          }]
        : []),
      ...(ownerControl
        ? [{
            id: "owner",
            label: "File owner",
            kind: "tool" as const,
            fold: 1,
            content: ownerControl,
          }]
        : []),
      ...(placementOptions && placementOptions.length > 0
        ? [{
            id: "placement",
            label: "Preview placement",
            kind: "tool" as const,
            fold: "always" as const,
            options: placementOptions,
          }]
        : []),
      ...(onCopyPath
        ? [{
            id: "copy-path",
            label: "Copy path",
            kind: "tool" as const,
            fold: "always" as const,
            icon: <Copy aria-hidden="true" />,
            onSelect: onCopyPath,
          }]
        : []),
      ...(onExportPdf
        ? [{
            id: "export-pdf",
            label: "Export PDF",
            kind: "tool" as const,
            fold: 2,
            icon: <Download aria-hidden="true" />,
            onSelect: onExportPdf,
          }]
        : []),
      ...(onOpenDefault
        ? [{
            id: "open-default",
            label: "Open externally",
            kind: "tool" as const,
            fold: "always" as const,
            icon: <ExternalLink aria-hidden="true" />,
            onSelect: onOpenDefault,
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
      ...(!hideModeSwitch
        ? [{
            id: "mode",
            label: "File mode",
            kind: "tool" as const,
            options: [
              { id: "read", label: "Read", icon: <Eye aria-hidden="true" />, selected: !editing,
                disabled: editing && busy ? "Saving…" : null, onSelect: onRead },
              { id: "edit", label: "Edit", icon: <Pencil aria-hidden="true" />, selected: editing,
                disabled: !editing ? editDisabledReason : null, onSelect: onEdit },
            ],
          }]
        : []),
    ],
    link: path,
  };
}
