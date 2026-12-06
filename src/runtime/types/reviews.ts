import type { CommentEntry, CommentThread } from "./comments";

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
  author?: { id: string; label: string };
  project_id?: string;
}

export interface ReviewRecordSaveInput {
  path: string;
  author?: string;
  summary?: string;
  kind?: ReviewVersionKind;
  mergeWindowSec?: number;
  expectedSha256?: string;
  acceptedSuggestionIds?: string[];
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

export interface FileReviewRuntime {
  open(path: string): Promise<ReviewFile>;
  content(path: string, version: number): Promise<{ data_url: string }>;
  note(input: ReviewNoteInput): Promise<ReviewFile>;
  edit(input: {
    path: string;
    version: number;
    edits: ReviewTextEdit[];
  }): Promise<ReviewFile>;
  sendEntry(
    path: string,
    threadId: string,
    version?: number,
  ): Promise<CommentEntry>;
  keep(path: string, threadId: string, version: number): Promise<ReviewFile>;
  remove(path: string, threadId: string): Promise<ReviewFile>;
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
