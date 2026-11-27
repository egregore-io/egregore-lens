import { createContext } from "react";
import type { ReviewTextEdit } from "./reviewTypes";

export interface ReviewTextDraft {
  baseVersion: number;
  edits: ReviewTextEdit[];
}

export interface ReviewFileDraftStore {
  get: () => ReviewTextDraft | null;
  set: (draft: ReviewTextDraft | null) => void;
}

export const ReviewFileDraftContext =
  createContext<ReviewFileDraftStore | null>(null);
