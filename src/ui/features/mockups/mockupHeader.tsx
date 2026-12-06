import { MessageSquare, ShieldCheck, Type } from "lucide-react";
import type { ReviewVersion } from "@/ui/features/explorer/review/reviewTypes";
import type { SurfaceHeaderDeclaration, SurfaceHeaderItem } from "@/ui/workbench/frame/surfaceHeader";

export type MockupDocument = Readonly<{ path: string; ticketId?: string }>;

export function mockupName(path: string): string {
  const file = path.split(/[\\/]/).pop() ?? path;
  return file.replace(/\.html?$/i, "");
}

export function mockupFolder(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 2]! : "";
}

export type MockupHeaderState = Readonly<{
  versions: readonly ReviewVersion[];
  version: number;
  openNotes: number;
  notesOpen: boolean;
  editingText: boolean;
  zoom: number;
  fitZoom: boolean;
  onVersionChange: (version: number) => void;
  onToggleEditText: () => void;
  onToggleNotes: () => void;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onZoomReset: () => void;
  onZoomFit: () => void;
}>;

export function MockupInfoCard({
  doc,
  versions,
  version,
}: {
  doc: MockupDocument;
  versions?: readonly ReviewVersion[];
  version?: number;
}) {
  return (
    <div className="mockups-info">
      <dl>
        <dt>File</dt>
        <dd title={doc.path}>{doc.path}</dd>
        <dt>Ticket</dt>
        <dd>{doc.ticketId ?? "None"}</dd>
        {versions && versions.length > 0 ? (
          <>
            <dt>Versions</dt>
            <dd>
              {versions
                .map((v) => (versions.length > 1 && v.number === version ? `v${v.number} (current)` : `v${v.number}`))
                .join(" · ")}
            </dd>
          </>
        ) : null}
      </dl>
      <p className="mockups-info-served">
        <ShieldCheck aria-hidden size={13} />
        Served by Lens · sandboxed, no network
      </p>
    </div>
  );
}

export function mockupHeaderDeclaration(doc: MockupDocument, state: MockupHeaderState | null): SurfaceHeaderDeclaration {
  const items: SurfaceHeaderItem[] = [];
  if (state) {
    if (state.versions.length > 1) {
      items.push({
        id: "versions",
        kind: "item",
        label: "Version",
        fold: 2,
        options: state.versions.map((v) => ({
          id: "v" + v.number,
          label: "v" + v.number,
          selected: v.number === state.version,
          onSelect: () => state.onVersionChange(v.number),
        })),
      });
    } else if (state.versions.length === 1) {
      items.push({
        id: "version",
        kind: "item",
        label: "v" + state.version,
        display: "text",
        fold: 2,
      });
    }
    items.push({
      id: "edit-text",
      kind: "tool",
      label: "Edit text",
      icon: <Type size={14} aria-hidden="true" />,
      pressed: state.editingText,
      fold: 2,
      onSelect: state.onToggleEditText,
    });
    items.push({
      id: "notes",
      kind: "tool",
      label: "Notes",
      icon: <MessageSquare size={14} aria-hidden="true" />,
      ...(state.openNotes > 0 ? { state: String(state.openNotes) } : {}),
      pressed: state.notesOpen,
      onSelect: state.onToggleNotes,
    });
  }
  return {
    identity: {
      title: mockupName(doc.path),
      crumb: mockupFolder(doc.path),
      card: <MockupInfoCard doc={doc} versions={state?.versions} version={state?.version} />,
    },
    ...(items.length > 0 ? { items } : {}),
  };
}
