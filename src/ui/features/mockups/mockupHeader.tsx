import type { ReactNode } from "react";
import { Columns2, LayoutGrid, MessageSquare, ShieldCheck, Type } from "lucide-react";
import type { ReviewVersion } from "@/ui/features/explorer/review/reviewTypes";
import type { SurfaceHeaderDeclaration, SurfaceHeaderItem } from "@/ui/workbench/frame/surfaceHeader";

export type MockupDocument = Readonly<{ path: string; ticketId?: string; sourceAgent?: string }>;

export function mockupName(path: string): string {
  const file = path.split(/[\\/]/).pop() ?? path;
  return file.replace(/\.html?$/i, "");
}

export function mockupFolder(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 2]! : "";
}

export type MockupHeaderVersionOption = Readonly<{
  id: string;
  label: string;
  selected: boolean;
  onSelect: () => void;
}>;

export type MockupHeaderState = Readonly<{
  versions: readonly ReviewVersion[];
  version: number;
  versionLabel?: string;
  sourceHash?: string;
  versionOptions?: readonly MockupHeaderVersionOption[];
  openNotes: number;
  notesOpen: boolean;
  editingText: boolean;
  canvasMode?: "look" | "note";
  canCompare?: boolean;
  comparing?: boolean;
  zoom: number;
  fitZoom: boolean;
  /** The file owner chip: who the notes go to, changeable in place. */
  ownerControl?: ReactNode;
  /** the file owner's name, which leads a reply sent from a design run's docked note. */
  ownerLabel?: string;
  /** who is editing (edits.json `saved_by`, the message's first word). */
  operatorName?: string;
  /** send one message to the file owner (Nexus DM, as a note's Send); resolves with the owner's name. */
  sendToOwner?: (text: string, key: string) => Promise<string>;
  onVersionChange: (version: number) => void;
  onSelectLook?: () => void;
  onSelectNote?: () => void;
  onToggleCompare?: () => void;
  onToggleEditText: () => void;
  onToggleNotes: () => void;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onZoomReset: () => void;
  onZoomFit: () => void;
}>;

export type MockupHeaderOptions = Readonly<{
  listOpen?: boolean;
  onToggleList?: () => void;
  switcher?: ReactNode;
  approval?: ReactNode;
  /** The linked ticket's chip: the ticket Approve records on. */
  ticket?: ReactNode;
  ticketLabel?: string;
  approvalSummary?: string;
  /** Omit the inline Notes toggle when the workbench right drawer hosts Notes. */
  hideNotesButton?: boolean;
}>;

export function MockupInfoCard({
  doc,
  versions,
  version,
  versionOptions,
  ticketLabel,
  approvalSummary,
}: {
  doc: MockupDocument;
  versions?: readonly ReviewVersion[];
  version?: number;
  versionOptions?: readonly MockupHeaderVersionOption[];
  ticketLabel?: string;
  approvalSummary?: string;
}) {
  const versionSummary =
    versionOptions && versionOptions.length > 1
      ? versionOptions.map((o) => (o.selected ? `${o.label} (current)` : o.label)).join(" · ")
      : versions && versions.length > 0
        ? versions
            .map((v) => (versions.length > 1 && v.number === version ? `v${v.number} (current)` : `v${v.number}`))
            .join(" · ")
        : null;
  return (
    <div className="mockups-info">
      <dl>
        <dt>File</dt>
        <dd title={doc.path}>{doc.path}</dd>
        <dt>Ticket</dt>
        <dd>{ticketLabel ?? doc.ticketId ?? "None"}</dd>
        {approvalSummary ? (
          <>
            <dt>Status</dt>
            <dd>{approvalSummary}</dd>
          </>
        ) : null}
        {versionSummary ? (
          <>
            <dt>Versions</dt>
            <dd>{versionSummary}</dd>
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

export function mockupListHeaderDeclaration(options: {
  projectName?: string;
  hasOpenDoc: boolean;
  onToggleList: () => void;
}): SurfaceHeaderDeclaration {
  return {
    identity: {
      leading: (
        <button
          aria-label={options.hasOpenDoc ? "Back to mock-up" : "All mock-ups"}
          aria-pressed
          className="lens-surface-frame-item-button mockups-list-toggle"
          disabled={!options.hasOpenDoc}
          onClick={options.onToggleList}
          title={options.hasOpenDoc ? "Back to mock-up" : "All mock-ups"}
          type="button"
        >
          <LayoutGrid aria-hidden="true" size={14} />
        </button>
      ),
      title: "Mock-ups",
      ...(options.projectName ? { crumb: options.projectName } : {}),
    },
  };
}

export function mockupHeaderDeclaration(
  doc: MockupDocument,
  state: MockupHeaderState | null,
  options?: MockupHeaderOptions,
): SurfaceHeaderDeclaration {
  const items: SurfaceHeaderItem[] = [];
  if (options?.switcher !== undefined) {
    items.push({
      id: "switch-mockup",
      kind: "item",
      label: "Switch mock-up",
      content: options.switcher,
    });
  }
  if (state) {
    if (state.versionOptions && state.versionOptions.length > 1) {
      items.push({
        id: "versions",
        kind: "item",
        label: "Version",
        fold: 2,
        options: state.versionOptions,
      });
    } else if (state.versions.length > 1) {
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
    if (state.canvasMode && state.onSelectLook && state.onSelectNote) {
      items.push({
        id: "canvas-tool",
        fold: 2,
        kind: "tool",
        label: "Canvas tool",
        options: [
          {
            id: "look",
            label: "Look",
            selected: !state.comparing && state.canvasMode === "look",
            onSelect: state.onSelectLook,
          },
          {
            id: "note",
            label: "Note",
            selected: !state.comparing && !state.editingText && state.canvasMode === "note",
            onSelect: state.onSelectNote,
          },
        ],
      });
    }
    if (state.canCompare && state.onToggleCompare) {
      items.push({
        id: "compare",
        kind: "tool",
        label: "Compare",
        icon: <Columns2 size={14} aria-hidden="true" />,
        pressed: Boolean(state.comparing),
        fold: 1,
        onSelect: state.onToggleCompare,
      });
    }
    items.push({
      id: "edit-text",
      kind: "tool",
      label: "Edit text",
      icon: <Type size={14} aria-hidden="true" />,
      pressed: state.comparing ? false : state.editingText,
      fold: 2,
      onSelect: state.onToggleEditText,
    });
    if (!options?.hideNotesButton) {
      items.push({
        id: "notes",
        kind: "tool",
        label: "Notes",
        icon: <MessageSquare size={14} aria-hidden="true" />,
        ...(state.openNotes > 0 ? { state: String(state.openNotes) } : {}),
        pressed: state.comparing ? false : state.notesOpen,
        onSelect: state.onToggleNotes,
      });
    }
  }
  if (state?.ownerControl) {
    items.push({
      id: "owner",
      kind: "item",
      label: "Owner",
      content: state.ownerControl,
    });
  }
  if (options?.ticket !== undefined) {
    items.push({
      id: "ticket",
      kind: "item",
      label: "Ticket",
      content: options.ticket,
    });
  }
  if (options?.approval !== undefined) {
    items.push({
      id: "approve",
      kind: "tool",
      label: "Approve",
      content: options.approval,
    });
  }
  return {
    link: doc.path,
    identity: {
      ...(options?.onToggleList
        ? {
            leading: (
              <button
                aria-label="All mock-ups"
                aria-pressed={Boolean(options.listOpen)}
                className="lens-surface-frame-item-button mockups-list-toggle"
                onClick={options.onToggleList}
                title="All mock-ups"
                type="button"
              >
                <LayoutGrid aria-hidden="true" size={14} />
              </button>
            ),
          }
        : {}),
      title: mockupName(doc.path),
      crumb: mockupFolder(doc.path),
      card: (
        <MockupInfoCard
          approvalSummary={options?.approvalSummary}
          doc={doc}
          ticketLabel={options?.ticketLabel}
          version={state?.version}
          versionOptions={state?.versionOptions}
          versions={state?.versions}
        />
      ),
    },
    ...(items.length > 0 ? { items } : {}),
  };
}
