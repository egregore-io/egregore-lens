import type { ReactNode } from "react";
import type { CommentMentionControl } from "@/ui/features/comments/CommentMentions";

export interface ReviewAnchor {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  key?: string;
  quote?: string;
}

export interface ReviewTextEdit {
  key: string;
  page: number;
  before: string;
  after: string;
  anchor: ReviewAnchor;
}

export interface ReviewEntry {
  author: string;
  authorType?: "user" | "agent";
  body: string;
  time: string;
}

export interface ReviewNote {
  id: string;
  number: number;
  version: number;
  anchor: ReviewAnchor;
  entries: ReviewEntry[];
  resolved: boolean;
  state: "unsent" | "sent" | "working" | "ready";
  addressedVersion?: number;
  outdated?: boolean;
  agent?: string;
  sendable?: boolean;
}

export interface ReviewVersion {
  number: number;
  author: string;
}

export interface ReviewCanvasRenderProps {
  tool: "note" | "edit";
  zoom: number;
  version?: number;
  canEditText?: boolean;
  notes: ReviewNote[];
  activeNoteId: string | null;
  draftAnchor: ReviewAnchor | null;
  onAnchor: (anchor: ReviewAnchor) => void;
  onOpenNote: (id: string) => void;
  jumpTo: { id: string; serial: number } | null;
  onPageCount: (count: number) => void;
  pendingEdits: ReviewTextEdit[];
  onTextEdit: (edit: ReviewTextEdit, baseVersion?: number) => void;
  onTextEditActive?: (active: boolean) => void;
  card: ReactNode;
  cardMinimized?: boolean;
}

export interface ReviewSendOptions {
  includeScreenshot: boolean;
}

export interface ReviewLayerProps {
  fileName: string;
  kind: "pdf" | "image" | "html";
  versions: ReviewVersion[];
  version: number;
  notes: ReviewNote[];
  tool?: "note" | "edit";
  onToolChange?: (tool: "note" | "edit") => void;
  toolInactive?: boolean;
  recipientLabel?: string;
  recipientPicker?: ReactNode;
  onEditingVersion?: (version: number | null) => void;
  onActiveNoteChange?: (id: string | null) => void;
  deliveryDisabledReason?: string;
  hideToolbar?: boolean;
  zoom?: number;
  onZoomChange?: (zoom: number) => void;
  notesLayout?: "rail" | "floating";
  notesOpen?: boolean;
  onNotesOpenChange?: (open: boolean) => void;
  hideFloatingCardWhenNotesOpen?: boolean;
  mentions?: CommentMentionControl | null;
  mentionHint?: string;
  renderCanvas: (props: ReviewCanvasRenderProps) => ReactNode;
  onVersionChange: (version: number) => void;
  onCreateNote: (anchor: ReviewAnchor, body: string) => Promise<string>;
  onReply: (id: string, body: string) => Promise<void>;
  onResolve: (id: string, resolved: boolean) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onKeep: (id: string) => Promise<void>;
  /** T-1128: offer an opt-in "Include screenshot" toggle beside Send; off by default. */
  screenshotOption?: boolean;
  onSend: (ids: string[], options?: ReviewSendOptions) => Promise<void>;
  onSaveEdits: (edits: ReviewTextEdit[]) => Promise<void>;
}
