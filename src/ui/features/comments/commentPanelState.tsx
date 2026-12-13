// Runtime- and subject-owned UI state for CommentThreads panels hosted inside
// collapsible rows or switchable inspectors (C40, T-572): preserves unsent
// drafts and selected thread UI state across
// unmount/remount (no recipient choice is kept: a comment goes to whom its own
// text mentions plus the owner, resolved at Send, Owner 12-10), and fences immediately when the
// runtime, comments port or subject changes so drafts never bleed into another
// owner.
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { lensRuntimeVisit, useLensRuntimeOptional } from "@/runtime";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { NO_DRAFTS, type CommentDrafts } from "./commentDrafts";

export type CommentPanelUiState = {
  drafts: CommentDrafts;
  replyThreads: Readonly<Record<string, string>>;
  composingNew: string | null;
};

export const INITIAL_COMMENT_UI_STATE: CommentPanelUiState = {
  drafts: NO_DRAFTS,
  replyThreads: {},
  composingNew: null,
};

export class CommentPanelUiSeat {
  private value: CommentPanelUiState = INITIAL_COMMENT_UI_STATE;
  private listeners = new Set<() => void>();

  snapshot = (): CommentPanelUiState => this.value;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  update(updater: (current: CommentPanelUiState) => CommentPanelUiState): void {
    const next = updater(this.value);
    if (Object.is(next, this.value)) return;
    this.value = next;
    for (const listener of this.listeners) listener();
  }
}

export type CommentPanelStateOwner = {
  runtime: ReturnType<typeof useLensRuntimeOptional>;
  visit: number;
  port: CommentsPort | null;
  seats: Map<string, CommentPanelUiSeat>;
};

const CommentPanelStateContext = createContext<CommentPanelStateOwner | null>(null);

export function useCommentPanelStateOwner(): CommentPanelStateOwner | null {
  return useContext(CommentPanelStateContext);
}

export function getCommentPanelUiSeat(owner: CommentPanelStateOwner, key: string): CommentPanelUiSeat {
  let seat = owner.seats.get(key);
  if (!seat) {
    seat = new CommentPanelUiSeat();
    owner.seats.set(key, seat);
  }
  return seat;
}

/**
 * Owns per-subject CommentThreads UI state above collapsible row / inspector
 * boundaries, bound to the current runtime visit and comments port.
 */
export function CommentPanelStateProvider({ children }: { children: ReactNode }) {
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisit();
  const port = useRuntimeCommentsPort();
  const owner = useMemo<CommentPanelStateOwner>(
    () => ({ runtime, visit, port, seats: new Map<string, CommentPanelUiSeat>() }),
    [runtime, visit, port],
  );
  return (
    <CommentPanelStateContext.Provider value={owner}>
      {children}
    </CommentPanelStateContext.Provider>
  );
}
