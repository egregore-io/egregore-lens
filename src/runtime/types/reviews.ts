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

export interface ReviewVersion {
  number: number;
  hash: string;
  source_hash: string;
  author: string;
  created_at: number;
  edits: ReviewTextEdit[];
  texts: Record<string, string>;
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
  project_id?: string;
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
  sendEntry(path: string, threadId: string): Promise<CommentEntry>;
  keep(path: string, threadId: string, version: number): Promise<ReviewFile>;
  remove(path: string, threadId: string): Promise<ReviewFile>;
}
