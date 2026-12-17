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
}

export interface ReviewNoteDraftStore {
  get: () => ReviewNoteDraft | null;
  set: (draft: ReviewNoteDraft | null) => void;
}

/** Optional: a host that remounts the review layer (design run views) keeps note drafts here. */
export const ReviewNoteDraftContext = createContext<ReviewNoteDraftStore | null>(null);
