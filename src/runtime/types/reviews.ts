import type { CommentAttachment, CommentEntry, CommentThread } from "./comments";

export type ReviewRect = [number, number, number, number];

export interface ReviewAnchor {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  key?: string | null;
  quote?: string | null;
}

export interface ReviewTextEdit {
  key: string;
  page: number;
  before: string;
  after: string;
  anchor: ReviewAnchor;
}

export type ReviewVersionKind =
  | "initial"
  | "manual"
  | "ai_accepted"
  | "auto_before_send"
  | "restore"
  | "return";

export type ReviewSuggestionKind =
  | "text_replace"
  | "text_insert"
  | "highlight"
  | "whiteout"
  | "form_value"
  | "note"
  | "pdf_patch";

export type ReviewSuggestionStatus = "pending" | "accepted" | "rejected";

export interface ReviewSuggestionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ReviewSuggestion {
  id: string;
  path: string;
  thread_id: string | null;
  author: string;
  summary: string;
  base_hash: string;
  kind: ReviewSuggestionKind;
  page: number;
  rect: ReviewSuggestionRect | null;
  before_text: string;
  after_text: string;
  anchor_key: string;
  payload: Record<string, unknown>;
  status: ReviewSuggestionStatus;
  created_at: number;
  updated_at: number;
}

export interface ReviewVersion {
  number: number;
  hash: string;
  source_hash: string;
  author: string;
  created_at: number;
  edits: ReviewTextEdit[];
  texts: Record<string, string>;
  kind?: ReviewVersionKind;
  summary?: string;
  merged_count?: number;
  updated_at?: number | null;
}

export interface ReviewMark {
  number: number;
  thread: CommentThread;
  entries: CommentEntry[];
  version: number;
  page: number;
  rect: ReviewRect;
  key: string | null;
  quote: string | null;
  kept_version: number | null;
  addressed_version: number | null;
  sent: boolean;
  /** An answer to this was not taken because the file had changed. It can be sent again with today's version. */
  resend?: boolean;
  working: boolean;
  agent: string | null;
}

export interface ReviewFile {
  path: string;
  project_id: string | null;
  versions: ReviewVersion[];
  marks: ReviewMark[];
  suggestions: ReviewSuggestion[];
  conflict_suggestion_ids?: string[];
  sidecar_error: string | null;
  /** Which file this is, where the store names files. Given back with a write, it keeps the write to this file. */
  file_id?: string;
  /** A copy beside the file from before, by its hash. It stays until the person replaces it. */
  former_copy?: string | null;
  created_thread_id: string | null;
}

export interface ReviewNoteInput {
  path: string;
  version: number;
  page: number;
  rect: ReviewRect;
  key?: string;
  quote?: string;
  body: string;
  attachments?: CommentAttachment[];
  project_id?: string;
  /** The `file_id` of the review that the person looks at. */
  file_id?: string;
}

export interface ReviewMarkPageRebind {
  threadId: string;
  page: number;
  key: string | null;
}

export interface ReviewRecordSaveInput {
  path: string;
  file_id?: string;
  author?: string;
  summary?: string;
  kind?: ReviewVersionKind;
  mergeWindowSec?: number;
  expectedSha256?: string;
  acceptedSuggestionIds?: string[];
  markRebinds?: readonly ReviewMarkPageRebind[];
}

export interface ReviewSuggestionCreateInput {
  path: string;
  threadId?: string | null;
  author: string;
  summary?: string;
  kind: ReviewSuggestionKind;
  page: number;
  rect?: ReviewSuggestionRect | null;
  beforeText?: string;
  afterText?: string;
  anchorKey?: string;
  payload?: Record<string, unknown>;
  baseHash?: string;
}

export interface ReviewSuggestionSetStatusInput {
  path: string;
  suggestionId: string;
  status: ReviewSuggestionStatus;
}

export interface ReviewRestoreVersionResult {
  path: string;
  version: number;
  hash: string;
  data_url: string;
  size_bytes?: number;
  blob_path?: string | null;
}

/** C47 R: a design run read through `comments.design_run_read` (validated by the backend). */
export interface DesignRunRead {
  root: string;
  manifest: import("@/ui/features/mockups/designRun/designRunModel").DesignRunManifest;
  /** Why the newest generation was refused, when an older valid one is shown. */
  warning?: string | null;
  /** The board the opened file is, when a link named a file inside the run. */
  board?: { revision: string; screen: string; state: string; viewport: string } | null;
  /** A run file the link named that no board uses. */
  missing?: string | null;
  /** Board entries that cannot be shown, with the reason (plan 7.2). */
  broken?: Record<string, string>;
  /** The revision a branch created. */
  created?: string | null;
  /**
   * derived at read time from a plain mock-up folder (no design-run.json). Its boards are the
   * folder's own pages, approvals stay on each file, and nothing (branch, scope) writes to the folder.
   */
  derived?: boolean;
}

export interface FileReviewRuntime {
  open(path: string): Promise<ReviewFile>;
  /** The person opens this path anew: from now on it may mean another file than before. */
  reopen?(path: string): void;
  /** The design run a manifest, run folder or file inside it belongs to (C47 R). */
  run(path: string): Promise<DesignRunRead>;
  /** The immutable approval scope of one revision; written only when approving (C47 R6). */
  runScope(input: { path: string; revision: string; write: boolean }): Promise<{
    path: string; sourceHash: string; label: string; revision: string; boards: number; written: boolean;
  }>;
  /** Branch a fresh direction from one exact revision (C47 R4). */
  branchRun(input: { path: string; fromRevision: string; name: string; expectedGeneration: number }): Promise<DesignRunRead>;
  /** One version's own bytes as they were kept, and their hash, whatever the file holds now. */
  content(path: string, version: number): Promise<{ data_url: string; source_hash?: string | null }>;
  note(input: ReviewNoteInput): Promise<ReviewFile>;
  edit(input: {
    path: string;
    version: number;
    edits: ReviewTextEdit[];
    file_id?: string;
  }): Promise<ReviewFile>;
  sendEntry(
    path: string,
    threadId: string,
    version?: number,
    entryId?: string,
  ): Promise<CommentEntry>;
  keep(path: string, threadId: string, version: number): Promise<ReviewFile>;
  remove(path: string, threadId: string): Promise<ReviewFile>;
  /** Puts today's copy in the place of the one from before. Only when the person asked for it. */
  replaceCopy?(path: string, formerCopy: string): Promise<ReviewFile>;
  recordSave(input: ReviewRecordSaveInput): Promise<ReviewFile>;
  suggestionCreate(input: ReviewSuggestionCreateInput): Promise<ReviewFile>;
  suggestionSetStatus(
    input: ReviewSuggestionSetStatusInput,
  ): Promise<ReviewFile>;
  restoreVersion(
    path: string,
    version: number,
  ): Promise<ReviewRestoreVersionResult>;
}
