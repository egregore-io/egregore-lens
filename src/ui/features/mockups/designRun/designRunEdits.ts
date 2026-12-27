// 5.3: Edit text, Undo and Redo in a design run. Every step is an ordinary review edit
// (comments.review_edit) on the board's file, so it becomes a new review version and the source
// HTML is never rewritten. Undo saves the inverse edit; nothing is deleted from history.
import { shownFile } from "@/ui/features/explorer/review/shownFile";
import type { ReviewAnchor, ReviewTextEdit } from "@/ui/features/explorer/review/reviewTypes";
import type { DesignRunSelection } from "./designRunModel";

export type TextChange = {
  path: string;
  key: string;
  anchor: ReviewAnchor;
  /** The text before and after this step. */
  from: string;
  to: string;
  /** Where the edit was made: undo and redo return the reviewer to it (changeText). */
  at: DesignRunSelection;
};

export type EditHistory = { undo: TextChange[]; redo: TextChange[] };

export const emptyHistory: EditHistory = { undo: [], redo: [] };

/** The review edit that applies a change forwards, or backwards for Undo. */
export function editFor(change: TextChange, back: boolean): ReviewTextEdit {
  return {
    key: change.key,
    page: change.anchor.page,
    before: back ? change.to : change.from,
    after: back ? change.from : change.to,
    anchor: change.anchor,
  };
}

export function recordChange(history: EditHistory, change: TextChange): EditHistory {
  return { undo: [...history.undo, change], redo: [] };
}

export function takeUndo(history: EditHistory): { change: TextChange; history: EditHistory } | null {
  const change = history.undo.at(-1);
  return change ? { change, history: { undo: history.undo.slice(0, -1), redo: [...history.redo, change] } } : null;
}

export function takeRedo(history: EditHistory): { change: TextChange; history: EditHistory } | null {
  const change = history.redo.at(-1);
  return change ? { change, history: { undo: [...history.undo, change], redo: history.redo.slice(0, -1) } } : null;
}

type EditApi = {
  open(path: string): Promise<{ versions: { number: number }[]; file_id?: string }>;
  edit(input: { path: string; version: number; edits: ReviewTextEdit[]; file_id?: string }): Promise<unknown>;
};

/** Save one step on the board's newest review version. */
export async function saveChange(api: EditApi, change: TextChange, back: boolean): Promise<void> {
  const file = await api.open(change.path);
  const version = file.versions.at(-1)?.number;
  if (!version) throw new Error("This board has no review version yet.");
  await api.edit({ path: change.path, ...shownFile(file), version, edits: [editFor(change, back)] });
}
