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
import { useCallback, useEffect, useReducer, useRef } from "react";
import {
  CommentsPortError,
  type CommentCursor,
  type CommentEntryView,
  type CommentRecipientView,
  type CommentSubjectInput,
  type CommentThreadPageView,
  type CommentThreadView,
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
  recipientsLoaded: boolean;
  recipientsError: string | null;
  error: CommentNotice | null;
  busy: "append" | "close" | "reopen" | null;
};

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
    recipientsLoaded: false,
    recipientsError: null,
    error: null,
    busy: null,
  };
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

  const loadRecipients = useCallback(
    (controller: Controller, threadIds: readonly string[]) => {
      if (controller.disposed) return;
      const current = controller.port;
      for (const threadId of threadIds) {
        const seq = (controller.recipientsSeq.get(threadId) ?? 0) + 1;
        controller.recipientsSeq.set(threadId, seq);
        void contained(() => current.listRecipients(threadId)).then(
          (recipients) => {
            if (controller.recipientsSeq.get(threadId) !== seq) return;
            updateThread(controller, threadId, (thread) => ({
              ...thread,
              recipients: recipients.filter((recipient) => !recipient.removed),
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
          let page;
          try {
            page = await contained(() =>
              current.listThreads(controller.subject, {
                entryLimit: ENTRY_PAGE_SIZE,
                threadLimit: Math.max(THREAD_PAGE_SIZE, loaded),
              }),
            );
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
        const recipientsChanged =
          change.change === null || change.change.startsWith("recipient_");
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
  }, [apply, identity, port, runRefresh]);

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
          : notice("Could not load older threads.", problem),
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

  // One append, bound to `controller` from its call to its follow-up refresh.
  // A latched owner dispatches nothing (a retained callback included).
  const appendWith = useCallback(
    async (controller: Controller, threadId: string, body: string): Promise<CommentWriteResult> => {
      if (controller.refused) return { ok: false, threadId, error: READ_ONLY };
      const current = controller.port;
      updateThread(controller, threadId, (state) => ({ ...state, busy: "append", error: null }));
      try {
        const entry = await contained(() => current.appendComment(threadId, body));
        controller.localRevision += 1;
        updateThread(controller, threadId, (state) => ({ ...withEntry(state, entry), busy: null }));
        void runRefresh(controller);
        return { ok: true, threadId, entry };
      } catch (error) {
        const problem = failure(error);
        const message =
          problem.code === "thread_closed"
            ? "Not saved: this thread is closed. Reopen it to add a comment."
            : problem.code === "not_found"
              ? "Not saved: this thread or its subject no longer exists."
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
    [latch, runRefresh, updateThread],
  );

  const appendTo = useCallback(
    (threadId: string, body: string): Promise<CommentWriteResult> => {
      const controller = controllerRef.current;
      if (!controller || controller.disposed) {
        return Promise.resolve({
          ok: false,
          threadId,
          error: { message: "Comments are not available.", detail: null },
        });
      }
      return appendWith(controller, threadId, body);
    },
    [appendWith],
  );

  // Open plus first comment is one operation of one owner: it holds the
  // owner's start lock and `openingThread` until the first append settles,
  // and its append goes to the port that opened the thread, even if the panel
  // has moved on (the caller still gets the outcome for its draft).
  const startThread = useCallback(
    async (body: string): Promise<CommentWriteResult> => {
      const controller = controllerRef.current;
      if (!controller || controller.disposed) {
        return { ok: false, threadId: null, error: { message: "Comments are not available.", detail: null } };
      }
      if (controller.refused) return { ok: false, threadId: null, error: READ_ONLY };
      if (controller.starting) {
        return {
          ok: false,
          threadId: null,
          error: { message: "A thread is already being started.", detail: null },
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
              : "Could not start a thread.",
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
        // Re-check before the chained dispatch: a refusal that arrived while
        // the open was out means the first comment is never sent.
        if (controller.refused) {
          updateThread(controller, opened.id, (state) => ({ ...state, error: READ_ONLY }));
          return { ok: false, threadId: opened.id, error: READ_ONLY };
        }
        return await appendWith(controller, opened.id, body);
      } finally {
        controller.starting = false;
        apply(controller, (state) => ({ ...state, openingThread: false }));
      }
    },
    [appendWith, apply, latch, updateThread],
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
          error: notice(next === "close" ? "Could not close the thread." : "Could not reopen the thread.", problem),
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
    closeThread: (threadId: string) => setThreadState(threadId, "close"),
    reopenThread: (threadId: string) => setThreadState(threadId, "reopen"),
  };
}
