import { createContext } from "react";
import type { ReviewTextEdit } from "./reviewTypes";

export interface ReviewTextDraft {
  token: number;
  baseVersion: number;
  edits: ReviewTextEdit[];
}

export interface ReviewFileDraftStore {
  get: () => ReviewTextDraft | null;
  set: (draft: ReviewTextDraft | null) => void;
  settle: (token: number) => void;
  subscribe: (listener: () => void) => () => void;
}

export const ReviewFileDraftContext =
  createContext<ReviewFileDraftStore | null>(null);

/** An unsent note being written: its pick and the text typed so far (C47 R: kept across view switches). */
export interface ReviewNoteDraft {
  draft: { anchor: import("./reviewTypes").ReviewAnchor; version: number } | null;
  composerTexts: Record<string, string>;
  /** New notes that were begun and left. They wait here until the person goes on with them or discards them. */
  left?: readonly ReviewNoteLeft[];
}

/** A new note that was begun and left: its place, its words, and the version it was placed on. */
export type ReviewNoteLeft = {
  readonly anchor: import("./reviewTypes").ReviewAnchor;
  readonly words: string;
  readonly version?: number;
};

export interface ReviewNoteDraftStore {
  get: () => ReviewNoteDraft | null;
  set: (draft: ReviewNoteDraft | null) => void;
  /** What was written before a restart came in after the layer was shown, together with what is written now. */
  onRestored?: (listener: (restored: ReviewNoteDraft) => void) => () => void;
}

/** Optional: a host that remounts the review layer (design run views) keeps note drafts here. */
export const ReviewNoteDraftContext = createContext<ReviewNoteDraftStore | null>(null);
