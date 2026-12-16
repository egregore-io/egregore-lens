// One subject's comment threads, through the comments port (C40).
//
// State belongs to one owner: a controller for one port and one subject
// identity (`kind|key`). A port or subject change starts a new controller.
// Every operation is bound to the controller that started it, from its first
// port call to its last continuation: it never re-reads the current port,
// subject or controller after an await, so nothing it does can reach a
// replacement. Its answers are applied only while that controller is current;
// an answer for a cursor the list has moved past, or after a newer request
// for the same list, is dropped. Refreshes are single-flight with one trailing read, follow the
// port's change events for this subject, and never apply a read that started
// before a local write landed. Every port call is contained: a rejection or a
// synchronous throw becomes an inline error, never an exception in the host.
//
// Store-unavailable latch: a `store_unavailable` refusal of ANY operation
// latches the owner that started it, even when that read was superseded (a
// refusal is evidence about the store; only stale content is dropped). While
// latched the owner starts no write and no older page (checked here, not
// only in the UI, and again right before a chained dispatch such as a new
// thread's first comment); writes already dispatched keep their actual
// result; nothing is retried or polled. Reads that replace the list
// (initial, change events) still run. Only a full read that started after
// the latest refusal and whose page is then adopted for the same current
// owner opens it: the published state and the dispatch latch open together,
// and a page that cannot be applied leaves both closed.
//
// Sending to agents (T-981, Owner 2026-12-10: "this is just supposed to be a
// parser: check how many are mentioned, send them all in nexus") is one step
// after the save, under the same click: at that moment the owner and every
// @mention are resolved from the host's CURRENT delivery
// (`resolveCommentRecipients`) and the saved comment goes through
// `sendComment`: one ordinary Nexus send per recipient, with Nexus's own
// answer recorded and kept per comment for its row. Nothing is retried,
// frozen, admitted or retargeted here; delivery is Nexus's job.
import { useCallback, useEffect, useReducer, useRef } from "react";
import { reportRendererFailure } from "@/lib/rendererLog";
import { humanErrorMessage } from "@/lib/humanErrors";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import {
  CommentsPortError,
  type CommentCursor,
  type CommentEntryView,
  type CommentRecipientInput,
  type CommentRecipientView,
  type CommentReplierView,
  type CommentLastSentView,
  type CommentSubjectInput,
  type CommentThreadPageView,
  type CommentThreadView,
  type CommentThreadsPageView,
  type CommentsPort,
} from "@/ports/comments/CommentsPort";
import { resolveCommentRecipients, sendComment, type CommentSendOutcome } from "./sendComment";

export const THREAD_PAGE_SIZE = 10;
export const FILTERED_THREAD_PAGE_SIZE = 50;
export const ENTRY_PAGE_SIZE = 20;
export const OLDER_ENTRIES_PAGE_SIZE = 50;
/** Max concurrent recipient reads per panel (leaves headroom on the shared 96-slot bridge). */
const RECIPIENT_READ_CONCURRENCY = 4;
const PROBE_PAGE_SIZE = 50;
const MAX_PROBE_PAGES = 4;
const MAX_FILTERED_PAGES = 20;

/**
 * An operation's outcome for the UI. `code` keeps the typed reason when the
 * comment store was refused (never matched from the backend's words), so the
 * panel can show the outcome without announcing the same refusal twice.
 */
export type CommentNotice = { message: string; detail: string | null; code?: "store_unavailable" };

export type CommentThreadState = {
  thread: CommentThreadView;
  /** Oldest first. */
  entries: CommentEntryView[];
  olderEntries: CommentCursor;
  loadingOlder: boolean;
  /** The thread's active recipients (data shown on the thread; never who a comment goes to). */
  recipients: CommentRecipientView[];
  /** Removed recipient records (a port that reports them): an explicit removal keeps its record. */
  removedRecipients: CommentRecipientView[];
  /** Who replied on the thread, newest first: suggestions only, never recipients. */
  repliers: CommentReplierView[];
  recipientsLoaded: boolean;
  recipientsError: string | null;
  error: CommentNotice | null;
  busy: "append" | "close" | "reopen" | null;
  /** Comments being sent to agents right now: comment id → who it is going to. */
  sending: Readonly<Record<string, string>>;
  /**
   * What this panel's Send of a comment came to (comment id → one outcome per recipient, then
   * one per name it could not go to): Nexus's own answer, never retried. After a reload the
   * stored rows say the same (`entry.delivery`).
   */
  sendOutcomes: Readonly<Record<string, readonly CommentSendOutcome[]>>;
};

/**
 * A Send of a saved comment (T-981, Owner 12-10). Who it goes to is resolved when it is sent,
 * from the host's delivery at that moment: the owner (its exact id) then each agent the typed
 * text @mentions.
 */
export type CommentSendIntent = {
  /** The host's delivery, read AT SEND (a getter over the host's latest value, never a copy from typing). */
  delivery: () => CommentDelivery | null;
  /** What the person typed (before withOwnerLead), parsed for @mentions at Send. */
  typed: string;
  voiceContext?: import("./commentDrafts").CommentVoiceContext;
  /** Told the send's outcomes once the comment is saved and sent (or that nothing could be sent). */
  onSent?: (sent: Promise<CommentSendOutcome[]>) => void;
};

export type CommentPanelState = {
  identity: string;
  phase: "loading" | "ready";
  loadError: CommentNotice | null;
  /** Newest first. */
  threads: CommentThreadState[];
  olderThreads: CommentCursor;
  /**
   * For a filtered view (`threadFilter`): `false` only after a complete,
   * authoritative store probe past `olderThreads` proved no matching thread
   * remains; `true` or `null` otherwise.
   */
  hasOlderMatch: boolean | null;
  probingOlderMatch: boolean;
  loadingOlderThreads: boolean;
  /** No port, or the subject is gone (not found, deleted with its threads). */
  unavailable: boolean;
  /**
   * The comment store refused this owner (`store_unavailable`), with the
   * backend's reason: read-only until a fresh successful refresh.
   */
  storeUnavailable: { reason: string } | null;
  newThreadError: CommentNotice | null;
  openingThread: boolean;
  /** The agent of the newest accepted comment send (any thread): a suggestion only. */
  lastSent: CommentLastSentView | null;
  /**
   * The subject is done, dropped, decided or withdrawn (as of the last read):
   * why no discussion may start or reopen on it now.
   */
  subjectClosed: string | null;
};

export type CommentWriteResult =
  | { ok: true; threadId: string; entry: CommentEntryView | null }
  | { ok: false; threadId: string | null; error: CommentNotice };

type Controller = {
  identity: string;
  /** The port this owner reads and writes through, for its whole life. */
  port: CommentsPort;
  /** The subject (same identity; display hints may update). */
  subject: CommentSubjectInput;
  disposed: boolean;
  inFlight: boolean;
  again: boolean;
  /** The strongest recipient requirement asked for and not yet served. */
  pendingRecipients: "missing" | "all";
  /** A new thread is being started (open plus its first comment). */
  starting: boolean;
  /** Latched by a `store_unavailable` refusal of any of this owner's operations. */
  refused: boolean;
  /** Counts refusals, so a read knows whether one arrived after it started. */
  refusalSeq: number;
  localRevision: number;
  olderThreadsSeq: number;
  probeSeq: number;
  olderEntriesSeq: Map<string, number>;
  recipientsSeq: Map<string, number>;
  recipientQueue: string[];
  recipientQueued: Set<string>;
  recipientActive: number;
  /** Per thread: generation at which its recipient state became stale and needs re-reading when visible. */
  recipientsStaleGen: Map<string, number>;
  staleRecipients: Map<string, number>;
  /** Per thread: bumped by every recipient change announced, so only a read started after it applies. */
  memberGen: Map<string, number>;
};

export function subjectIdentity(port: CommentsPort | null, subject: CommentSubjectInput): string {
  if (!port) return `${subject.kind}|no-port`;
  try {
    return `${subject.kind}|${port.subjectKey(subject)}`;
  } catch {
    return `${subject.kind}|unknown`;
  }
}

function initialState(identity: string, port: CommentsPort | null): CommentPanelState {
  return {
    identity,
    phase: port ? "loading" : "ready",
    loadError: port
      ? null
      : { message: "Comments are not available in this window.", detail: null },
    threads: [],
    olderThreads: null,
    hasOlderMatch: null,
    probingOlderMatch: false,
    loadingOlderThreads: false,
    unavailable: !port,
    storeUnavailable: null,
    newThreadError: null,
    openingThread: false,
    lastSent: null,
    subjectClosed: null,
  };
}

/** What a write that was not dispatched because of the latch answers. */
const READ_ONLY: CommentNotice = {
  message: "Not saved: comments are read-only right now.",
  detail: null,
  code: "store_unavailable",
};

function isStoreRefusal(problem: CommentsPortError): boolean {
  return problem.code === "store_unavailable";
}

function freshThread(thread: CommentThreadView, page?: CommentThreadPageView): CommentThreadState {
  return {
    thread,
    entries: page?.entries ?? [],
    olderEntries: page?.olderEntries ?? null,
    loadingOlder: false,
    recipients: [],
    removedRecipients: [],
    repliers: [],
    recipientsLoaded: false,
    recipientsError: null,
    error: null,
    busy: null,
    sending: {},
    sendOutcomes: {},
  };
}

/**
 * Apply inline recipients/repliers carried on a thread page when no membership
 * change or membership write raced the read. Pure: caller commits seq/stale
 * bookkeeping only after the state update is adopted.
 */
function withInlineRecipients(
  controller: Controller,
  base: CommentThreadState,
  threadPage: CommentThreadPageView,
  mode: "panel" | "preview",
  startedMemberGen: ReadonlyMap<string, number>,
  force: boolean,
): { state: CommentThreadState; applied: boolean; satisfied: boolean } {
  if (
    mode === "preview" ||
    threadPage.recipients === undefined ||
    threadPage.repliers === undefined
  ) {
    return { state: base, applied: false, satisfied: false };
  }
  const threadId = threadPage.thread.id;
  const memberMoved = (controller.memberGen.get(threadId) ?? 0) !== (startedMemberGen.get(threadId) ?? 0);
  if (memberMoved) {
    return { state: base, applied: false, satisfied: false };
  }
  const needsUpdate = force || !base.recipientsLoaded || controller.staleRecipients.has(threadId);
  if (!needsUpdate) {
    return { state: base, applied: false, satisfied: true };
  }
  return {
    applied: true,
    satisfied: true,
    state: {
      ...base,
      recipients: threadPage.recipients.filter((recipient) => !recipient.removed),
      removedRecipients: threadPage.recipients.filter((recipient) => recipient.removed),
      repliers: threadPage.repliers,
      recipientsLoaded: true,
      recipientsError: null,
    },
  };
}

function commitInlineRecipients(
  controller: Controller,
  appliedIds: readonly string[],
  startedStaleGen: ReadonlyMap<string, number>,
): void {
  for (const threadId of appliedIds) {
    controller.recipientsSeq.set(threadId, (controller.recipientsSeq.get(threadId) ?? 0) + 1);
    if (controller.staleRecipients.get(threadId) === startedStaleGen.get(threadId)) {
      controller.staleRecipients.delete(threadId);
    }
  }
}

/**
 * What one click authorised, carried unchanged from that click through open,
 * append and send (Bravo 2026-11-24): its owner and refusal epoch. Nothing
 * re-reads the current boolean or starts a fresh epoch later.
 */
type Authority = {
  /** The click's owner is still current, in the same refusal epoch: what may send. */
  live: () => boolean;
  /**
   * No refusal since the click (even one followed by a recovery): what may
   * still SAVE the comment, on the port it was started on, after the panel
   * moved on (the person's text is kept; nothing is sent).
   */
  unrefused: () => boolean;
};

/** The click's owner and refusal epoch, taken BEFORE any await (a host's preflight check included). */
export type CommentClickAuthority = { readonly live: () => boolean; readonly unrefused: () => boolean; readonly token: object };

/** An operation whose owner or refusal epoch ended before its next step: it stops there. */
const STOPPED: CommentNotice = {
  message: "Not saved: comments became read-only or this panel moved on. Try again.",
  detail: null,
};

/** Why a saved comment was not handed to Nexus: the click's authority ended after the save. */
const STOPPED_WORDS = "comments became read-only or this panel moved on.";
const NOT_SENT_STOPPED = `Not sent: ${STOPPED_WORDS}`;

function without<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

export function sameRecipient(a: CommentRecipientInput, b: CommentRecipientInput): boolean {
  return (
    a.projectId === b.projectId && a.kind === b.kind && a.source === b.source && a.targetId === b.targetId
  );
}


/** What a refused thread open says (the first comment of a new thread). */
export function openFailureNotice(problem: CommentsPortError): CommentNotice {
  return notice(
    problem.code === "not_found" ? "Not saved: this subject no longer exists." : "Could not start a comment thread.",
    problem,
  );
}

/** What a refused append says. */
export function appendFailureNotice(problem: CommentsPortError): CommentNotice {
  const message =
    problem.code === "thread_closed"
      ? "Not saved: this comment thread is closed. Reopen it to add a comment."
      : problem.code === "not_found"
        ? "Not saved: this comment thread or its subject no longer exists."
        : "Not saved.";
  return notice(message, problem);
}

/** A port call that can never throw synchronously. */
export function contained<T>(run: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(run());
  } catch (error) {
    return Promise.reject(error);
  }
}

export function failure(error: unknown): CommentsPortError {
  if (error instanceof CommentsPortError) return error;
  const message = humanErrorMessage(error, "Something went wrong. Please try again.");
  return new CommentsPortError("failed", message);
}

function notice(message: string, error: CommentsPortError): CommentNotice {
  const detail = error.message || null;
  return isStoreRefusal(error) ? { message, detail, code: "store_unavailable" } : { message, detail };
}

/** Keep older comments already loaded when they join up with the refreshed page. */
function mergeEntries(
  previous: CommentThreadState | undefined,
  page: CommentThreadPageView,
): { entries: CommentEntryView[]; olderEntries: CommentCursor } {
  if (!previous || !previous.entries.length || !page.entries.length) {
    return { entries: page.entries, olderEntries: page.olderEntries };
  }
  const newest = previous.entries[previous.entries.length - 1].number;
  const refreshedOldest = page.entries[0].number;
  const older = previous.entries.filter((entry) => entry.number < refreshedOldest);
  if (!older.length || newest + 1 < refreshedOldest) {
    return { entries: page.entries, olderEntries: page.olderEntries };
  }
  return { entries: [...older, ...page.entries], olderEntries: previous.olderEntries };
}

function withEntry(state: CommentThreadState, entry: CommentEntryView): CommentThreadState {
  if (state.entries.some((candidate) => candidate.id === entry.id)) return state;
  const entries = [...state.entries, entry].sort((a, b) => a.number - b.number);
  return {
    ...state,
    entries,
    thread: { ...state.thread, entryCount: Math.max(state.thread.entryCount, entry.number) },
  };
}

export function useCommentThreads(
  port: CommentsPort | null,
  subject: CommentSubjectInput,
  mode: "panel" | "preview" = "panel",
  threadFilter?: (thread: CommentThreadView) => boolean,
) {
  const entryLimit = mode === "preview" ? 2 : ENTRY_PAGE_SIZE;
  const identity = subjectIdentity(port, subject);
  const storeRef = useRef<CommentPanelState>(initialState(identity, port));
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const controllerRef = useRef<Controller | null>(null);
  const filterRef = useRef(threadFilter);
  filterRef.current = threadFilter;
  // The same owner may get newer display hints; never another owner's subject.
  const owner = controllerRef.current;
  if (owner && !owner.disposed && owner.port === port && owner.identity === identity) {
    owner.subject = subject;
  }

  // Applies an update for the owner that is still current. True only when the
  // update itself was adopted (built without throwing, for that owner).
  const apply = useCallback(
    (controller: Controller, update: (state: CommentPanelState) => CommentPanelState): boolean => {
      if (controller.disposed || controllerRef.current !== controller) return false;
      if (storeRef.current.identity !== controller.identity) return false;
      let next: CommentPanelState;
      let adopted = true;
      try {
        next = update(storeRef.current);
      } catch (error) {
        // An answer the panel cannot read (a malformed page) is a load
        // error, not an exception in the host.
        console.warn("Comment threads could not apply an answer.", error);
        adopted = false;
        next = {
          ...storeRef.current,
          phase: "ready",
          loadError: notice("Comments could not be read.", failure(error)),
        };
      }
      if (next === storeRef.current) return adopted;
      storeRef.current = next;
      rerender();
      return adopted;
    },
    [],
  );

  // Latch the owner that started the refused operation (never the current
  // owner re-read): it stays latched until a fresh successful refresh.
  const latch = useCallback(
    (controller: Controller, problem: CommentsPortError) => {
      controller.refused = true;
      controller.refusalSeq += 1;
      reportRendererFailure(
        "comments.store.latched",
        "lens.comments.threads",
        `comment store latched after refusal (${problem.code})`,
        { level: "error", details: { code: problem.code, reason: problem.message, refusalSeq: controller.refusalSeq } },
      );
      apply(controller, (state) => ({
        ...state,
        phase: "ready",
        storeUnavailable: { reason: problem.message },
      }));
    },
    [apply],
  );

  const updateThread = useCallback(
    (
      controller: Controller,
      threadId: string,
      update: (thread: CommentThreadState) => CommentThreadState,
    ) => {
      apply(controller, (state) => {
        let changed = false;
        const threads = state.threads.map((thread) => {
          if (thread.thread.id !== threadId) return thread;
          const next = update(thread);
          if (next !== thread) changed = true;
          return next;
        });
        return changed ? { ...state, threads } : state;
      });
    },
    [apply],
  );

  const markRecipientsStale = useCallback(
    (controller: Controller, threadIds: readonly string[]) => {
      for (const id of threadIds) {
        const gen = (controller.recipientsStaleGen.get(id) ?? 0) + 1;
        controller.recipientsStaleGen.set(id, gen);
        controller.staleRecipients.set(id, gen);
      }
    },
    [],
  );

  // A recipient change announced from anywhere: the thread's recipient rows
  // (display data) are read again, and a read that started before it is not
  // applied. Synchronous, before any read is awaited.
  const bumpMembership = useCallback(
    (controller: Controller, threadIds: readonly string[] | "all") => {
      const ids = threadIds === "all" ? storeRef.current.threads.map((thread) => thread.thread.id) : threadIds;
      for (const id of ids) controller.memberGen.set(id, (controller.memberGen.get(id) ?? 0) + 1);
      markRecipientsStale(controller, ids);
    },
    [markRecipientsStale],
  );

  const pumpRecipients = useCallback(
    (controller: Controller) => {
      if (controller.disposed || controller.refused || mode === "preview") return;
      const current = controller.port;
      while (
        !controller.disposed &&
        !controller.refused &&
        controller.recipientActive < RECIPIENT_READ_CONCURRENCY &&
        controller.recipientQueue.length > 0
      ) {
        const threadId = controller.recipientQueue.shift()!;
        controller.recipientQueued.delete(threadId);
        const seq = (controller.recipientsSeq.get(threadId) ?? 0) + 1;
        controller.recipientsSeq.set(threadId, seq);
        // With the context read, removed records and repliers come in the same answer.
        const withRemovals = typeof current.listRecipientContext === "function";
        const read = withRemovals
          ? () => current.listRecipientContext!(threadId)
          : async () => ({ recipients: await current.listRecipients(threadId), repliers: [] as CommentReplierView[] });
        const startedAt = controller.memberGen.get(threadId) ?? 0;
        const staleAtStart = controller.staleRecipients.get(threadId);
        controller.recipientActive += 1;
        void contained(read)
          .then(
            ({ recipients, repliers }) => {
              if (controller.recipientsSeq.get(threadId) !== seq) return;
              const known = (controller.memberGen.get(threadId) ?? 0) === startedAt;
              if (known && controller.staleRecipients.get(threadId) === staleAtStart) {
                controller.staleRecipients.delete(threadId);
              }
              updateThread(controller, threadId, (thread) => ({
                ...thread,
                recipients: recipients.filter((recipient) => !recipient.removed),
                removedRecipients: recipients.filter((recipient) => recipient.removed),
                repliers,
                recipientsLoaded: true,
                recipientsError: null,
              }));
            },
            (error: unknown) => {
              // A store refusal is evidence about the store, not stale content:
              // it latches its captured owner even from a superseded read.
              const problem = failure(error);
              if (isStoreRefusal(problem)) latch(controller, problem);
              if (controller.recipientsSeq.get(threadId) !== seq) return;
              updateThread(controller, threadId, (thread) => ({
                ...thread,
                recipientsLoaded: true,
                recipientsError: problem.message,
              }));
            },
          )
          .finally(() => {
            controller.recipientActive = Math.max(0, controller.recipientActive - 1);
            pumpRecipients(controller);
          });
      }
    },
    [latch, mode, updateThread],
  );

  const loadRecipients = useCallback(
    (controller: Controller, threadIds: readonly string[]) => {
      // A peek can post to the local thread. Only the delivery panel needs its membership.
      if (controller.disposed || controller.refused || mode === "preview") return;
      for (const threadId of threadIds) {
        if (controller.recipientQueued.has(threadId)) continue;
        controller.recipientQueued.add(threadId);
        controller.recipientQueue.push(threadId);
      }
      pumpRecipients(controller);
    },
    [mode, pumpRecipients],
  );

  const probeOlderMatch = useCallback(
    async (
      controller: Controller,
      cursor: CommentCursor,
      matches: ((thread: CommentThreadView) => boolean) | undefined,
    ): Promise<boolean | null> => {
      if (!matches) return null;
      if (cursor === null) return false;
      if (controller.disposed || controller.refused) return false;
      const current = controller.port;
      let probeCursor: number | null = cursor;
      for (let step = 0; step < MAX_PROBE_PAGES && probeCursor !== null; step += 1) {
        const pageCursor: number = probeCursor;
        try {
          const page: CommentThreadsPageView = await contained(() =>
            current.listThreads(controller.subject, {
              entryLimit: 1,
              threadLimit: PROBE_PAGE_SIZE,
              olderThan: pageCursor,
            }),
          );
          if (controller.disposed || controller.refused) return false;
          if (page.threads.some((threadPage) => matches(threadPage.thread))) return true;
          const nextCursor = page.olderThreads;
          if (nextCursor === null) return false;
          if (page.threads.length === 0 || nextCursor >= pageCursor) return true;
          probeCursor = nextCursor;
        } catch (error) {
          const problem = failure(error);
          if (isStoreRefusal(problem)) {
            latch(controller, problem);
            return false;
          }
          return true;
        }
      }
      return true;
    },
    [latch],
  );

  // Probes older pages asynchronously without gating the already-returned page.
  // Results are accepted only when the probe sequence, active section filter,
  // and exclusive older cursor all still match what was probed.
  const scheduleOlderProbe = useCallback(
    (
      controller: Controller,
      cursor: CommentCursor,
      matches: ((thread: CommentThreadView) => boolean) | undefined,
      resetUnknown = false,
    ) => {
      const probeSeq = ++controller.probeSeq;
      if (!matches) {
        if (storeRef.current.hasOlderMatch !== null || storeRef.current.probingOlderMatch) {
          apply(controller, (state) => ({ ...state, hasOlderMatch: null, probingOlderMatch: false }));
        }
        return;
      }
      if (cursor === null) {
        if (storeRef.current.hasOlderMatch !== false || storeRef.current.probingOlderMatch) {
          apply(controller, (state) => ({ ...state, hasOlderMatch: false, probingOlderMatch: false }));
        }
        return;
      }
      apply(controller, (state) => {
        const nextHasOlderMatch = resetUnknown ? null : state.hasOlderMatch;
        if (state.probingOlderMatch && state.hasOlderMatch === nextHasOlderMatch) return state;
        return { ...state, hasOlderMatch: nextHasOlderMatch, probingOlderMatch: true };
      });
      void probeOlderMatch(controller, cursor, matches).then((hasOlderMatch) => {
        if (controller.disposed || probeSeq !== controller.probeSeq) return;
        if (filterRef.current !== matches || storeRef.current.olderThreads !== cursor) {
          apply(controller, (state) => (state.probingOlderMatch ? { ...state, probingOlderMatch: false } : state));
          return;
        }
        apply(controller, (state) =>
          state.hasOlderMatch === hasOlderMatch && !state.probingOlderMatch
            ? state
            : { ...state, hasOlderMatch, probingOlderMatch: false },
        );
      });
    },
    [apply, probeOlderMatch],
  );

  const runRefresh = useCallback(
    async (controller: Controller, need: "missing" | "all" = "missing") => {
      if (controller.disposed) return;
      // Coalescing keeps the strongest requirement: a recipient change that
      // arrives while a read is out is served by the trailing read.
      if (need === "all") controller.pendingRecipients = "all";
      if (controller.inFlight) {
        controller.again = true;
        return;
      }
      controller.inFlight = true;
      const current = controller.port;
      try {
        do {
          controller.again = false;
          const recipientsFor = controller.pendingRecipients;
          controller.pendingRecipients = "missing";
          const keep = () => {
            if (recipientsFor === "all") controller.pendingRecipients = "all";
          };
          const startedAt = controller.localRevision;
          const startedMemberGen = new Map(controller.memberGen);
          const startedStaleGen = new Map(controller.staleRecipients);
          // Only a read that starts after the latest refusal may clear it.
          const refusalAtStart = controller.refused ? controller.refusalSeq : null;
          const loaded = storeRef.current.threads.length;
          let page: CommentThreadsPageView;
          try {
            const read = (threadLimit: number, olderThan?: number) =>
              current.listThreads(controller.subject, {
                entryLimit, threadLimit, olderThan,
              });
            page = await read(Math.max(THREAD_PAGE_SIZE, loaded));
            // A refresh must also reach visible threads beyond the store's
            // per-call limit, including pages loaded while this refresh ran.
            while (
              !controller.disposed &&
              page.olderThreads !== null &&
              page.threads.length < Math.max(loaded, storeRef.current.threads.length)
            ) {
              const target = Math.max(loaded, storeRef.current.threads.length);
              const older = await read(target - page.threads.length, page.olderThreads);
              page = { ...page, threads: [...page.threads, ...older.threads], olderThreads: older.olderThreads };
              if (!older.threads.length) break;
            }
          } catch (error) {
            // Nothing was applied, so the requirement waits for the next read.
            keep();
            if (controller.disposed) return;
            const problem = failure(error);
            if (isStoreRefusal(problem)) {
              // Latched; the next change event may recover it. No retry here.
              latch(controller, problem);
              continue;
            }
            apply(controller, (state) => ({
              ...state,
              phase: "ready",
              loadError: notice("Could not load comments.", problem),
              unavailable: state.unavailable || problem.code === "not_found",
            }));
            continue;
          }
          if (controller.disposed) return;
          // A local write landed while this read was out: its answer may
          // predate that write, so read again instead of applying it.
          if (controller.localRevision !== startedAt) {
            keep();
            controller.again = true;
            continue;
          }
          const result = page;
          // A fresh, authoritative success for this same owner may clear the
          // latch: the read started after the latest refusal (none arrived
          // since). The replacement state is built first; the published
          // `storeUnavailable` and the dispatch latch open together, only if
          // that state is adopted for this current owner. A page that cannot
          // be applied leaves both closed.
          let recovers = false;
          const inlineApplied: string[] = [];
          const inlineSatisfied = new Set<string>();
          const adopted = apply(controller, (state) => {
            inlineApplied.length = 0;
            inlineSatisfied.clear();
            const previous = new Map(state.threads.map((thread) => [thread.thread.id, thread]));
            const threads = result.threads.map((threadPage) => {
              const before = previous.get(threadPage.thread.id);
              const merged = mergeEntries(before, threadPage);
              const base = before
                ? { ...before, thread: threadPage.thread, ...merged }
                : { ...freshThread(threadPage.thread, threadPage), ...merged };
              const next = withInlineRecipients(
                controller,
                base,
                threadPage,
                mode,
                startedMemberGen,
                recipientsFor === "all",
              );
              if (next.applied) inlineApplied.push(threadPage.thread.id);
              if (next.satisfied) inlineSatisfied.add(threadPage.thread.id);
              return next.state;
            });
            recovers =
              controller.refused && refusalAtStart !== null && refusalAtStart === controller.refusalSeq;
            const nextHasOlderMatch =
              result.olderThreads === null
                ? false
                : state.olderThreads === result.olderThreads
                  ? state.hasOlderMatch
                  : null;
            return {
              ...state,
              phase: "ready",
              loadError: null,
              storeUnavailable: recovers ? null : state.storeUnavailable,
              olderThreads: result.olderThreads,
              hasOlderMatch: nextHasOlderMatch,
              threads,
              lastSent: result.lastSent ?? null,
              subjectClosed: result.subjectClosed ?? null,
            };
          });
          // Same synchronous step as the adoption: nothing can run between.
          if (adopted) {
            if (recovers) controller.refused = false;
            commitInlineRecipients(controller, inlineApplied, startedStaleGen);
          }
          const visibleFilter = filterRef.current;
          if (recipientsFor === "all") {
            const hiddenLoadedIds = storeRef.current.threads
              .filter(
                (thread) =>
                  visibleFilter &&
                  !visibleFilter(thread.thread) &&
                  thread.recipientsLoaded &&
                  !inlineSatisfied.has(thread.thread.id),
              )
              .map((thread) => thread.thread.id);
            markRecipientsStale(controller, hiddenLoadedIds);
          }
          const ids = storeRef.current.threads
            .filter(
              (thread) =>
                (!visibleFilter || visibleFilter(thread.thread)) &&
                !inlineSatisfied.has(thread.thread.id) &&
                (recipientsFor === "all" || !thread.recipientsLoaded),
            )
            .map((thread) => thread.thread.id);
          loadRecipients(controller, ids);
          if (adopted) {
            scheduleOlderProbe(controller, result.olderThreads, visibleFilter);
          }
        } while (controller.again && !controller.disposed);
      } finally {
        controller.inFlight = false;
      }
    },
    [apply, entryLimit, latch, loadRecipients, markRecipientsStale, mode, scheduleOlderProbe],
  );

  useEffect(() => {
    if (!port) {
      controllerRef.current = null;
      storeRef.current = initialState(identity, port);
      rerender();
      return;
    }
    const controller: Controller = {
      identity,
      port,
      subject,
      disposed: false,
      inFlight: false,
      again: false,
      pendingRecipients: "missing",
      starting: false,
      refused: false,
      refusalSeq: 0,
      localRevision: 0,
      olderThreadsSeq: 0,
      probeSeq: 0,
      olderEntriesSeq: new Map(),
      recipientsSeq: new Map(),
      recipientQueue: [],
      recipientQueued: new Set(),
      recipientActive: 0,
      recipientsStaleGen: new Map(),
      staleRecipients: new Map(),
      memberGen: new Map(),
    };
    controllerRef.current = controller;
    storeRef.current = initialState(identity, port);
    rerender();
    const [kind, ...keyParts] = identity.split("|");
    const key = keyParts.join("|");
    let unsubscribe: () => void = () => undefined;
    try {
      unsubscribe = port.subscribe((change) => {
        if (controller.disposed) return;
        const known = change.subjectKind !== null && change.subjectKey !== null;
        if (known && (change.subjectKind !== kind || change.subjectKey !== key)) return;
        if (change.change === "subject_deleted") {
          apply(controller, (state) => ({ ...state, unavailable: true }));
        }
        // A recipient change from anywhere: that thread's recipient rows are
        // read again. A reply changes no recipient; its replier context is read
        // again for the suggestions.
        const membershipChanged = change.change === null || change.change.startsWith("recipient_");
        if (membershipChanged) {
          bumpMembership(controller, change.threadId && change.change !== null ? [change.threadId] : "all");
        }
        const recipientsChanged =
          membershipChanged || change.change === "reply" || change.change === "appended";
        void runRefresh(controller, recipientsChanged ? "all" : "missing");
      });
    } catch (error) {
      apply(controller, (state) => ({
        ...state,
        loadError: notice("Comments will not update on their own.", failure(error)),
      }));
    }
    void runRefresh(controller, "all");
    return () => {
      controller.disposed = true;
      try {
        unsubscribe();
      } catch {
        // A port whose unsubscribe throws must not take the host down.
      }
    };
    // The subject is taken once per owner; later display hints for the same
    // owner arrive through render (see `owner.subject` above).
  }, [apply, bumpMembership, identity, port, runRefresh]);

  // Switching sections on the same file retires any in-flight filtered scan or
  // probe, enriches newly visible or invalidated threads, and re-probes
  // remaining older threads for the new section without discarding loaded data.
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller || controller.disposed || controller.identity !== identity) return;
    controller.olderThreadsSeq += 1;
    controller.probeSeq += 1;
    if (
      storeRef.current.loadingOlderThreads ||
      storeRef.current.hasOlderMatch !== null ||
      storeRef.current.probingOlderMatch
    ) {
      apply(controller, (state) =>
        state.loadingOlderThreads || state.hasOlderMatch !== null || state.probingOlderMatch
          ? { ...state, loadingOlderThreads: false, hasOlderMatch: null, probingOlderMatch: false }
          : state,
      );
    }
    if (storeRef.current.phase !== "ready") return;
    const ids = storeRef.current.threads
      .filter(
        (thread) =>
          (!threadFilter || threadFilter(thread.thread)) &&
          (!thread.recipientsLoaded || controller.staleRecipients.has(thread.thread.id)),
      )
      .map((thread) => thread.thread.id);
    if (ids.length) loadRecipients(controller, ids);
    scheduleOlderProbe(controller, storeRef.current.olderThreads, threadFilter, true);
  }, [apply, identity, loadRecipients, scheduleOlderProbe, threadFilter]);

  const loadOlderThreads = useCallback(
    async (matches?: (thread: CommentThreadView) => boolean) => {
      const controller = controllerRef.current;
      const initialCursor = storeRef.current.olderThreads;
      if (!controller || controller.refused || initialCursor === null || storeRef.current.loadingOlderThreads) {
        return;
      }
      const current = controller.port;
      controller.olderThreadsSeq += 1;
      const seq = controller.olderThreadsSeq;
      apply(controller, (state) => ({ ...state, loadingOlderThreads: true }));
      let cursor: number | null = initialCursor;
      let pagesRead = 0;
      const filter = matches ?? filterRef.current;
      const pageLimit = matches ? FILTERED_THREAD_PAGE_SIZE : THREAD_PAGE_SIZE;
      try {
        while (cursor !== null) {
          const pageCursor: number = cursor;
          const startedMemberGen = new Map(controller.memberGen);
          const startedStaleGen = new Map(controller.staleRecipients);
          const page: CommentThreadsPageView = await contained(() =>
            current.listThreads(controller.subject, {
              entryLimit,
              threadLimit: pageLimit,
              olderThan: pageCursor,
            }),
          );
          if (seq !== controller.olderThreadsSeq) return;
          let matched = !matches;
          let advanced = false;
          const inlineApplied: string[] = [];
          const adopted = apply(controller, (state) => {
            inlineApplied.length = 0;
            if (state.olderThreads !== pageCursor) return { ...state, loadingOlderThreads: false };
            const known = new Set(state.threads.map((thread) => thread.thread.id));
            const added = page.threads.filter((threadPage) => !known.has(threadPage.thread.id));
            if (matches && added.some((threadPage) => matches(threadPage.thread))) {
              matched = true;
            }
            advanced = true;
            const nextCursor = page.olderThreads;
            const willContinue =
              Boolean(matches) &&
              !matched &&
              nextCursor !== null &&
              nextCursor < pageCursor &&
              page.threads.length > 0 &&
              pagesRead + 1 < MAX_FILTERED_PAGES;
            const nextThreads = added.map((threadPage) => {
              const next = withInlineRecipients(
                controller,
                freshThread(threadPage.thread, threadPage),
                threadPage,
                mode,
                startedMemberGen,
                true,
              );
              if (next.applied) inlineApplied.push(threadPage.thread.id);
              return next.state;
            });
            return {
              ...state,
              loadingOlderThreads: willContinue,
              probingOlderMatch: !willContinue && Boolean(matches && nextCursor !== null),
              olderThreads: nextCursor,
              hasOlderMatch: nextCursor === null ? false : state.hasOlderMatch,
              threads: [...state.threads, ...nextThreads],
            };
          });
          if (adopted) {
            commitInlineRecipients(controller, inlineApplied, startedStaleGen);
          }
          if (!adopted || !advanced || controller.disposed || controller.refused) break;
          pagesRead += 1;
          const nextCursor = page.olderThreads;
          if (
            !matches ||
            matched ||
            nextCursor === null ||
            nextCursor >= pageCursor ||
            page.threads.length === 0 ||
            pagesRead >= MAX_FILTERED_PAGES
          ) {
            break;
          }
          cursor = nextCursor;
        }
        if (seq !== controller.olderThreadsSeq) return;
        const willProbe = Boolean(filter && storeRef.current.olderThreads !== null);
        apply(controller, (state) =>
          state.loadingOlderThreads || state.probingOlderMatch !== willProbe
            ? { ...state, loadingOlderThreads: false, probingOlderMatch: willProbe }
            : state,
        );
        const ids = storeRef.current.threads
          .filter(
            (thread) =>
              (!filter || filter(thread.thread)) &&
              (!thread.recipientsLoaded || controller.staleRecipients.has(thread.thread.id)),
          )
          .map((thread) => thread.thread.id);
        loadRecipients(controller, ids);
        scheduleOlderProbe(controller, storeRef.current.olderThreads, filter);
      } catch (error) {
        // A refusal latches its captured owner even if this page was superseded.
        const problem = failure(error);
        if (isStoreRefusal(problem)) latch(controller, problem);
        if (seq !== controller.olderThreadsSeq) return;
        apply(controller, (state) => ({
          ...state,
          loadingOlderThreads: false,
          probingOlderMatch: false,
          loadError: isStoreRefusal(problem)
            ? state.loadError
            : notice("Could not load older comment threads.", problem),
        }));
      }
    },
    [apply, entryLimit, latch, loadRecipients, mode, scheduleOlderProbe],
  );

  const loadOlderEntries = useCallback(
    async (threadId: string) => {
      const controller = controllerRef.current;
      const thread = storeRef.current.threads.find((candidate) => candidate.thread.id === threadId);
      const cursor = thread?.olderEntries ?? null;
      if (!controller || controller.refused || !thread || cursor === null || thread.loadingOlder) return;
      const current = controller.port;
      const seq = (controller.olderEntriesSeq.get(threadId) ?? 0) + 1;
      controller.olderEntriesSeq.set(threadId, seq);
      updateThread(controller, threadId, (state) => ({ ...state, loadingOlder: true }));
      try {
        const page = await contained(() =>
          current.listEntries(threadId, { olderThan: cursor, limit: OLDER_ENTRIES_PAGE_SIZE }),
        );
        if (controller.olderEntriesSeq.get(threadId) !== seq) return;
        updateThread(controller, threadId, (state) => {
          if (state.olderEntries !== cursor) return { ...state, loadingOlder: false };
          const known = new Set(state.entries.map((entry) => entry.id));
          return {
            ...state,
            loadingOlder: false,
            olderEntries: page.olderEntries,
            entries: [...page.entries.filter((entry) => !known.has(entry.id)), ...state.entries].sort(
              (a, b) => a.number - b.number,
            ),
          };
        });
      } catch (error) {
        // A refusal latches its captured owner even if this page was superseded.
        const problem = failure(error);
        if (isStoreRefusal(problem)) latch(controller, problem);
        if (controller.olderEntriesSeq.get(threadId) !== seq) return;
        updateThread(controller, threadId, (state) => ({
          ...state,
          loadingOlder: false,
          error: isStoreRefusal(problem)
            ? state.error
            : notice("Could not load earlier comments.", problem),
        }));
      }
    },
    [latch, updateThread],
  );

  // An operation belongs to its owner AND its refusal epoch (Bravo 2026-11-24):
  // it continues only while this owner is current, not refused, and no
  // refusal arrived since it started. A refusal followed by a recovery is a
  // new epoch: a held admission or provider answer never resumes into it,
  // never reaches a second recipient and never writes a receipt; the person
  // clicks again.
  const epochOf = useCallback((controller: Controller) => {
    const epoch = controller.refusalSeq;
    return () => !controller.disposed && controllerRef.current === controller
      && !controller.refused && controller.refusalSeq === epoch;
  }, []);
  const unrefusedOf = useCallback((controller: Controller) => {
    const epoch = controller.refusalSeq;
    return () => !controller.refused && controller.refusalSeq === epoch;
  }, []);

  // The Send that follows a save (T-981, Owner 12-10): resolve who it goes to NOW, from the
  // host's delivery at this moment (never a copy from typing), and hand the saved comment to
  // Nexus through `sendComment`: one send per recipient, the outcomes kept for the row.
  const sendSaved = useCallback(
    async (
      controller: Controller,
      threadId: string,
      entryId: string,
      send: CommentSendIntent,
      authority: Authority,
    ): Promise<CommentSendOutcome[]> => {
      let delivery: CommentDelivery | null = null;
      try {
        delivery = send.delivery();
      } catch (error) {
        reportRendererFailure(
          "comments.delivery.resolve_failed",
          "lens.comments.threads",
          "comment delivery resolver threw after save",
          { level: "error", error, details: { threadId, entryId } },
        );
        delivery = null;
      }
      const addressing = resolveCommentRecipients(delivery, send.typed);
      if (!delivery || (!addressing.recipients.length && !addressing.unreachable.length)) return [];
      const keep = (outcomes: CommentSendOutcome[]) => {
        updateThread(controller, threadId, (state) => ({
          ...state,
          sending: without(state.sending, entryId),
          sendOutcomes: { ...state.sendOutcomes, [entryId]: outcomes },
        }));
        return outcomes;
      };
      if (!authority.live()) {
        return keep([
          ...addressing.recipients.map(({ target, role }) => ({ label: target.label, role, ok: false, error: NOT_SENT_STOPPED })),
          ...addressing.unreachable.map(({ role, name, reason, title }) => ({ label: name, role, ok: false, error: reason, ...(title ? { title } : {}) })),
        ]);
      }
      const names = addressing.recipients.map(({ target }) => target.label).join(", ");
      if (names) {
        updateThread(controller, threadId, (state) => ({ ...state, sending: { ...state.sending, [entryId]: names } }));
      }
      // The click's owner and refusal epoch still gate every step of the send: after a refusal
      // (even one followed by a recovery) or once the panel moved on, nothing more is
      // addressed or handed to Nexus. Nexus's answers already given are still recorded.
      const port = controller.port;
      const gatedPort = {
        addressEntry: (id: string, recipients: Parameters<NonNullable<CommentsPort["addressEntry"]>>[1]) =>
          authority.live() ? port.addressEntry!(id, recipients) : Promise.reject(new Error(STOPPED_WORDS)),
        recordReceipt: port.recordReceipt ? port.recordReceipt.bind(port) : undefined,
      } as unknown as CommentsPort;
      const host = delivery;
      const gatedDelivery: CommentDelivery = {
        ...host,
        send: (target, message) =>
          authority.live() ? host.send(target, send.voiceContext ? { ...message, voiceContext: send.voiceContext } : message)
            : Promise.resolve({ status: "refused", reason: NOT_SENT_STOPPED }),
      };
      let outcomes: CommentSendOutcome[];
      try {
        outcomes = await sendComment({
          port: typeof port.addressEntry === "function" ? gatedPort : port,
          delivery: gatedDelivery,
          entryId,
          addressing,
        });
      } catch (error) {
        const words = humanErrorMessage(error, "Lens could not send it.");
        outcomes = addressing.recipients.map(({ target, role }) => ({ label: target.label, role, ok: false, error: words }));
      }
      // The stored rows (who it went to, Nexus's answer) are read again for the row.
      controller.localRevision += 1;
      void runRefresh(controller);
      return keep(outcomes);
    },
    [runRefresh, updateThread],
  );

  // One append, bound to `controller` from its call to its follow-up refresh,
  // under the click's `authority`. A latched owner dispatches nothing (a
  // retained callback included). With `send`, the saved comment is then sent
  // under the SAME authority (the same owner and refusal epoch, never a fresh
  // one). The save's result does not wait for the send, whose outcome shows on
  // the comment's row.
  const appendWith = useCallback(
    async (
      controller: Controller,
      threadId: string,
      body: string,
      send: CommentSendIntent | undefined,
      authority: Authority,
    ): Promise<CommentWriteResult> => {
      if (controller.refused) return { ok: false, threadId, error: READ_ONLY };
      if (!authority.unrefused()) return { ok: false, threadId, error: STOPPED };
      const current = controller.port;
      updateThread(controller, threadId, (state) => ({ ...state, busy: "append", error: null }));
      try {
        const entry = await contained(() => current.appendComment(threadId, body));
        controller.localRevision += 1;
        updateThread(controller, threadId, (state) => ({ ...withEntry(state, entry), busy: null }));
        void runRefresh(controller);
        if (send) {
          // Always started (an optional `onSent` must never skip the send itself).
          const sent = sendSaved(controller, threadId, entry.id, send, authority);
          send.onSent?.(sent);
        }
        return { ok: true, threadId, entry };
      } catch (error) {
        const problem = failure(error);
        const result = appendFailureNotice(problem);
        updateThread(controller, threadId, (state) => ({ ...state, busy: null, error: result }));
        if (isStoreRefusal(problem)) latch(controller, problem);
        if (problem.code === "thread_closed" || problem.code === "not_found") {
          void runRefresh(controller);
        }
        return { ok: false, threadId, error: result };
      }
    },
    [latch, runRefresh, sendSaved, updateThread],
  );


  // A click's owner and refusal epoch, taken at the click BEFORE any await
  // of the panel (a host's preflight check): handed to startThread, which
  // refuses it once Lens refused (even after a recovery) or moved on.
  const captureClick = useCallback((): CommentClickAuthority | null => {
    const controller = controllerRef.current;
    if (!controller || controller.disposed) return null;
    return { live: epochOf(controller), unrefused: unrefusedOf(controller), token: controller };
  }, [epochOf, unrefusedOf]);

  // The click's authority is taken here, at the click: its owner and refusal epoch.
  const appendTo = useCallback(
    (threadId: string, body: string, send?: CommentSendIntent): Promise<CommentWriteResult> => {
      const controller = controllerRef.current;
      if (!controller || controller.disposed) {
        return Promise.resolve({
          ok: false,
          threadId,
          error: { message: "Comments are not available.", detail: null },
        });
      }
      return appendWith(controller, threadId, body, send, {
        live: epochOf(controller),
        unrefused: unrefusedOf(controller),
      });
    },
    [appendWith, epochOf, unrefusedOf],
  );

  // Open plus first comment is one operation of one owner, under ONE
  // authority taken at the click: it holds the owner's start lock and
  // `openingThread` until the first append settles, and its append goes to
  // the port that opened the thread. A refusal that arrived while the open
  // was out ends that authority, even after a recovery: the thread stands,
  // its first comment is not saved or sent, and the draft moves to it.
  const startThread = useCallback(
    async (body: string, send?: CommentSendIntent, click?: CommentClickAuthority | null): Promise<CommentWriteResult> => {
      const controller = controllerRef.current;
      if (!controller || controller.disposed) {
        return { ok: false, threadId: null, error: { message: "Comments are not available.", detail: null } };
      }
      if (controller.refused) return { ok: false, threadId: null, error: READ_ONLY };
      // The click's authority, taken BEFORE the host's preflight check: a
      // refusal (recovered or not) or another owner since then ends it here,
      // before any open, append, add or send.
      if (click && (click.token !== controller || !click.live())) return { ok: false, threadId: null, error: STOPPED };
      if (controller.starting) {
        return {
          ok: false,
          threadId: null,
          error: { message: "A comment thread is already being started.", detail: null },
        };
      }
      const live = click?.live ?? epochOf(controller);
      const unrefused = click?.unrefused ?? unrefusedOf(controller);
      controller.starting = true;
      const current = controller.port;
      const subjectAtStart = controller.subject;
      apply(controller, (state) => ({ ...state, openingThread: true, newThreadError: null }));
      try {
        let opened: CommentThreadView;
        try {
          opened = await contained(() => current.openThread(subjectAtStart));
        } catch (error) {
          const problem = failure(error);
          const result = openFailureNotice(problem);
          apply(controller, (state) => ({
            ...state,
            newThreadError: result,
            unavailable: state.unavailable || problem.code === "not_found",
          }));
          if (isStoreRefusal(problem)) latch(controller, problem);
          return { ok: false, threadId: null, error: result };
        }
        // The open was dispatched, so its result stands.
        controller.localRevision += 1;
        apply(controller, (state) => ({
          ...state,
          threads: [
            freshThread(opened),
            ...state.threads.filter((thread) => thread.thread.id !== opened.id),
          ],
        }));
        // Its recipient rows (display data) are read at once.
        loadRecipients(controller, [opened.id]);
        // The chained append runs only under the click's authority: a refusal
        // that arrived while the open was out (recovered or not) ends it.
        if (!unrefused()) {
          const stopped = controller.refused ? READ_ONLY : STOPPED;
          updateThread(controller, opened.id, (state) => ({ ...state, error: stopped }));
          return { ok: false, threadId: opened.id, error: stopped };
        }
        return await appendWith(controller, opened.id, body, send, { live, unrefused });
      } finally {
        controller.starting = false;
        apply(controller, (state) => ({ ...state, openingThread: false }));
      }
    },
    [appendWith, apply, epochOf, latch, loadRecipients, unrefusedOf, updateThread],
  );

  const setThreadState = useCallback(
    async (threadId: string, next: "close" | "reopen"): Promise<boolean> => {
      const controller = controllerRef.current;
      if (!controller || controller.disposed || controller.refused) return false;
      const current = controller.port;
      updateThread(controller, threadId, (state) => ({ ...state, busy: next, error: null }));
      try {
        const thread = await contained(() =>
          next === "close" ? current.closeThread(threadId) : current.reopenThread(threadId),
        );
        controller.localRevision += 1;
        updateThread(controller, threadId, (state) => ({ ...state, thread, busy: null }));
        void runRefresh(controller);
        return true;
      } catch (error) {
        const problem = failure(error);
        updateThread(controller, threadId, (state) => ({
          ...state,
          busy: null,
          error: notice(next === "close" ? "Could not close the comment thread." : "Could not reopen the comment thread.", problem),
        }));
        if (isStoreRefusal(problem)) latch(controller, problem);
        return false;
      }
    },
    [latch, runRefresh, updateThread],
  );

  const state =
    storeRef.current.identity === identity ? storeRef.current : initialState(identity, port);

  return {
    identity,
    state,
    loadOlderThreads,
    loadOlderEntries,
    appendTo,
    startThread,
    captureClick,
    closeThread: (threadId: string) => setThreadState(threadId, "close"),
    reopenThread: (threadId: string) => setThreadState(threadId, "reopen"),
  };
}
