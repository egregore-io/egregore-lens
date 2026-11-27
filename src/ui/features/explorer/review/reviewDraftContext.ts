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
