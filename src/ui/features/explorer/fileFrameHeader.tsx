// The file viewer's INDIVIDUAL header (docs/contracts/surface-frame.md;
// surface header v2): path crumb and file name as identity; the saved state
// while editing, Find, placement, and optional seated actions. The file pane
// itself keeps the labeled Read | Edit switch.
import type { ReactNode } from "react";
import { Copy, Download, ExternalLink, FileText, LayoutTemplate, Search } from "lucide-react";
import type { SurfaceHeaderDeclaration, SurfaceHeaderOption } from "@/ui/workbench/frame/surfaceHeader";

export function fileFrameDeclaration({
  path,
  editing,
  dirty,
  findAvailable,
  ownerControl,
  unifiedEditor = false,
  placementOptions,
  onCopyPath,
  onFind,
  onExportPdf,
  onOpenDefault,
  onOpenInMockups,
}: {
  path: string;
  editing: boolean;
  dirty: boolean;
  findAvailable: boolean;
  /** Optional one-click File Owner chip + popover control (T-660). */
  ownerControl?: ReactNode;
  /** Include a dirty indicator for unified editors (e.g. PDF). */
  unifiedEditor?: boolean;
  /** Preview placement options kept in ⋯ (v23 B-179). */
  placementOptions?: readonly SurfaceHeaderOption[];
  /** Copy the active file's absolute path (kept in ⋯). */
  onCopyPath?: (() => void) | null;
  onFind: () => void;
  /** Present when a seated file editor registers an Export PDF handler. */
  onExportPdf?: (() => void) | null;
  /** Open the file in the default external application (kept in ⋯). */
  onOpenDefault?: (() => void) | null;
  /** Present for HTML files: show the file in the Mock-ups pane (C47). */
  onOpenInMockups?: (() => void) | null;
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
      ...(editing || (unifiedEditor && dirty)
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
      ...(onOpenInMockups
        ? [{
            id: "open-mockups",
            label: "Open in Mock-ups",
            kind: "tool" as const,
            fold: 2,
            icon: <LayoutTemplate aria-hidden="true" />,
            onSelect: onOpenInMockups,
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
    ],
    link: path,
  };
}
