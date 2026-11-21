// One subject's comment threads, through the comments port (C40).
//
// State belongs to one subject identity (`kind|key`). A subject change starts
// a new controller; every answer that arrives for an older controller, for a
// cursor the list has moved past, or after a newer request for the same list
// is dropped. Refreshes are single-flight with one trailing read, follow the
// port's change events for this subject, and never apply a read that started
// before a local write landed. Every port call is contained: a rejection or a
// synchronous throw becomes an inline error, never an exception in the host.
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

export type CommentNotice = { message: string; detail: string | null };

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
  unavailable: boolean;
  newThreadError: CommentNotice | null;
  openingThread: boolean;
};

export type CommentWriteResult =
  | { ok: true; threadId: string; entry: CommentEntryView | null }
  | { ok: false; threadId: string | null; error: CommentNotice };

type Controller = {
  identity: string;
  disposed: boolean;
  inFlight: boolean;
  again: boolean;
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
    newThreadError: null,
    openingThread: false,
  };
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
  return { message, detail: error.message || null };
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
  const portRef = useRef(port);
  portRef.current = port;
  const subjectRef = useRef(subject);
  subjectRef.current = subject;
  const controllerRef = useRef<Controller | null>(null);

  const apply = useCallback(
    (controller: Controller, update: (state: CommentPanelState) => CommentPanelState) => {
      if (controller.disposed || controllerRef.current !== controller) return;
      if (storeRef.current.identity !== controller.identity) return;
      let next: CommentPanelState;
      try {
        next = update(storeRef.current);
      } catch (error) {
        // An answer the panel cannot read (a malformed page) is a load
        // error, not an exception in the host.
        console.warn("Comment threads could not apply an answer.", error);
        next = {
          ...storeRef.current,
          phase: "ready",
          loadError: notice("Comments could not be read.", failure(error)),
        };
      }
      if (next === storeRef.current) return;
      storeRef.current = next;
      rerender();
    },
    [],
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
      const current = portRef.current;
      if (!current) return;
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
            if (controller.recipientsSeq.get(threadId) !== seq) return;
            updateThread(controller, threadId, (thread) => ({
              ...thread,
              recipientsLoaded: true,
              recipientsError: failure(error).message,
            }));
          },
        );
      }
    },
    [updateThread],
  );

  const runRefresh = useCallback(
    async (controller: Controller, recipientsFor: "missing" | "all" = "missing") => {
      const current = portRef.current;
      if (!current || controller.disposed) return;
      if (controller.inFlight) {
        controller.again = true;
        return;
      }
      controller.inFlight = true;
      try {
        do {
          controller.again = false;
          const startedAt = controller.localRevision;
          const loaded = storeRef.current.threads.length;
          let page;
          try {
            page = await contained(() =>
              current.listThreads(subjectRef.current, {
                entryLimit: ENTRY_PAGE_SIZE,
                threadLimit: Math.max(THREAD_PAGE_SIZE, loaded),
              }),
            );
          } catch (error) {
            const problem = failure(error);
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
            controller.again = true;
            continue;
          }
          const result = page;
          apply(controller, (state) => {
            const previous = new Map(state.threads.map((thread) => [thread.thread.id, thread]));
            return {
              ...state,
              phase: "ready",
              loadError: null,
              olderThreads: result.olderThreads,
              threads: result.threads.map((threadPage) => {
                const before = previous.get(threadPage.thread.id);
                const merged = mergeEntries(before, threadPage);
                return before
                  ? { ...before, thread: threadPage.thread, ...merged }
                  : { ...freshThread(threadPage.thread, threadPage), ...merged };
              }),
            };
          });
          const ids = storeRef.current.threads
            .filter((thread) => recipientsFor === "all" || !thread.recipientsLoaded)
            .map((thread) => thread.thread.id);
          loadRecipients(controller, ids);
        } while (controller.again && !controller.disposed);
      } finally {
        controller.inFlight = false;
      }
    },
    [apply, loadRecipients],
  );

  useEffect(() => {
    const controller: Controller = {
      identity,
      disposed: false,
      inFlight: false,
      again: false,
      localRevision: 0,
      olderThreadsSeq: 0,
      olderEntriesSeq: new Map(),
      recipientsSeq: new Map(),
    };
    controllerRef.current = controller;
    storeRef.current = initialState(identity, port);
    rerender();
    if (!port) {
      return () => {
        controller.disposed = true;
      };
    }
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
  }, [apply, identity, port, runRefresh]);

  const loadOlderThreads = useCallback(async () => {
    const controller = controllerRef.current;
    const current = portRef.current;
    const cursor = storeRef.current.olderThreads;
    if (!controller || !current || cursor === null || storeRef.current.loadingOlderThreads) return;
    controller.olderThreadsSeq += 1;
    const seq = controller.olderThreadsSeq;
    apply(controller, (state) => ({ ...state, loadingOlderThreads: true }));
    try {
      const page = await contained(() =>
        current.listThreads(subjectRef.current, {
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
      if (seq !== controller.olderThreadsSeq) return;
      const problem = failure(error);
      apply(controller, (state) => ({
        ...state,
        loadingOlderThreads: false,
        loadError: notice("Could not load older threads.", problem),
      }));
    }
  }, [apply, loadRecipients]);

  const loadOlderEntries = useCallback(
    async (threadId: string) => {
      const controller = controllerRef.current;
      const current = portRef.current;
      const thread = storeRef.current.threads.find((candidate) => candidate.thread.id === threadId);
      const cursor = thread?.olderEntries ?? null;
      if (!controller || !current || !thread || cursor === null || thread.loadingOlder) return;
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
        if (controller.olderEntriesSeq.get(threadId) !== seq) return;
        const problem = failure(error);
        updateThread(controller, threadId, (state) => ({
          ...state,
          loadingOlder: false,
          error: notice("Could not load earlier comments.", problem),
        }));
      }
    },
    [updateThread],
  );

  const appendTo = useCallback(
    async (threadId: string, body: string): Promise<CommentWriteResult> => {
      const controller = controllerRef.current;
      const current = portRef.current;
      if (!controller || !current) {
        return { ok: false, threadId, error: { message: "Comments are not available.", detail: null } };
      }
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
        if (problem.code === "thread_closed" || problem.code === "not_found") {
          void runRefresh(controller);
        }
        return { ok: false, threadId, error: result };
      }
    },
    [runRefresh, updateThread],
  );

  const startThread = useCallback(
    async (body: string): Promise<CommentWriteResult> => {
      const controller = controllerRef.current;
      const current = portRef.current;
      if (!controller || !current) {
        return { ok: false, threadId: null, error: { message: "Comments are not available.", detail: null } };
      }
      apply(controller, (state) => ({ ...state, openingThread: true, newThreadError: null }));
      let opened: CommentThreadView;
      try {
        opened = await contained(() => current.openThread(subjectRef.current));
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
          openingThread: false,
          newThreadError: result,
          unavailable: state.unavailable || problem.code === "not_found",
        }));
        return { ok: false, threadId: null, error: result };
      }
      controller.localRevision += 1;
      apply(controller, (state) => ({
        ...state,
        openingThread: false,
        threads: [
          freshThread(opened),
          ...state.threads.filter((thread) => thread.thread.id !== opened.id),
        ],
      }));
      return appendTo(opened.id, body);
    },
    [appendTo, apply],
  );

  const setThreadState = useCallback(
    async (threadId: string, next: "close" | "reopen"): Promise<boolean> => {
      const controller = controllerRef.current;
      const current = portRef.current;
      if (!controller || !current) return false;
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
        return false;
      }
    },
    [runRefresh, updateThread],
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
