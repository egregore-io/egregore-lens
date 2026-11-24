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
// Sending to an agent (`deliver`) is one operation of the owner too: it
// selects the thread recipient, admits the saved comment (an identical
// repeat replays and is never resent once accepted), hands the exact message
// to the host's provider with a key stable per admitted recipient, and
// records the provider's answer as a receipt. Only a recorded
// `accepted_by_bus` receipt is shown as sent; a send whose receipt could not
// be recorded says so and stays unsent in the row.
import { useCallback, useEffect, useReducer, useRef } from "react";
import type {
  CommentDelivery,
  CommentDeliveryOutcome,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import {
  CommentsPortError,
  type CommentCursor,
  type CommentAdmissionView,
  type CommentDeliveryView,
  type CommentEntryView,
  type CommentReceiptInputView,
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

export const THREAD_PAGE_SIZE = 10;
export const ENTRY_PAGE_SIZE = 20;
export const OLDER_ENTRIES_PAGE_SIZE = 50;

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
  /** The thread's active recipients: a selection, not delivery. */
  recipients: CommentRecipientView[];
  /** Removed recipient records (a port that reports them): an explicit removal keeps its record. */
  removedRecipients: CommentRecipientView[];
  /** Who replied on the thread, newest first: suggestions only, never recipients. */
  repliers: CommentReplierView[];
  /**
   * Who the thread goes to is known: a recipient read that started after the
   * last membership change (an Add or Remove here, still running or settled,
   * or a recipient change announced from anywhere) has returned. Until then
   * nothing is sent on the thread by default (the explicit-choice cut, Bob
   * 2026-11-24).
   */
  membershipKnown: boolean;
  recipientsLoaded: boolean;
  recipientsError: string | null;
  error: CommentNotice | null;
  busy: "append" | "close" | "reopen" | null;
  /** Comments being sent to an agent right now: comment id → the target's label. */
  sending: Readonly<Record<string, string>>;
  /** A send's outcome that is not a receipt (refused admission, unsaved receipt): comment id → notice. */
  deliveryNotices: Readonly<Record<string, CommentDeliveryIssue>>;
};

/** What to send a saved comment to: a target now, or the recipient it was admitted for. */
export type CommentDeliveryRequest =
  | { kind: "target"; target: CommentDeliveryTarget }
  | { kind: "retry"; threadRecipientId: string; label: string; displayLabel: string }
  /** An explicit choice of several (an admission that did not complete is retried for all of them). */
  | { kind: "several"; targets: readonly CommentDeliveryTarget[] };

export type CommentDeliveryIssue = {
  summary: "Not sent" | "Receipt unavailable";
  detail: string;
  request: CommentDeliveryRequest;
};

/**
 * Who a saved comment is sent to: one or several of the delivery's targets.
 * `registered` names each target's thread recipient row (link id → row id):
 * those are admitted through that row and never added again, so a send
 * never changes membership. A target without a row is registered first:
 * only the zero-membership default and a new thread's first comment do that,
 * and the panel says so on the button.
 */
export type CommentSendIntent = {
  targets: readonly CommentDeliveryTarget[];
  delivery: CommentDelivery;
  registered?: Readonly<Record<string, string>>;
};

export type CommentDeliverResult =
  | { ok: true; state: "accepted_by_bus" | "already_accepted" }
  | { ok: false; error: CommentNotice };

export type CommentPanelState = {
  identity: string;
  phase: "loading" | "ready";
  loadError: CommentNotice | null;
  /** Newest first. */
  threads: CommentThreadState[];
  olderThreads: CommentCursor;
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
  olderEntriesSeq: Map<string, number>;
  recipientsSeq: Map<string, number>;
  /** Per thread: bumped by every membership change, so only a read started after it settles. */
  memberGen: Map<string, number>;
  /** Per thread: membership writes (Add, Remove) running now. */
  memberOps: Map<string, number>;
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
    loadingOlderThreads: false,
    unavailable: !port,
    storeUnavailable: null,
    newThreadError: null,
    openingThread: false,
    lastSent: null,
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
    membershipKnown: false,
    recipientsLoaded: false,
    recipientsError: null,
    error: null,
    busy: null,
    sending: {},
    deliveryNotices: {},
  };
}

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

/** The host's send, contained: a throw or a malformed answer may have sent. */
async function sendThrough(
  delivery: CommentDelivery,
  target: CommentDeliveryTarget,
  message: { text: string; key: string },
): Promise<CommentDeliveryOutcome> {
  const lost: CommentDeliveryOutcome = {
    status: "unknown",
    reason: "The agent's provider did not confirm the message; it may have been sent.",
  };
  try {
    const answer: unknown = await delivery.send(target, message);
    if (!answer || typeof answer !== "object") return lost;
    const status = (answer as { status?: unknown }).status;
    if (status === "accepted") {
      const { providerId, messageId } = answer as { providerId?: unknown; messageId?: unknown };
      return typeof providerId === "string" && providerId && typeof messageId === "string" && messageId
        ? { status: "accepted", providerId, messageId }
        : lost;
    }
    if (status === "refused" || status === "unknown") {
      const reason = (answer as { reason?: unknown }).reason;
      const words = typeof reason === "string" && reason.trim() ? reason : null;
      return status === "refused"
        ? { status, reason: words ?? "The agent's provider did not send it." }
        : { status, reason: words ?? lost.reason };
    }
    return lost;
  } catch {
    return lost;
  }
}

/** The receipt a provider's answer, or a send Lens did not make, is recorded as. */
function receiptFor(outcome: CommentDeliveryOutcome): CommentReceiptInputView {
  if (outcome.status === "accepted") {
    return { state: "accepted_by_bus", providerId: outcome.providerId, messageId: outcome.messageId };
  }
  return { state: outcome.status === "refused" ? "failed" : "unknown", detail: outcome.reason };
}

function deliveryRowsOf(store: CommentPanelState, threadId: string, entryId: string): readonly CommentDeliveryView[] {
  const thread = store.threads.find((candidate) => candidate.thread.id === threadId);
  return thread?.entries.find((entry) => entry.id === entryId)?.delivery ?? [];
}

/** The recipients an entry was admitted for (its frozen admission request), as loaded. */
function frozenAdmission(
  store: CommentPanelState,
  threadId: string,
  entryId: string,
): { threadRecipientId: string; label: string }[] {
  return deliveryRowsOf(store, threadId, entryId).flatMap((row) =>
    row.threadRecipientId ? [{ threadRecipientId: row.threadRecipientId, label: row.recipientLabel }] : []);
}

function recipientOfRow(
  store: CommentPanelState,
  threadId: string,
  entryId: string,
  threadRecipientId: string,
): CommentRecipientInput | null {
  return deliveryRowsOf(store, threadId, entryId).find((row) => row.threadRecipientId === threadRecipientId)?.recipient ?? null;
}

/** A port call that can never throw synchronously. */
function contained<T>(run: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(run());
  } catch (error) {
    return Promise.reject(error);
  }
}

function failure(error: unknown): CommentsPortError {
  if (error instanceof CommentsPortError) return error;
  const message =
    error instanceof Error && error.message ? error.message : String(error || "unknown error");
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

export function useCommentThreads(port: CommentsPort | null, subject: CommentSubjectInput) {
  const identity = subjectIdentity(port, subject);
  const storeRef = useRef<CommentPanelState>(initialState(identity, port));
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const controllerRef = useRef<Controller | null>(null);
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

  // A membership change (an Add or Remove here, or a recipient change
  // announced from anywhere): who the thread goes to is unknown until a read
  // that starts after it returns. Synchronous, before any read is awaited.
  const bumpMembership = useCallback(
    (controller: Controller, threadIds: readonly string[] | "all") => {
      const ids = threadIds === "all" ? storeRef.current.threads.map((thread) => thread.thread.id) : threadIds;
      for (const id of ids) controller.memberGen.set(id, (controller.memberGen.get(id) ?? 0) + 1);
      apply(controller, (state) => {
        let changed = false;
        const threads = state.threads.map((thread) => {
          if (!thread.membershipKnown || !ids.includes(thread.thread.id)) return thread;
          changed = true;
          return { ...thread, membershipKnown: false };
        });
        return changed ? { ...state, threads } : state;
      });
    },
    [apply],
  );

  const loadRecipients = useCallback(
    (controller: Controller, threadIds: readonly string[]) => {
      if (controller.disposed) return;
      const current = controller.port;
      for (const threadId of threadIds) {
        const seq = (controller.recipientsSeq.get(threadId) ?? 0) + 1;
        controller.recipientsSeq.set(threadId, seq);
        // With the context read, removed records and repliers come in the same answer.
        const read = typeof current.listRecipientContext === "function"
          ? () => current.listRecipientContext!(threadId)
          : async () => ({ recipients: await current.listRecipients(threadId), repliers: [] as CommentReplierView[] });
        const startedAt = controller.memberGen.get(threadId) ?? 0;
        void contained(read).then(
          ({ recipients, repliers }) => {
            if (controller.recipientsSeq.get(threadId) !== seq) return;
            const known = (controller.memberGen.get(threadId) ?? 0) === startedAt
              && !(controller.memberOps.get(threadId) ?? 0);
            updateThread(controller, threadId, (thread) => ({
              ...thread,
              recipients: recipients.filter((recipient) => !recipient.removed),
              removedRecipients: recipients.filter((recipient) => recipient.removed),
              repliers,
              membershipKnown: known,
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
            // Unknown is never "none": the thread's membership is not known.
            updateThread(controller, threadId, (thread) => ({
              ...thread,
              membershipKnown: false,
              recipientsLoaded: true,
              recipientsError: problem.message,
            }));
          },
        );
      }
    },
    [latch, updateThread],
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
          // Only a read that starts after the latest refusal may clear it.
          const refusalAtStart = controller.refused ? controller.refusalSeq : null;
          const loaded = storeRef.current.threads.length;
          let page: CommentThreadsPageView;
          try {
            const read = (threadLimit: number, olderThan?: number) =>
              current.listThreads(controller.subject, {
                entryLimit: ENTRY_PAGE_SIZE, threadLimit, olderThan,
              });
            page = await read(Math.max(THREAD_PAGE_SIZE, loaded));
            // A refresh must also reach visible threads beyond the store's
            // per-call limit. Stop at the window the reader already opened.
            while (!controller.disposed && page.olderThreads !== null && page.threads.length < loaded) {
              const older = await read(loaded - page.threads.length, page.olderThreads);
              page = { threads: [...page.threads, ...older.threads], olderThreads: older.olderThreads };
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
          const adopted = apply(controller, (state) => {
            const previous = new Map(state.threads.map((thread) => [thread.thread.id, thread]));
            const threads = result.threads.map((threadPage) => {
              const before = previous.get(threadPage.thread.id);
              const merged = mergeEntries(before, threadPage);
              return before
                ? { ...before, thread: threadPage.thread, ...merged }
                : { ...freshThread(threadPage.thread, threadPage), ...merged };
            });
            recovers =
              controller.refused && refusalAtStart !== null && refusalAtStart === controller.refusalSeq;
            return {
              ...state,
              phase: "ready",
              loadError: null,
              storeUnavailable: recovers ? null : state.storeUnavailable,
              olderThreads: result.olderThreads,
              threads,
              lastSent: result.lastSent ?? null,
            };
          });
          // Same synchronous step as the adoption: nothing can run between.
          if (adopted && recovers) controller.refused = false;
          const ids = storeRef.current.threads
            .filter((thread) => recipientsFor === "all" || !thread.recipientsLoaded)
            .map((thread) => thread.thread.id);
          loadRecipients(controller, ids);
        } while (controller.again && !controller.disposed);
      } finally {
        controller.inFlight = false;
      }
    },
    [apply, latch, loadRecipients],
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
      olderEntriesSeq: new Map(),
      recipientsSeq: new Map(),
      memberGen: new Map(),
      memberOps: new Map(),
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
        // A recipient change from anywhere makes that thread's membership
        // unknown at once, before any read is awaited (cross-pane changes
        // invalidate defaults on that thread). A reply changes no membership;
        // its replier context is read again for the suggestions.
        const membershipChanged = change.change === null || change.change.startsWith("recipient_");
        if (membershipChanged) bumpMembership(controller, change.threadId && change.change !== null ? [change.threadId] : "all");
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

  const loadOlderThreads = useCallback(async () => {
    const controller = controllerRef.current;
    const cursor = storeRef.current.olderThreads;
    if (!controller || controller.refused || cursor === null || storeRef.current.loadingOlderThreads) {
      return;
    }
    const current = controller.port;
    controller.olderThreadsSeq += 1;
    const seq = controller.olderThreadsSeq;
    apply(controller, (state) => ({ ...state, loadingOlderThreads: true }));
    try {
      const page = await contained(() =>
        current.listThreads(controller.subject, {
          entryLimit: ENTRY_PAGE_SIZE,
          threadLimit: THREAD_PAGE_SIZE,
          olderThan: cursor,
        }),
      );
      if (seq !== controller.olderThreadsSeq) return;
      apply(controller, (state) => {
        if (state.olderThreads !== cursor) return { ...state, loadingOlderThreads: false };
        const known = new Set(state.threads.map((thread) => thread.thread.id));
        return {
          ...state,
          loadingOlderThreads: false,
          olderThreads: page.olderThreads,
          threads: [
            ...state.threads,
            ...page.threads
              .filter((threadPage) => !known.has(threadPage.thread.id))
              .map((threadPage) => freshThread(threadPage.thread, threadPage)),
          ],
        };
      });
      loadRecipients(
        controller,
        storeRef.current.threads
          .filter((thread) => !thread.recipientsLoaded)
          .map((thread) => thread.thread.id),
      );
    } catch (error) {
      // A refusal latches its captured owner even if this page was superseded.
      const problem = failure(error);
      if (isStoreRefusal(problem)) latch(controller, problem);
      if (seq !== controller.olderThreadsSeq) return;
      apply(controller, (state) => ({
        ...state,
        loadingOlderThreads: false,
        loadError: isStoreRefusal(problem)
          ? state.loadError
          : notice("Could not load older comment threads.", problem),
      }));
    }
  }, [apply, latch, loadRecipients]);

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

  // An operation belongs to its owner AND its refusal epoch (Bob 2026-11-24):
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

  // One send of one saved comment, bound to `controller` and its epoch throughout.
  const deliverWith = useCallback(
    async (
      controller: Controller,
      threadId: string,
      entryId: string,
      request: Exclude<CommentDeliveryRequest, { kind: "several" }>,
      delivery: CommentDelivery,
      live: () => boolean = epochOf(controller),
    ): Promise<CommentDeliverResult> => {
      const stopped = (): CommentDeliverResult => ({
        ok: false, error: { ...READ_ONLY, message: "Not sent: comments became read-only or this panel moved on." },
      });
      if (!live()) return stopped();
      const current = controller.port;
      const admit = current.admitForDelivery;
      const record = current.recordReceipt;
      if (typeof admit !== "function" || typeof record !== "function") {
        return { ok: false, error: { message: "Not sent: this comment store cannot send to agents.", detail: null } };
      }
      const known = storeRef.current.threads.find((candidate) => candidate.thread.id === threadId);
      if (known?.sending[entryId] !== undefined) {
        return { ok: false, error: { message: "This comment is already being sent.", detail: null } };
      }
      const label = request.kind === "target" ? request.target.label : request.label;
      const displayLabel = request.kind === "target" ? request.target.label : request.displayLabel;
      updateThread(controller, threadId, (state) => ({
        ...state,
        sending: { ...state.sending, [entryId]: displayLabel },
        deliveryNotices: without(state.deliveryNotices, entryId),
      }));
      const finish = (problem: CommentDeliveryIssue | null, recorded?: CommentDeliveryView) =>
        updateThread(controller, threadId, (state) => ({
          ...state,
          sending: without(state.sending, entryId),
          deliveryNotices: problem
            ? { ...state.deliveryNotices, [entryId]: problem }
            : without(state.deliveryNotices, entryId),
          entries: recorded
            ? state.entries.map((entry) =>
                entry.id !== entryId
                  ? entry
                  : {
                      ...entry,
                      delivery: [
                        ...entry.delivery.filter((row) => row.snapshotId !== recorded.snapshotId),
                        recorded,
                      ],
                    },
              )
            : state.entries,
        }));
      let sent: CommentDeliveryOutcome | null = null;
      // Keep the original target if linking fails. Once linked, replay that exact recipient.
      let retry = request;
      try {
        let threadRecipientId: string;
        if (request.kind === "target") {
          // Only the zero-membership default and a new thread's first comment
          // register here (the panel says so); a registered recipient is
          // admitted through its row and never added again.
          const added = await contained(() => current.addRecipient(threadId, request.target.recipient));
          controller.localRevision += 1;
          threadRecipientId = added.id;
        } else {
          threadRecipientId = request.threadRecipientId;
        }
        retry = { kind: "retry", threadRecipientId, label, displayLabel };
        if (!live()) {
          finish(null);
          return stopped();
        }
        // A comment's admission is frozen: when it was admitted for several
        // recipients, a retry asks again with that whole set (the store
        // replays it) and then sends to this one recipient only.
        const frozen = frozenAdmission(storeRef.current, threadId, entryId);
        const set = frozen.some((row) => row.threadRecipientId === threadRecipientId)
          ? frozen
          : [{ threadRecipientId, label }];
        const identity = request.kind === "target"
          ? request.target.recipient
          : recipientOfRow(storeRef.current, threadId, entryId, threadRecipientId);
        const admission = await contained(() => admit.call(current, entryId, set));
        controller.localRevision += 1;
        // An admission that answers in another epoch or for another owner sends nothing.
        if (!live()) {
          finish(null);
          return stopped();
        }
        const admitted = set.length === 1
          ? admission.recipients[0]
          : admission.recipients.find((row) =>
              identity ? sameRecipient(row.recipient, identity) : row.label === label);
        if (!admitted) {
          const problem: CommentNotice = { message: "Not sent: Lens admitted it for no agent.", detail: null };
          finish({ summary: "Not sent", detail: problem.message, request: retry });
          return { ok: false, error: problem };
        }
        if (admitted.deliveryState === "accepted_by_bus") {
          finish(null);
          void runRefresh(controller);
          return { ok: true, state: "already_accepted" };
        }
        const target = delivery.targets.find((candidate) => sameRecipient(candidate.recipient, admitted.recipient));
        let receipt: CommentReceiptInputView;
        if (!target) {
          receipt = { state: "failed", detail: "The agent is no longer linked to this project." };
        } else {
          sent = await sendThrough(delivery, target, {
            text: admitted.message,
            key: `lens-comment:${admitted.snapshotId}`,
          });
          receipt = receiptFor(sent);
        }
        // Dispatched; its receipt is another write, made only in the same epoch.
        if (!live()) {
          const words = sent?.status === "accepted"
            ? `The provider accepted it (${sent.messageId}), but comments became read-only before Lens could save the receipt, so it is not shown as sent.`
            : "Comments became read-only before Lens could save what happened to this send.";
          finish({ summary: receipt.state === "failed" ? "Not sent" : "Receipt unavailable", detail: words, request: retry });
          return stopped();
        }
        try {
          await contained(() => record.call(current, admitted.snapshotId, receipt));
        } catch (error) {
          const problem = failure(error);
          if (isStoreRefusal(problem)) latch(controller, problem);
          const words =
            sent?.status === "accepted"
              ? `The provider accepted it (${sent.messageId}), but Lens could not save the receipt, so it is not shown as sent.`
              : "Lens could not save what happened to this send.";
          const result = notice(words, problem);
          finish({
            summary: receipt.state === "failed" ? "Not sent" : "Receipt unavailable",
            detail: [receipt.state !== "accepted_by_bus" && receipt.detail, words, result.detail]
              .filter(Boolean).join(" "),
            request: retry,
          });
          void runRefresh(controller);
          return { ok: false, error: result };
        }
        controller.localRevision += 1;
        finish(null, {
          snapshotId: admitted.snapshotId,
          threadRecipientId,
          recipientLabel: admitted.label,
          targetId: admitted.recipient.targetId,
          recipient: admitted.recipient,
          state: receipt.state,
          detail: receipt.state === "accepted_by_bus" ? "" : receipt.detail,
          messageId: receipt.state === "accepted_by_bus" ? receipt.messageId : null,
        });
        void runRefresh(controller);
        if (receipt.state === "accepted_by_bus") return { ok: true, state: "accepted_by_bus" };
        return { ok: false, error: { message: "Not sent.", detail: receipt.detail } };
      } catch (error) {
        const problem = failure(error);
        if (isStoreRefusal(problem)) latch(controller, problem);
        const result = notice(
          problem.code === "thread_closed" ? "Not sent: this comment thread is closed." : "Not sent.",
          problem,
        );
        finish({ summary: "Not sent", detail: result.detail || result.message, request: retry });
        void runRefresh(controller);
        return { ok: false, error: result };
      }
    },
    [epochOf, latch, runRefresh, updateThread],
  );

  // One saved comment sent to an explicit choice of several targets.
  // Admission freezes a comment's recipients, so all of them are admitted
  // together (1 to 32; asking again with the same set replays it), then each
  // admitted recipient is sent its own message and its receipt recorded.
  // Registered targets are admitted through their rows (never added again);
  // every step stays in the operation's owner and refusal epoch.
  const deliverToSeveral = useCallback(
    async (
      controller: Controller,
      threadId: string,
      entryId: string,
      targets: readonly CommentDeliveryTarget[],
      delivery: CommentDelivery,
      registered: Readonly<Record<string, string>> = {},
      live: () => boolean = epochOf(controller),
    ): Promise<CommentDeliverResult> => {
      if (!live()) {
        return { ok: false, error: { ...READ_ONLY, message: "Not sent: comments are read-only right now." } };
      }
      const current = controller.port;
      const admit = current.admitForDelivery;
      const record = current.recordReceipt;
      if (typeof admit !== "function" || typeof record !== "function") {
        return { ok: false, error: { message: "Not sent: this comment store cannot send to agents.", detail: null } };
      }
      const known = storeRef.current.threads.find((candidate) => candidate.thread.id === threadId);
      if (known?.sending[entryId] !== undefined) {
        return { ok: false, error: { message: "This comment is already being sent.", detail: null } };
      }
      const names = targets.map((target) => target.label).join(", ");
      updateThread(controller, threadId, (state) => ({
        ...state,
        sending: { ...state.sending, [entryId]: names },
        deliveryNotices: without(state.deliveryNotices, entryId),
      }));
      let admissionProblem: CommentNotice | null = null;
      /** A send dispatched whose receipt was not written: the epoch ended meanwhile. */
      let unrecorded: string | null = null;
      let unsettled = false;
      try {
        const chosen: { threadRecipientId: string; label: string }[] = [];
        for (const target of targets) {
          if (!live()) throw new CommentsPortError("failed", "Not sent: comments are read-only right now.");
          const row = registered[target.linkId];
          if (row) {
            chosen.push({ threadRecipientId: row, label: target.label });
            continue;
          }
          const added = await contained(() => current.addRecipient(threadId, target.recipient));
          controller.localRevision += 1;
          chosen.push({ threadRecipientId: added.id, label: target.label });
        }
        if (!live()) throw new CommentsPortError("failed", "Not sent: comments are read-only right now.");
        let admission: CommentAdmissionView;
        try {
          admission = await contained(() => admit.call(current, entryId, chosen));
        } catch (error) {
          const problem = failure(error);
          if (isStoreRefusal(problem)) latch(controller, problem);
          admissionProblem = notice("Not sent: Lens did not admit it for sending.", problem);
          throw error;
        }
        controller.localRevision += 1;
        for (const admitted of admission.recipients) {
          // Another epoch or owner stops here: nothing more is dispatched.
          if (!live()) {
            unsettled = true;
            break;
          }
          if (admitted.deliveryState === "accepted_by_bus") continue;
          const target = delivery.targets.find((candidate) => sameRecipient(candidate.recipient, admitted.recipient));
          const receipt: CommentReceiptInputView = target
            ? receiptFor(await sendThrough(delivery, target, { text: admitted.message, key: `lens-comment:${admitted.snapshotId}` }))
            : { state: "failed", detail: "The agent is no longer linked to this project." };
          if (receipt.state !== "accepted_by_bus") unsettled = true;
          if (!live()) {
            unsettled = true;
            unrecorded = receipt.state === "accepted_by_bus"
              ? `The provider accepted it for ${admitted.label} (${receipt.messageId}), but comments became read-only before Lens could save the receipt, so it is not shown as sent.`
              : "Comments became read-only before Lens could save what happened to this send.";
            break;
          }
          try {
            await contained(() => record.call(current, admitted.snapshotId, receipt));
            controller.localRevision += 1;
          } catch (error) {
            const problem = failure(error);
            unsettled = true;
            if (isStoreRefusal(problem)) {
              latch(controller, problem);
              break;
            }
          }
        }
      } catch (error) {
        if (!admissionProblem) {
          const problem = failure(error);
          if (isStoreRefusal(problem)) latch(controller, problem);
          admissionProblem = notice("Not sent: a recipient could not be added.", problem);
        }
      }
      updateThread(controller, threadId, (state) => ({
        ...state,
        sending: without(state.sending, entryId),
        deliveryNotices: admissionProblem
          ? {
              ...state.deliveryNotices,
              [entryId]: {
                summary: "Not sent",
                detail: admissionProblem.detail || admissionProblem.message,
                request: { kind: "several", targets },
              },
            }
          : unrecorded
            ? { ...state.deliveryNotices, [entryId]: { summary: "Receipt unavailable", detail: unrecorded, request: { kind: "several", targets } } }
            : without(state.deliveryNotices, entryId),
      }));
      void runRefresh(controller);
      if (admissionProblem) return { ok: false, error: admissionProblem };
      if (unsettled) return { ok: false, error: { message: "Not every recipient has a confirmed send; see each one.", detail: null } };
      return { ok: true, state: "accepted_by_bus" };
    },
    [epochOf, latch, runRefresh, updateThread],
  );

  // One append, bound to `controller` from its call to its follow-up refresh.
  // A latched owner dispatches nothing (a retained callback included).
  // With `send`, a saved comment is then sent to that target by the SAME
  // owner in the SAME refusal epoch (never by whichever owner is current
  // later); the save's result does not wait for the send, whose state shows
  // on the comment's row.
  const appendWith = useCallback(
    async (
      controller: Controller,
      threadId: string,
      body: string,
      send?: CommentSendIntent,
    ): Promise<CommentWriteResult> => {
      if (controller.refused) return { ok: false, threadId, error: READ_ONLY };
      const live = epochOf(controller);
      const current = controller.port;
      updateThread(controller, threadId, (state) => ({ ...state, busy: "append", error: null }));
      try {
        const entry = await contained(() => current.appendComment(threadId, body));
        controller.localRevision += 1;
        updateThread(controller, threadId, (state) => ({ ...withEntry(state, entry), busy: null }));
        void runRefresh(controller);
        if (send && send.targets.length && live()) {
          const registered = send.registered ?? {};
          if (send.targets.length === 1) {
            const target = send.targets[0]!;
            const row = registered[target.linkId];
            void deliverWith(
              controller, threadId, entry.id,
              row ? { kind: "retry", threadRecipientId: row, label: target.label, displayLabel: target.label } : { kind: "target", target },
              send.delivery, live,
            );
          } else {
            void deliverToSeveral(controller, threadId, entry.id, send.targets, send.delivery, registered, live);
          }
        }
        return { ok: true, threadId, entry };
      } catch (error) {
        const problem = failure(error);
        const message =
          problem.code === "thread_closed"
            ? "Not saved: this comment thread is closed. Reopen it to add a comment."
            : problem.code === "not_found"
              ? "Not saved: this comment thread or its subject no longer exists."
              : "Not saved.";
        const result: CommentNotice = notice(message, problem);
        updateThread(controller, threadId, (state) => ({ ...state, busy: null, error: result }));
        if (isStoreRefusal(problem)) latch(controller, problem);
        if (problem.code === "thread_closed" || problem.code === "not_found") {
          void runRefresh(controller);
        }
        return { ok: false, threadId, error: result };
      }
    },
    [deliverToSeveral, deliverWith, epochOf, latch, runRefresh, updateThread],
  );

  // An explicit, durable membership change (Bob 2026-11-24): "Add <name> to
  // thread" registers that exact identity; "Remove <name> from thread"
  // tombstones its row. Neither sends anything. The thread's membership is
  // unknown from the start of the write until a read started after it
  // settled returns: no default send on it meanwhile.
  const changeMembership = useCallback(
    async (threadId: string, write: (port: CommentsPort) => Promise<unknown>, failed: string): Promise<boolean> => {
      const controller = controllerRef.current;
      if (!controller || controller.disposed || controller.refused) return false;
      const current = controller.port;
      controller.memberOps.set(threadId, (controller.memberOps.get(threadId) ?? 0) + 1);
      bumpMembership(controller, [threadId]);
      updateThread(controller, threadId, (state) => ({ ...state, error: null }));
      try {
        await contained(() => write(current));
        controller.localRevision += 1;
        return true;
      } catch (error) {
        const problem = failure(error);
        if (isStoreRefusal(problem)) latch(controller, problem);
        updateThread(controller, threadId, (state) => ({ ...state, error: notice(failed, problem) }));
        return false;
      } finally {
        controller.memberOps.set(threadId, Math.max(0, (controller.memberOps.get(threadId) ?? 0) - 1));
        bumpMembership(controller, [threadId]);
        loadRecipients(controller, [threadId]);
      }
    },
    [bumpMembership, latch, loadRecipients, updateThread],
  );

  const addToThread = useCallback(
    (threadId: string, recipient: CommentRecipientInput, label: string) =>
      changeMembership(threadId, (port) => port.addRecipient(threadId, recipient), `Could not add ${label} to this thread.`),
    [changeMembership],
  );

  const removeFromThread = useCallback(
    (threadId: string, recipientId: string, label: string) =>
      changeMembership(threadId, (port) => port.removeRecipient(threadId, recipientId), `Could not remove ${label} from this thread.`),
    [changeMembership],
  );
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
      return appendWith(controller, threadId, body, send);
    },
    [appendWith],
  );

  // Open plus first comment is one operation of one owner: it holds the
  // owner's start lock and `openingThread` until the first append settles,
  // and its append goes to the port that opened the thread, even if the panel
  // has moved on (the caller still gets the outcome for its draft).
  const startThread = useCallback(
    async (body: string, send?: CommentSendIntent): Promise<CommentWriteResult> => {
      const controller = controllerRef.current;
      if (!controller || controller.disposed) {
        return { ok: false, threadId: null, error: { message: "Comments are not available.", detail: null } };
      }
      if (controller.refused) return { ok: false, threadId: null, error: READ_ONLY };
      if (controller.starting) {
        return {
          ok: false,
          threadId: null,
          error: { message: "A comment thread is already being started.", detail: null },
        };
      }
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
          const result = notice(
            problem.code === "not_found"
              ? "Not saved: this subject no longer exists."
              : "Could not start a comment thread.",
            problem,
          );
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
        // Who the new thread goes to is read at once (its first recipient may
        // have been registered with it): until then nothing is sent by default.
        loadRecipients(controller, [opened.id]);
        // Re-check before the chained dispatch: a refusal that arrived while
        // the open was out means the first comment is never sent.
        if (controller.refused) {
          updateThread(controller, opened.id, (state) => ({ ...state, error: READ_ONLY }));
          return { ok: false, threadId: opened.id, error: READ_ONLY };
        }
        return await appendWith(controller, opened.id, body, send);
      } finally {
        controller.starting = false;
        apply(controller, (state) => ({ ...state, openingThread: false }));
      }
    },
    [appendWith, apply, latch, loadRecipients, updateThread],
  );

  const deliver = useCallback(
    (
      threadId: string,
      entryId: string,
      request: CommentDeliveryRequest,
      delivery: CommentDelivery,
    ): Promise<CommentDeliverResult> => {
      const controller = controllerRef.current;
      if (!controller || controller.disposed) {
        return Promise.resolve({ ok: false, error: { message: "Comments are not available.", detail: null } });
      }
      return request.kind === "several"
        ? deliverToSeveral(controller, threadId, entryId, request.targets, delivery)
        : deliverWith(controller, threadId, entryId, request, delivery);
    },
    [deliverToSeveral, deliverWith],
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
    deliver,
    closeThread: (threadId: string) => setThreadState(threadId, "close"),
    reopenThread: (threadId: string) => setThreadState(threadId, "reopen"),
    addToThread,
    removeFromThread,
  };
}
