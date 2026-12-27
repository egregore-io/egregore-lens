// Runtime- and subject-owned UI state for CommentThreads panels hosted inside
// collapsible rows or switchable inspectors (C40): preserves unsent
// drafts and selected thread UI state across
// unmount/remount (no recipient choice is kept: a comment goes to whom its own
// text mentions plus the owner, resolved at Send), and fences immediately when the
// runtime, comments port or subject changes so drafts never bleed into another
// owner.
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { lensRuntimeVisit, useLensRuntimeOptional } from "@/runtime";
import type { CommentEntryView, CommentsPort } from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type { AttachmentRef } from "@/ports/attachments/AttachmentStore";
import { unsentShelf } from "@/lib/unsentText";
import { NO_DRAFTS, NO_FILES, readCommentDraft, type CommentDraftFiles, type CommentDrafts } from "./commentDrafts";
import type { FileCommentPlace } from "./fileComments";

export type CommentPanelUiState = {
  drafts: CommentDrafts;
  files: CommentDraftFiles;
  replyThreads: Readonly<Record<string, string>>;
  composingNew: string | null;
  /** The one message that each draft answers. It is part of what was being written. */
  answering: Readonly<Record<string, CommentEntryView>>;
  /** Keep the same ID for a retry of this draft, including which message it answers. */
  saving: Readonly<Record<string, { body: string; files?: readonly AttachmentRef[]; parent?: string; requestId: string }>>;
};

export const INITIAL_COMMENT_UI_STATE: CommentPanelUiState = {
  drafts: NO_DRAFTS,
  files: NO_FILES,
  replyThreads: {},
  composingNew: null,
  answering: {},
  saving: {},
};

export class CommentPanelUiSeat {
  /** Where in a file each part (`scope`) of these threads is, to come back to a draft. */
  readonly places = new Map<string, FileCommentPlace>();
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
  /** The seats outlive every panel (`kept`), also for a panel that is handed this same port. */
  kept: boolean;
};

type KeptComments = { state: CommentPanelUiState; places: ReadonlyArray<readonly [string, FileCommentPlace]> };
/** Comments being written, each with the message it answers, on this computer until they are sent or cleared.
 * They are never sent from here. */
const written = unsentShelf<KeptComments>("comment:");

/** Nothing written is dropped: two texts for one place, from now and from before, stand there one after the other. */
function together(now: CommentDrafts, before: CommentDrafts): CommentDrafts {
  const drafts = { ...before, ...now };
  for (const key of Object.keys(before)) {
    const [first, second] = [readCommentDraft(now, key), readCommentDraft(before, key)];
    if (first && second && first !== second) drafts[key] = `${first}\n\n${second}`;
  }
  return drafts;
}

/** A seat whose text outlives Lens itself. */
function lastingSeat(key: string): CommentPanelUiSeat {
  const seat = new CommentPanelUiSeat();
  written.restore(key, ({ state, places }) => {
    for (const [scope, place] of places) if (!seat.places.has(scope)) seat.places.set(scope, place);
    seat.update((now) => ({
      drafts: together(now.drafts, state.drafts),
      files: { ...state.files, ...now.files },
      replyThreads: { ...state.replyThreads, ...now.replyThreads },
      answering: { ...state.answering, ...now.answering },
      saving: { ...state.saving, ...now.saving },
      composingNew: now.composingNew ?? state.composingNew,
    }));
  });
  let { drafts, files, answering, saving } = seat.snapshot();
  seat.subscribe(() => {
    const state = seat.snapshot();
    if (state.drafts === drafts && state.files === files && state.answering === answering && state.saving === saving) return;
    ({ drafts, files, answering, saving } = state);
    const keys = [...new Set([...Object.keys(drafts), ...Object.keys(files)])];
    written.keep(key, keys.length ? {
      state, places: [...seat.places].filter(([scope]) => keys.some((draft) => draft.includes(`#${scope}\u0000`))),
    } : null);
  });
  return seat;
}

const keptSeats = new WeakMap<CommentsPort, Map<string, CommentPanelUiSeat>>();
function keptSeatsOf(port: CommentsPort): Map<string, CommentPanelUiSeat> {
  let seats = keptSeats.get(port);
  if (!seats) keptSeats.set(port, seats = new Map());
  return seats;
}

/** What is written about one subject and outlives its panel, under this comments owner. */
export function keptCommentSeat(port: CommentsPort, identity: string): CommentPanelUiSeat {
  return seatIn(keptSeatsOf(port), identity, true);
}

function seatIn(seats: Map<string, CommentPanelUiSeat>, key: string, lasting: boolean): CommentPanelUiSeat {
  let seat = seats.get(key);
  if (!seat) seats.set(key, seat = lasting ? lastingSeat(key) : new CommentPanelUiSeat());
  return seat;
}

const CommentPanelStateContext = createContext<CommentPanelStateOwner | null>(null);

export function useCommentPanelStateOwner(): CommentPanelStateOwner | null {
  return useContext(CommentPanelStateContext);
}

export function getCommentPanelUiSeat(owner: CommentPanelStateOwner, key: string): CommentPanelUiSeat {
  return seatIn(owner.seats, key, owner.kept);
}

/**
 * Owns per-subject CommentThreads UI state above collapsible row / inspector
 * boundaries, bound to the current runtime visit and comments port. `kept`:
 * for as long as that port, not only while this provider is mounted.
 */
export function CommentPanelStateProvider({ children, kept = false }: { children: ReactNode; kept?: boolean }) {
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisit();
  const port = useRuntimeCommentsPort();
  const owner = useMemo<CommentPanelStateOwner>(
    () => ({ runtime, visit, port, kept, seats: kept && port ? keptSeatsOf(port) : new Map<string, CommentPanelUiSeat>() }),
    [kept, runtime, visit, port],
  );
  return (
    <CommentPanelStateContext.Provider value={owner}>
      {children}
    </CommentPanelStateContext.Provider>
  );
}
