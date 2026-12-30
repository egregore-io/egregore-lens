import type { ReactNode } from "react";
import type { AttachmentRef } from "@/ports/attachments/AttachmentStore";
import type { CommentEntryView } from "@/ports/comments/CommentsPort";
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
  /** The comment as it is stored, for the discussion that draws it. */
  comment: CommentEntryView;
}

export interface ReviewNote {
  id: string;
  number: number;
  /** The project of its discussion. */
  projectId?: string | null;
  version: number;
  anchor: ReviewAnchor;
  entries: ReviewEntry[];
  resolved: boolean;
  closedAt?: number | null;
  /** Its saved comments that nobody has, by entry. */
  unsent?: readonly string[];
  state: "unsent" | "sent" | "working" | "ready";
  addressedVersion?: number;
  outdated?: boolean;
  /** The agent's file was not taken because the file had changed. The note can go out again. */
  resend?: boolean;
  agent?: string;
  sendable?: boolean;
  /**
   * Who the note's newest sent comment went to, as stored (the recipients Nexus accepted, in
   * the order sent: owner first): the same "Sent to" data the comment threads show.
   */
  sentTo?: readonly ReviewSentTo[];
}

/** One recipient a review note was sent to (a "Sent to" chip). */
export interface ReviewSentTo {
  label: string;
  seed: string;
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
  /** Guest measurements for the displayed version only; never persisted. */
  onMissingNotes?: (ids: string[]) => void;
  /** True when the active draft's anchor element is absent on the displayed version. */
  onDraftMissing?: (missing: boolean) => void;
  jumpTo: { id: string; serial: number } | null;
  onPageCount: (count: number) => void;
  pendingEdits: ReviewTextEdit[];
  onTextEdit: (edit: ReviewTextEdit, baseVersion?: number) => void;
  onTextEditActive?: (active: boolean) => void;
  card: ReactNode;
  cardMinimized?: boolean;
}

/**
 * What a comment box hands back with Save. no review send carries a
 * screenshot; the box camera is dormant (no surface offers it) until is redone.
 */
export interface ReviewSendOptions {
  includeScreenshot: boolean;
}

/**
 * What one Send did, per recipient, in Nexus's own words. Nothing is retried.
 */
export interface ReviewSendReport {
  /** Agents Nexus accepted a note for, once each, in send order. */
  sent: string[];
  /** Agents Nexus did not accept a note for, with Nexus's error text. */
  failed: { label: string; error: string }[];
  /** Names that were not sent to and why (not a live agent, owner not reachable, no recipient). */
  notices: string[];
  /** The comments that nobody took, by entry. */
  untaken?: string[];
}

/** slice 1: one recipient chip on the Send island and the note of each waiting comment it gets. */
export interface ReviewSendRoute {
  /** The recipient's link id. */
  key: string;
  label: string;
  /** Avatar seed. */
  seed: string;
  noteIds: string[];
}

/** The review's own tools, for a host that draws them itself. */
export type ReviewTools = Readonly<{
  kind: "pdf" | "image" | "html";
  tool: "note" | "edit" | null;
  choose: (tool: "note" | "edit") => void;
  zoom: number;
  zoomTo: (zoom: number) => void;
  versions: readonly ReviewVersion[];
  version: number;
  show: (version: number) => void;
  /** Size and version stay as they are now. */
  busy: boolean;
}>;

export interface ReviewLayerProps {
  /** Draws the tools in place of the toolbar. */
  renderTools?: (tools: ReviewTools) => ReactNode;
  /** Open one note from outside the layer (a design run's Notes panel); a new serial re-opens it. */
  openNoteRequest?: { id: string; serial: number } | null;
  fileName: string;
  /** The file by its place, where its name may not be the only one. */
  draftPlace?: string;
  kind: "pdf" | "image" | "html";
  versions: ReviewVersion[];
  version: number;
  notes: ReviewNote[];
  tool?: "note" | "edit";
  onToolChange?: (tool: "note" | "edit") => void;
  toolInactive?: boolean;
  recipientLabel?: string;
  /** slice 1: who each waiting note goes to (the Send island's chips). */
  sendRoutes?: ReviewSendRoute[];
  peerWarning?: string;
  onEditingVersion?: (version: number | null) => void;
  onActiveNoteChange?: (id: string | null) => void;
  deliveryDisabledReason?: string;
  hideToolbar?: boolean;
  zoom?: number;
  onZoomChange?: (zoom: number) => void;
  notesLayout?: "rail" | "floating";
  mockupDock?: "desktop" | "phone";
  notesOperator?: string;
  notesOpen?: boolean;
  onNotesOpenChange?: (open: boolean) => void;
  hideFloatingCardWhenNotesOpen?: boolean;
  /** Portal the notes rail into the workbench whole-screen right drawer. */
  notesInWholeScreenDrawer?: boolean;
  mentions?: CommentMentionControl | null;
  mentionHint?: string;
  renderCanvas: (props: ReviewCanvasRenderProps) => ReactNode;
  onVersionChange: (version: number) => void;
  /** slice 1: Save stores the note (or reply) and never sends it. */
  onCreateNote: (anchor: ReviewAnchor, body: string, files: readonly AttachmentRef[]) => Promise<string>;
  onReply: (id: string, body: string, files: readonly AttachmentRef[]) => Promise<void>;
  onResolve: (id: string, resolved: boolean) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onKeep: (id: string) => Promise<void>;
  /** Sends a note that went out before once more, with today's version. */
  onSendAgain?: (id: string) => Promise<void>;
  /**
   * Send every waiting comment of these notes (`ids`) to its owner plus the agents it mentions,
   * resolved at the click; the report says per recipient what Nexus answered.
   */
  onSend: (ids: string[]) => Promise<ReviewSendReport | void>;
  onSaveEdits: (edits: ReviewTextEdit[]) => Promise<void>;
}
