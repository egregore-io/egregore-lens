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
// Sending to agents ("this is just supposed to be a
// parser: check how many are mentioned, send them all in nexus") is one step
// after the save, under the same click: at that moment the owner and every
// @mention are resolved from the host's CURRENT delivery
// (`resolveCommentRecipients`) and the saved comment goes through
// `sendComment`: one ordinary Nexus send per recipient, with Nexus's own
// answer recorded and kept per comment for its row. Nothing is retried,
// frozen, admitted or retargeted here; delivery is Nexus's job.
import type { AttachmentRef } from "@/ports/attachments/AttachmentStore";
import { useCallback, useEffect, useReducer, useRef } from "react";
import { reportRendererFailure } from "@/lib/rendererLog";
import { humanErrorMessage } from "@/lib/humanErrors";
import { sameFiles } from "./commentDrafts";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import {
  CommentsPortError,
  type CommentAddressInput,
  type CommentCursor,
  type CommentEntryView,
  type CommentFilePlacement,
  type CommentRecipientInput,
  type CommentRecipientView,
  type CommentReplierView,
  type CommentLastSentView,
  type CommentSubjectInput,
  type CommentThreadPageView,
  type CommentThreadView,
  type CommentFileView,
  type CommentThreadsPageView,
  type CommentsPort,
} from "@/ports/comments/CommentsPort";
import { hostSend, newEntryOwnerPolicy, resolveCommentRecipients, sendComment, type CommentAddressing, type CommentSendOutcome } from "./sendComment";
import { discussionName, sayUnseen, sayUnsent } from "./unseenResult";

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
export type CommentNotice = { message: string; detail: string | null; code?: "store_unavailable" | "unavailable" };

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
 * A Send of a saved comment. Who it goes to is fixed at the click,
 * from the host's delivery at that moment: the owner (its exact id) then each agent the typed
 * text @mentions.
 */
export type CommentSendIntent = {
  /**
   * The host's delivery as shown at the click. Who gets the comment is decided by it alone: while the comment is
   * being saved the same panel can come to show another subject with another owner. The delivery itself refuses
   * an agent that cannot be reached any more.
   */
  delivery: CommentDelivery | null;
  /** What the person typed (before withOwnerLead), parsed for @mentions at Send. */
  typed: string;
  /** The specific entry selected with Reply, if any. */
  answered?: CommentEntryView;
  /** Whom the button named at the click. When nobody can be resolved any more, each is told to have got nothing. */
  shownTo?: readonly string[];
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
  /** The file these discussions were read for, from a store that names files by ID. */
  file: CommentFileView | null;
};

export type CommentWriteResult =
  | { ok: true; threadId: string; alias?: string; entry: CommentEntryView | null }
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
  /** Only this owner can retry the same unsaved first comment. */
  pendingStart?: { body: string; files: readonly AttachmentRef[]; placement: string | null; requestId: string };
  /** A standalone decision note uses this hook without a panel seat. */
  pendingAppend?: { threadId: string; body: string; files: readonly AttachmentRef[]; parent?: string; requestId: string };
  /** Latched by a `store_unavailable` refusal of any of this owner's operations. */
  refused: boolean;
  /** The last read found no such subject: one that finds it again opens it for writing. */
  gone: boolean;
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
    file: null,
  };
}

/** What a write that was not dispatched because of the latch answers. */
const READ_ONLY: CommentNotice = {
  message: "Not saved: comments are read-only right now.",
  detail: null,
  code: "store_unavailable",
};

/** The text stays in its box, so the person can go back to it. */
const unsaved = (controller: Controller, { detail }: CommentNotice) =>
  `Your comment on ${discussionName(controller.subject)} was not saved. The text is still there. ${detail ?? ""}`.trim();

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
 * A comment from the press on. What is saved, where, and who gets it is fixed in it, and saving and sending read
 * nothing else: the panel can show something else by then, or be gone.
 */
const NO_ATTACHMENTS: readonly AttachmentRef[] = Object.freeze([]);

export type CommentPost = Readonly<{
  controller: Controller;
  subject: CommentSubjectInput;
  body: string;
  /** Its files, in order. */
  files: readonly AttachmentRef[];
  /** The same for every try, so that it is saved once. */
  requestId: string;
  send?: CommentSendIntent & { addressing: CommentAddressing };
  /** Lens refused since the press, even if it allows again: nothing more is saved or sent. */
  refused: () => boolean;
  /** It may be sent: not refused, and still on the connection it was made on. */
  allowed: () => boolean;
}>;

/** It may not go on: it stops before its next step. */
const STOPPED: CommentNotice = {
  message: "Not saved: comments became read-only or belong to another connection now. Try again.",
  detail: null,
};

/** Why a saved comment was not handed to Nexus. */
const STOPPED_WORDS = "comments became read-only or belong to another connection now.";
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


/** The file at this place is not the one the person wrote about. */
const FILE_MOVED: CommentNotice = {
  message: "Not saved yet: this file was moved or replaced. Your text is kept. Look at the place again, then save.",
  detail: null,
};

const NOT_AVAILABLE: CommentNotice = { message: "Comments are not available.", detail: null };
const placementOf = (subject: CommentSubjectInput) => subject.kind === "file" ? JSON.stringify(subject.placement ?? null) : null;
const placeOf = (subject: CommentSubjectInput) => subject.kind === "file_range" ? JSON.stringify(subject.range) : placementOf(subject);

/**
 * Which file each path showed last, and at what place its comments were open.
 * `replaced`: another file is there since, so the next save at that place asks
 * to look first. It outlives a panel, as a draft does.
 */
type ShownFile = { file: CommentFileView; place: string | null; replaced: string | null };
const shownFiles = new WeakMap<CommentsPort, Map<string, ShownFile>>();
function shownFilesOf(port: CommentsPort): Map<string, ShownFile> {
  let shown = shownFiles.get(port);
  if (!shown) shownFiles.set(port, shown = new Map());
  return shown;
}

/** The file that is shown now is another one than before, or in another project. No project is known too. */
function otherFile(before: CommentFileView, now: CommentFileView): boolean {
  return before.target !== now.target || before.renames !== now.renames || before.projectId !== now.projectId
    || (before.fileId !== null && before.fileId !== now.fileId);
}

/** The margin can show a file before the panel's first read returns. A margin
 * refresh must not clear the placement where someone has started typing. */
export function rememberShownFile(port: CommentsPort, subject: CommentSubjectInput, file: CommentFileView, panel = false) {
  const identity = subjectIdentity(port, subject);
  const shown = shownFilesOf(port);
  const before = shown.get(identity);
  shown.set(identity, {
    file, place: panel || !before ? placementOf(subject) : before.place,
    replaced: before && otherFile(before.file, file) ? before.place : before?.replaced ?? null,
  });
}

/** What a refused thread open says (the first comment of a new thread). */
export function openFailureNotice(problem: CommentsPortError): CommentNotice {
  if (problem.code === "file_moved") return FILE_MOVED;
  if (problem.code === "selection_changed") {
    return { message: "This file changed since you selected the text. Select it again; your comment is kept.", detail: null };
  }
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

  // A placement can be selected before the panel's first read completes.
  // Bind it to the file already visible in the reader at the time of the pick.
  const placement = placementOf(subject);
  useEffect(() => {
    if (!port || mode !== "panel" || placement === null || placement === "null") return;
    const shown = shownFilesOf(port).get(identity);
    if (shown) shown.place = placement;
  }, [port, identity, placement, mode]);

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
            if (problem.code === "not_found") controller.gone = true;
            apply(controller, (state) => ({
              ...state,
              phase: "ready",
              // Nexus or its plugin is away. What was read before stays, and a quiet line says why nothing is new.
              loadError: problem.code === "unavailable" && state.threads.length
                ? { message: problem.message, detail: null, code: "unavailable" } : notice("Could not load comments.", problem),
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
          if (result.file) rememberShownFile(controller.port, controller.subject, result.file, true);
          const back = controller.gone;
          controller.gone = false;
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
              unavailable: back ? false : state.unavailable,
              storeUnavailable: recovers ? null : state.storeUnavailable,
              olderThreads: result.olderThreads,
              hasOlderMatch: nextHasOlderMatch,
              threads,
              lastSent: result.lastSent ?? null,
              subjectClosed: result.subjectClosed ?? null,
              file: result.file ?? null,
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
      gone: false,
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
      }, controller.subject);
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

  // The last port this panel had. It stays when the panel is gone.
  const portNow = useRef(port);
  portNow.current = port;
  const prepare = useCallback((body: string, send?: CommentSendIntent, requestId?: string, files: readonly AttachmentRef[] = NO_ATTACHMENTS): CommentPost | null => {
    const controller = controllerRef.current;
    if (!controller || controller.disposed) return null;
    const { subject, pendingStart: pending, refusalSeq } = controller;
    const { file } = storeRef.current;
    const refused = () => controller.refused || controller.refusalSeq !== refusalSeq;
    return {
      controller, body, files, refused,
      subject: (subject.kind === "file" || subject.kind === "file_range") && file ? { ...subject, seen: file } : subject,
      requestId: requestId ?? (pending?.body === body && sameFiles(pending.files, files) && pending.placement === placeOf(subject) ? pending.requestId
        : crypto.randomUUID().replaceAll("-", "")),
      ...(send ? { send: { ...send, addressing: resolveCommentRecipients(send.delivery, send.typed, send.answered, newEntryOwnerPolicy(subject.kind)) } } : {}),
      allowed: () => !refused() && portNow.current === controller.port,
    };
  }, []);

  // The Send that follows a save: one send per recipient through `sendComment`, the outcomes kept for the row.
  const sendSaved = useCallback(
    async (post: CommentPost, threadId: string, entryId: string): Promise<CommentSendOutcome[]> => {
      const { controller, subject, send, allowed } = post;
      if (!send) return [];
      const { delivery, addressing, shownTo, voiceContext } = send;
      const keep = (outcomes: CommentSendOutcome[]) => {
        if (controller.disposed) sayUnsent(discussionName(subject), outcomes);
        updateThread(controller, threadId, (state) => ({
          ...state,
          sending: without(state.sending, entryId),
          sendOutcomes: { ...state.sendOutcomes, [entryId]: outcomes },
        }));
        return outcomes;
      };
      if (!delivery || (!addressing.recipients.length && !addressing.unreachable.length)) {
        const error = `Not sent: ${delivery?.unavailableReason ?? "agents cannot be reached right now."}`;
        return shownTo?.length ? keep(shownTo.map((label) => ({ label, role: "mention", ok: false, error }))) : [];
      }
      const names = addressing.recipients.map(({ target }) => target.label).join(", ");
      if (names) {
        updateThread(controller, threadId, (state) => ({ ...state, sending: { ...state.sending, [entryId]: names } }));
      }
      let outcomes: CommentSendOutcome[];
      try {
        outcomes = await sendComment({
          port: controller.port, delivery, entryId, addressing, voiceContext,
          ticketId: subject.kind === "task" ? subject.taskId : undefined,
          stopped: () => (allowed() ? null : NOT_SENT_STOPPED),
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

  /** Send a stored comment to one that it did not reach. It goes out under the number it has. */
  const sendAgain = useCallback(async (threadId: string, entryId: string, to: CommentAddressInput) => {
    const controller = controllerRef.current;
    const deliver = controller?.port.deliverEntry;
    if (!controller || controller.disposed || !deliver) return;
    updateThread(controller, threadId, (state) => ({ ...state, sending: { ...state.sending, [entryId]: to.label } }));
    const outcome: CommentSendOutcome = await contained(() => deliver(entryId, { recipients: [to] })).then(([answer]) => ({
      label: to.label, role: "mention", ok: answer?.state === "sent", error: answer?.state === "sent" ? null : answer?.detail ?? "",
      ...(answer?.state === "refused" || answer?.state === "sent" ? {} : { pending: true as const }),
    }), (error) => ({ label: to.label, role: "mention", ok: false, error: failure(error).message, ...(failure(error).code === "unavailable" ? { pending: true as const } : {}) }));
    updateThread(controller, threadId, (state) => ({ ...state, sending: without(state.sending, entryId),
      sendOutcomes: { ...state.sendOutcomes, [entryId]: [...(state.sendOutcomes[entryId] ?? []).filter(({ label }) => label !== to.label), outcome] } }));
    controller.localRevision += 1;
    void runRefresh(controller);
  }, [runRefresh, updateThread]);

  // The save's result does not wait for the send, whose outcome shows on the comment's row.
  const appendPost = useCallback(
    async (post: CommentPost, threadId: string, answers?: { address: string }): Promise<CommentWriteResult> => {
      const { controller, body, files, send } = post;
      if (controller.refused) return { ok: false, threadId, error: READ_ONLY };
      if (post.refused()) return { ok: false, threadId, error: STOPPED };
      const current = controller.port;
      updateThread(controller, threadId, (state) => ({ ...state, busy: "append", error: null }));
      try {
        const goes = send && hostSend(current, send.addressing, send.voiceContext);
        const entry = await contained(() => files.length
          ? current.appendComment(threadId, body, answers, post.requestId, goes || undefined, files)
          : current.openWithEntry
          ? goes ? current.appendComment(threadId, body, answers, post.requestId, goes) : current.appendComment(threadId, body, answers, post.requestId)
          : answers ? current.appendComment(threadId, body, answers) : current.appendComment(threadId, body));
        controller.localRevision += 1;
        updateThread(controller, threadId, (state) => ({ ...withEntry(state, entry), busy: null }));
        void runRefresh(controller);
        if (send) {
          // Always started (an optional `onSent` must never skip the send itself).
          const sent = sendSaved(post, threadId, entry.id);
          send.onSent?.(sent);
        }
        return { ok: true, threadId, entry };
      } catch (error) {
        const problem = failure(error);
        const result = appendFailureNotice(problem);
        updateThread(controller, threadId, (state) => ({ ...state, busy: null, error: result }));
        if (controller.disposed) sayUnseen(unsaved(controller, result));
        if (isStoreRefusal(problem)) latch(controller, problem);
        if (problem.code === "thread_closed" || problem.code === "not_found") {
          void runRefresh(controller);
        }
        return { ok: false, threadId, error: result };
      }
    },
    [latch, runRefresh, sendSaved, updateThread],
  );

  const appendTo = useCallback(
    async (threadId: string, body: string, send?: CommentSendIntent, answers?: { address: string }, requestId?: string,
      files: readonly AttachmentRef[] = NO_ATTACHMENTS): Promise<CommentWriteResult> => {
      const pending = controllerRef.current?.pendingAppend;
      const parent = answers?.address;
      const retry = pending?.threadId === threadId && pending.body === body && pending.parent === parent
        && sameFiles(pending.files, files);
      const post = prepare(body, send, requestId ?? (retry ? pending.requestId : crypto.randomUUID().replaceAll("-", "")), files);
      if (!post) return { ok: false, threadId, error: NOT_AVAILABLE };
      if (!requestId) post.controller.pendingAppend = { threadId, body, files, parent, requestId: post.requestId };
      const result = await appendPost(post, threadId, answers);
      if (result.ok && post.controller.pendingAppend?.requestId === post.requestId) post.controller.pendingAppend = undefined;
      return result;
    },
    [appendPost, prepare],
  );

  /** The person was told that another file is there. It is read now, and the next save is for that one. */
  const lookAgain = useCallback(async (controller: Controller) => {
    await runRefresh(controller);
    const now = shownFilesOf(controller.port).get(controller.identity);
    if (now) now.replaced = null;
  }, [runRefresh]);

  // Open plus first comment is one operation: it holds `openingThread` until the comment is saved. On older ports the
  // comment is a step of its own. `movedTo`: where the text of the comment's place was found again.
  const savePost = useCallback(
    async (post: CommentPost, movedTo?: CommentFilePlacement | null): Promise<CommentWriteResult> => {
      const { controller, body, files, requestId, send } = post;
      if (controller.refused) return { ok: false, threadId: null, error: READ_ONLY };
      if (post.refused()) return { ok: false, threadId: null, error: STOPPED };
      if (controller.starting) {
        return {
          ok: false,
          threadId: null,
          error: { message: "A comment thread is already being started.", detail: null },
        };
      }
      const shown = shownFilesOf(controller.port).get(controller.identity);
      const replaced = shown?.replaced ?? null;
      if (shown) shown.replaced = null;
      // What names a commit is about the file of that commit, whatever is on the disk now.
      const atRevision = post.subject.kind === "file" && !!post.subject.placement?.revision;
      if (!atRevision && replaced !== null && replaced === placementOf(post.subject)) {
        apply(controller, (state) => ({ ...state, newThreadError: FILE_MOVED }));
        await lookAgain(controller);
        return { ok: false, threadId: null, error: FILE_MOVED };
      }
      controller.starting = true;
      const current = controller.port;
      const subject = movedTo && post.subject.kind === "file" ? { ...post.subject, placement: movedTo } : post.subject;
      apply(controller, (state) => ({ ...state, openingThread: true, newThreadError: null }));
      try {
        let opened: CommentThreadView;
        let first: CommentEntryView | undefined;
        try {
          if (current.openWithEntry) {
            const goes = send && hostSend(current, send.addressing, send.voiceContext);
            controller.pendingStart = { body, files, placement: placeOf(post.subject), requestId };
            const saved = await (files.length
              ? current.openWithEntry(subject, body, requestId, goes || undefined, files)
              : current.openWithEntry(subject, body, requestId, ...(goes ? [goes] as const : [])));
            opened = saved.thread;
            first = saved.entry;
            controller.pendingStart = undefined;
          } else {
            opened = await contained(() => current.openThread(subject));
          }
        } catch (error) {
          const problem = failure(error);
          const result = openFailureNotice(problem);
          apply(controller, (state) => ({
            ...state,
            newThreadError: result,
            unavailable: state.unavailable || problem.code === "not_found",
          }));
          if (controller.disposed) sayUnseen(unsaved(controller, result));
          if (isStoreRefusal(problem)) latch(controller, problem);
          if (problem.code === "file_moved") await lookAgain(controller);
          return { ok: false, threadId: null, error: result };
        }
        // The open was dispatched, so its result stands.
        controller.localRevision += 1;
        apply(controller, (state) => ({
          ...state,
          threads: [
            first ? withEntry(state.threads.find(row => row.thread.id === opened.id) ?? freshThread(opened), first)
              : freshThread(opened),
            ...state.threads.filter((thread) => thread.thread.id !== opened.id),
          ],
        }));
        if (first) {
          // The note is already committed. A later refusal can only stop delivery.
          void runRefresh(controller);
          if (send) {
            const sent = sendSaved(post, opened.id, first.id);
            send.onSent?.(sent);
          }
          return { ok: true, threadId: opened.id, alias: opened.alias, entry: first };
        }
        // Its recipient rows (display data) are read at once.
        loadRecipients(controller, [opened.id]);
        if (post.refused()) {
          const stopped = controller.refused ? READ_ONLY : STOPPED;
          updateThread(controller, opened.id, (state) => ({ ...state, error: stopped }));
          if (controller.disposed) sayUnseen(unsaved(controller, stopped));
          return { ok: false, threadId: opened.id, error: stopped };
        }
        return await appendPost(post, opened.id);
      } finally {
        controller.starting = false;
        apply(controller, (state) => ({ ...state, openingThread: false }));
      }
    },
    [appendPost, apply, latch, loadRecipients, lookAgain, runRefresh, sendSaved, updateThread],
  );
  const startThread = useCallback((body: string, send?: CommentSendIntent, files?: readonly AttachmentRef[]): Promise<CommentWriteResult> => {
    const post = prepare(body, send, undefined, files);
    return post ? savePost(post) : Promise.resolve({ ok: false, threadId: null, error: NOT_AVAILABLE });
  }, [prepare, savePost]);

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
        if (controller.disposed) {
          sayUnseen(`The discussion on ${discussionName(controller.subject)} could not be ${next === "close" ? "closed" : "reopened"}. ${problem.message}`);
        }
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
    sendAgain,
    startThread,
    prepare,
    savePost,
    closeThread: (threadId: string) => setThreadState(threadId, "close"),
    reopenThread: (threadId: string) => setThreadState(threadId, "reopen"),
  };
}
