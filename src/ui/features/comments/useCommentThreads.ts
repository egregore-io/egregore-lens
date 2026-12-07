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
  directAgentRecipient,
  fileOwnerRecipient,
  isDirectAgentRecipient,
  isFileOwnerRecipient,
  type CommentCursor,
  type CommentAdmissionView,
  type CommentDeliveryView,
  type CommentEntryView,
  type CommentFileOwnerEndpoint,
  type CommentReceiptInputView,
  type CommentRecipientInput,
  type CommentRecipientView,
  type CommentReplierView,
  type CommentLastSentView,
  type CommentLinkProof,
  type CommentWritePreconditions,
  type CommentSubjectInput,
  type CommentThreadPageView,
  type CommentThreadView,
  type CommentThreadsPageView,
  type CommentsPort,
  type DeliveringCommentsPort,
} from "@/ports/comments/CommentsPort";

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
   * nothing is sent on the thread by default (the explicit-choice cut, Bravo
   * 2026-11-24).
   */
  membershipKnown: boolean;
  /**
   * The last read also reported removed records (a context read): only then
   * does "no removed record" prove that the manager or the assignee was not
   * removed from the thread. An active-only read proves nothing about removals.
   */
  removalsKnown: boolean;
  recipientsLoaded: boolean;
  recipientsError: string | null;
  error: CommentNotice | null;
  busy: "append" | "close" | "reopen" | null;
  /** Comments being sent to an agent right now: comment id → the target's label. */
  sending: Readonly<Record<string, string>>;
  /** A send's outcome that is not a receipt (refused admission, unsaved receipt): comment id → notice. */
  deliveryNotices: Readonly<Record<string, CommentDeliveryIssue>>;
  /**
   * In a send to several, one admitted recipient's outcome that is not a
   * receipt (its receipt could not be written): comment id → thread
   * recipient row → notice. Retried for that recipient only.
   */
  recipientNotices: Readonly<Record<string, Readonly<Record<string, CommentDeliveryIssue>>>>;
};

/**
 * The membership a send's audience was chosen from, captured at the CLICK:
 * the thread's membership generation then (-1: not known then), its
 * registered rows and (when they were read) its removed rows. A new thread's
 * baseline is empty from its creation.
 */
export type CommentMembershipBaseline = {
  readonly threadId: string;
  readonly gen: number;
  readonly active: readonly string[];
  readonly removed: readonly string[] | null;
};

/**
 * What a send that did not reach admission keeps for its Retry: the
 * ORIGINAL click's membership baseline and the rows that click registered
 * itself. No admission existed to freeze, so a Retry is checked against them
 * again and, if the thread changed since, asks for a current choice.
 */
type PreAdmission = { baseline?: CommentMembershipBaseline; own?: readonly string[] };

/** What to send a saved comment to: a target now, or the recipient it was admitted for. */
export type CommentDeliveryRequest =
  | ({ kind: "target"; target: CommentDeliveryTarget } & PreAdmission)
  /**
   * A registered row's NEW admission: its first send, or a Retry before it
   * was admitted. It carries the exact link chosen at the click (link id and
   * identity) into every store write, never just the row (explicit-choice
   * successor 4, Bravo 2026-11-24).
   */
  | ({ kind: "member"; threadRecipientId: string; target: CommentDeliveryTarget } & PreAdmission)
  /** A frozen admission's replay for one admitted recipient (no new link is chosen). */
  | ({ kind: "retry"; threadRecipientId: string; snapshotId?: string; label: string; displayLabel: string } & PreAdmission)
  /** A standalone file's admitted endpoint and key, independent of its current owner. */
  | ({ kind: "file-owner-retry"; snapshotId: string; recipient: CommentRecipientInput;
      label: string; displayLabel: string } & PreAdmission)
  /** A direct unlinked roster recipient's admitted endpoint and key (T-1073 / T-1055). */
  | ({ kind: "direct-retry"; snapshotId: string; recipient: CommentRecipientInput;
      label: string; displayLabel: string } & PreAdmission)
  /**
   * An explicit choice of several (an admission that did not complete is
   * retried for all of them). `registered` keeps the rows already registered
   * for them (link id → row): a retry admits through those rows and never
   * adds anyone again.
   */
  | ({ kind: "several"; targets: readonly CommentDeliveryTarget[]; registered?: Readonly<Record<string, string>> } & PreAdmission);

export type CommentDeliveryIssue = {
  summary: "Not sent" | "Receipt unavailable";
  detail: string;
  /** What Retry sends; `null`: no retry (choose again, from the row's current actions). */
  request: CommentDeliveryRequest | null;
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
  /**
   * The host's CURRENT roster (not the one at the click): whether this exact
   * link (link id and identity) is still linked to the project. Checked for
   * the WHOLE chosen set before every new registration or admission; omitted:
   * not checked here (the store still checks the links each write carries).
   */
  linked?: (target: CommentDeliveryTarget) => boolean;
  /**
   * Told the send's own outcome once the comment is saved and its send
   * starts (or is stopped before it starts): for a host that reports the
   * send itself (the decision note sender). The panel's rows show it anyway.
   */
  onSent?: (sent: Promise<CommentDeliverResult>) => void;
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
  /** Per thread: bumped by every membership change, so only a read started after it settles. */
  memberGen: Map<string, number>;
  /** Per thread: membership writes (Add, Remove) running now. */
  memberOps: Map<string, number>;
  /**
   * Per thread: the LOCAL membership-write generation, bumped when any
   * membership write of this panel starts and when it settles (an Add or
   * Remove, or a send's registration), whether or not it succeeded or
   * announced anything. A proof read pending across a bump is renewed.
   */
  memberLocal: Map<string, number>;
  /** The sends now relying on a thread's membership: what each has seen announced (bounded). */
  memberWatches: Set<MemberWatch>;
};

/**
 * One send's view of the membership changes announced on its thread while it
 * runs (from its first check to its admission): the row a `recipient_added`
 * names, else `null` (any other change, or one naming no row). Only the
 * rows the send registered itself are its own; anything else stops it.
 * Bounded: past WATCH_MAX changes it has overflowed, which proves nothing.
 * It ends with the send, so nothing is kept for the panel's lifetime.
 */
type MemberWatch = { threadId: string; names: Array<string | null>; overflow: boolean };

const WATCH_MAX = 64;

/** How many times a proof read is renewed when only a local write ran across it. */
const PROOF_READS = 3;

/**
 * A membership write of this panel starts: the local generation moves now,
 * and again when the returned settle is called (once, when it settles,
 * whatever its outcome).
 */
function startLocalWrite(controller: Controller, threadId: string): () => void {
  const bump = () => controller.memberLocal.set(threadId, (controller.memberLocal.get(threadId) ?? 0) + 1);
  bump();
  return bump;
}

/** Anything announced on the watched thread that is not one of the send's own registrations. */
function foreignChange(watch: MemberWatch | null, own: readonly string[]): boolean {
  if (!watch) return false;
  return watch.overflow || watch.names.some((name) => name === null || !own.includes(name));
}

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
    membershipKnown: false,
    removalsKnown: false,
    recipientsLoaded: false,
    recipientsError: null,
    error: null,
    busy: null,
    sending: {},
    deliveryNotices: {},
    recipientNotices: {},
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
  const memberMoved =
    (controller.memberGen.get(threadId) ?? 0) !== (startedMemberGen.get(threadId) ?? 0) ||
    (controller.memberOps.get(threadId) ?? 0) > 0;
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
      membershipKnown: true,
      removalsKnown: true,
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
 * append, registration, admission, dispatch and receipt (Bravo 2026-11-24): its
 * owner and refusal epoch (`live`), and the membership the audience was
 * chosen from (`membership`: that thread's membership generation at the
 * click). Nothing re-reads the current boolean or starts a fresh epoch later.
 */
type Authority = {
  /** The click's owner is still current, in the same refusal epoch: what may add, admit, dispatch or record. */
  live: () => boolean;
  /**
   * No refusal since the click (even one followed by a recovery): what may
   * still SAVE the comment, on the port it was started on, after the panel
   * moved on (the person's text is kept; nothing is sent).
   */
  unrefused: () => boolean;
  /**
   * The membership the audience was chosen from, captured at the click;
   * `null`: the audience does not rest on the thread's membership (Save only,
   * a frozen admission).
   */
  membership: CommentMembershipBaseline | null;
  /**
   * Separate click-time membership baseline captured BEFORE any await for
   * admitted retries (L5): ordinary unchanged frozen replays do not consult it,
   * but automatic relaunch-healing registers a new recipient/retarget and MUST
   * prove membership against it both after waits and in the atomic store write.
   */
  healMembership?: CommentMembershipBaseline | null;
  /** Rows this very click registered itself before this step (a Retry's own earlier adds). */
  own?: readonly string[];
  /** The host's current roster check (see CommentSendIntent). */
  linked?: (target: CommentDeliveryTarget) => boolean;
};

/** The click's owner and refusal epoch, taken BEFORE any await (a host's preflight check included). */
export type CommentClickAuthority = { readonly live: () => boolean; readonly unrefused: () => boolean; readonly token: object };

/** The membership a send was chosen from changed (or was never known): nothing is added or sent. */
const MEMBERSHIP_CHANGED =
  "Not sent: who this thread goes to changed before it was sent. Choose who it goes to again.";

/** The picked link is no longer linked to the project (the host's current roster): nothing is added or sent. */
const LINK_GONE = (label: string) => `Not sent: ${label} is no longer linked to this project. Choose who it goes to again.`;

/** The store found a chosen link replaced or unlinked since the click: nothing was added or admitted. */
const LINK_CHANGED = "Not sent: an agent you chose was relinked or unlinked since. Choose who it goes to again.";

/** An operation whose owner or refusal epoch ended before its next step: it stops there. */
const STOPPED: CommentNotice = {
  message: "Not saved: comments became read-only or this panel moved on. Try again.",
  detail: null,
};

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
export async function sendThrough(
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
export function receiptFor(outcome: CommentDeliveryOutcome): CommentReceiptInputView {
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
function directEndpointFromRecipient(recipient: CommentRecipientInput): CommentFileOwnerEndpoint | null {
  if (!isDirectAgentRecipient(recipient)) return null;
  const providerId = recipient.kind.slice("direct-agent:".length);
  if (!providerId || !recipient.source) return null;
  try {
    const parsed: unknown = JSON.parse(recipient.targetId);
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [agentId, node] = parsed;
    if (typeof agentId !== "string" || !agentId) return null;
    if (node !== null && typeof node !== "string") return null;
    return { providerId, gatewayUrl: recipient.source, agentId, node };
  } catch {
    return null;
  }
}

function frozenFullAdmission(
  store: CommentPanelState,
  threadId: string,
  entryId: string,
): {
  linked: { threadRecipientId: string; label: string }[];
  direct: { endpoint: CommentFileOwnerEndpoint; label: string }[];
} {
  const linked: { threadRecipientId: string; label: string }[] = [];
  const direct: { endpoint: CommentFileOwnerEndpoint; label: string }[] = [];
  for (const row of deliveryRowsOf(store, threadId, entryId)) {
    if (isDirectAgentRecipient(row.recipient)) {
      const endpoint = directEndpointFromRecipient(row.recipient);
      if (endpoint) direct.push({ endpoint, label: row.recipientLabel });
    } else if (row.threadRecipientId) {
      linked.push({ threadRecipientId: row.threadRecipientId, label: row.recipientLabel });
    }
  }
  return { linked, direct };
}

function frozenAdmission(
  store: CommentPanelState,
  threadId: string,
  entryId: string,
): { threadRecipientId: string; label: string }[] {
  return frozenFullAdmission(store, threadId, entryId).linked;
}

function recipientOfRow(
  store: CommentPanelState,
  threadId: string,
  entryId: string,
  threadRecipientId: string,
): CommentRecipientInput | null {
  return deliveryRowsOf(store, threadId, entryId).find((row) => row.threadRecipientId === threadRecipientId)?.recipient ?? null;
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

/** The port can admit and record receipts, so it can send to agents. */
export function canDeliver(port: CommentsPort): port is DeliveringCommentsPort {
  return typeof port.admitForDelivery === "function" && typeof port.recordReceipt === "function";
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

  // A membership change (an Add or Remove here, or a recipient change
  // announced from anywhere): who the thread goes to is unknown until a read
  // that starts after it returns. Synchronous, before any read is awaited.
  const bumpMembership = useCallback(
    (controller: Controller, threadIds: readonly string[] | "all") => {
      const ids = threadIds === "all" ? storeRef.current.threads.map((thread) => thread.thread.id) : threadIds;
      for (const id of ids) controller.memberGen.set(id, (controller.memberGen.get(id) ?? 0) + 1);
      markRecipientsStale(controller, ids);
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
    [apply, markRecipientsStale],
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
              const known = (controller.memberGen.get(threadId) ?? 0) === startedAt
                && !(controller.memberOps.get(threadId) ?? 0);
              if (known && controller.staleRecipients.get(threadId) === staleAtStart) {
                controller.staleRecipients.delete(threadId);
              }
              updateThread(controller, threadId, (thread) => ({
                ...thread,
                recipients: recipients.filter((recipient) => !recipient.removed),
                removedRecipients: recipients.filter((recipient) => recipient.removed),
                repliers,
                membershipKnown: known,
                removalsKnown: withRemovals,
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
                removalsKnown: false,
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
      memberOps: new Map(),
      memberLocal: new Map(),
      memberWatches: new Set(),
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
        if (membershipChanged) {
          // Seen by the sends relying on that thread: which row an add names
          // (a send's own registration), anything else as an unnamed change.
          const named = change.threadId && change.change !== null ? change.threadId : null;
          const name = named && change.change === "recipient_added" && change.recipientId ? change.recipientId : null;
          for (const watch of controller.memberWatches) {
            if (named && watch.threadId !== named) continue;
            if (watch.names.length >= WATCH_MAX) watch.overflow = true;
            else watch.names.push(name);
          }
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

  // The membership a click chose its audience from, captured at the click:
  // the thread's membership generation, its registered rows and (when read)
  // its removed rows. Only when its membership was KNOWN then; an unknown or
  // failed read never stands (gen -1).
  const membershipAt = useCallback((controller: Controller, threadId: string): CommentMembershipBaseline => {
    const thread = storeRef.current.threads.find((candidate) => candidate.thread.id === threadId);
    const known = Boolean(thread?.membershipKnown && !thread.recipientsError);
    return {
      threadId,
      gen: known ? (controller.memberGen.get(threadId) ?? 0) : -1,
      active: thread ? thread.recipients.map((row) => row.id) : [],
      removed: thread?.removalsKnown ? thread.removedRecipients.map((row) => row.id) : null,
    };
  }, []);

  /**
   * No membership change announced (here or from anywhere) since the click,
   * and none running. Valid only BEFORE this click registers anyone: its own
   * registration is announced too, so after it the rows are proved by a read.
   */
  const membershipStands = useCallback((controller: Controller, membership: Authority["membership"]) =>
    membership === null || (
      membership.gen >= 0
      && (controller.memberGen.get(membership.threadId) ?? 0) === membership.gen
      && !(controller.memberOps.get(membership.threadId) ?? 0)
    ), []);

  /**
   * Prove the thread's membership by a read: its registered rows are exactly
   * the click's baseline plus the rows this click registered ITSELF (`own`),
   * and (when both are known) its removed rows are the baseline's. Anyone
   * else's change (an add, a remove, a re-add), or a read that fails, does
   * not prove it: false. This is how the click's own registration is told
   * apart from someone else's change.
   */
  const membershipProved = useCallback(
    async (
      controller: Controller,
      baseline: CommentMembershipBaseline,
      own: readonly string[],
      watch: MemberWatch,
    ): Promise<boolean> => {
      if (baseline.gen < 0) return false;
      const current = controller.port;
      // A read proves the membership only if nothing changed it while the
      // read was pending: no membership write of this panel running, none
      // started or settled across the read (the LOCAL generation: a write
      // that fails announces nothing), and no change announced since the
      // send began except its OWN registrations. A read crossed only by a
      // local write is renewed (a bounded number of times): it started
      // before that write settled, so it proves nothing, whatever it returns.
      // The store checks the same rows again inside its write: this read
      // only stops early, it is not the atomic check.
      const threadId = baseline.threadId;
      for (let attempt = 0; attempt < PROOF_READS; attempt += 1) {
        if (controller.memberOps.get(threadId) || foreignChange(watch, own)) return false;
        const localAt = controller.memberLocal.get(threadId) ?? 0;
        let rows: CommentRecipientView[];
        try {
          rows = typeof current.listRecipientContext === "function"
            ? (await contained(() => current.listRecipientContext!(baseline.threadId))).recipients
            : await contained(() => current.listRecipients(baseline.threadId));
        } catch (error) {
          // A store refusal is evidence about the store: it latches the owner
          // (the caller then stops on its epoch). Any failure proves nothing.
          const problem = failure(error);
          if (isStoreRefusal(problem)) latch(controller, problem);
          return false;
        }
        if (controller.memberOps.get(threadId) || foreignChange(watch, own)) return false;
        if ((controller.memberLocal.get(threadId) ?? 0) !== localAt) continue;
        const active = rows.filter((row) => !row.removed).map((row) => row.id).sort();
        const expected = [...new Set([...baseline.active, ...own])].sort();
        if (active.length !== expected.length || active.some((id, index) => id !== expected[index])) return false;
        if (baseline.removed !== null && typeof current.listRecipientContext === "function") {
          const removed = rows.filter((row) => row.removed).map((row) => row.id).sort();
          const before = [...baseline.removed].sort();
          if (removed.length !== before.length || removed.some((id, index) => id !== before[index])) return false;
        }
        return true;
      }
      return false;
    },
    [latch],
  );

  /** A send's watch on its thread's membership, from its first check until it settles. */
  const watchMembership = useCallback((controller: Controller, threadId: string): MemberWatch => {
    const watch: MemberWatch = { threadId, names: [], overflow: false };
    controller.memberWatches.add(watch);
    return watch;
  }, []);


  // One send of one saved comment, bound to `controller` and the click's authority throughout.
  const deliverWith = useCallback(
    async (
      controller: Controller,
      threadId: string,
      entryId: string,
      request: Exclude<CommentDeliveryRequest, { kind: "several" }>,
      delivery: CommentDelivery,
      authority: Authority,
    ): Promise<CommentDeliverResult> => {
      const { live } = authority;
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
      const frozenIdentity = request.kind === "file-owner-retry" || request.kind === "direct-retry"
        ? request.recipient
        : request.kind === "retry"
          ? recipientOfRow(storeRef.current, threadId, entryId, request.threadRecipientId)
          : null;
      const fileRetry = request.kind === "file-owner-retry" || isFileOwnerRecipient(frozenIdentity);
      const directAgentRetry = request.kind === "direct-retry" || isDirectAgentRecipient(frozenIdentity);
      const frozenTarget = fileRetry && frozenIdentity
        ? delivery.resolveFileOwnerRetry?.(frozenIdentity) ?? null
        : directAgentRetry && frozenIdentity
          ? delivery.resolveDirectRetry?.(
              frozenIdentity,
              request.kind === "direct-retry" || request.kind === "retry" ? request.displayLabel : undefined,
            ) ?? (delivery.rosterTargets ?? []).find((candidate) => sameRecipient(candidate.recipient, frozenIdentity)) ?? null
          : null;
      const directTarget =
        frozenTarget?.direct && frozenIdentity && fileRetry && sameRecipient(fileOwnerRecipient(frozenTarget.direct), frozenIdentity)
          ? frozenTarget
          : frozenTarget?.direct && frozenIdentity && directAgentRetry && sameRecipient(directAgentRecipient(frozenTarget.direct), frozenIdentity)
            ? frozenTarget
            : (request.kind === "member" || request.kind === "target") && request.target.direct
              ? request.target
              : null;
      const direct = directTarget?.direct;
      const isDirectAgentMode = Boolean(
        directTarget && (directAgentRetry || isDirectAgentRecipient(directTarget.recipient)),
      );
      if ((fileRetry || directAgentRetry) && !direct) {
        const message = fileRetry
          ? "The comment’s original file owner is no longer available."
          : "The mentioned agent is no longer available on the connected Gateway.";
        updateThread(controller, threadId, (state) => ({
          ...state,
          deliveryNotices: { ...state.deliveryNotices, [entryId]: { summary: "Not sent", detail: message, request } },
        }));
        return { ok: false, error: { message, detail: null } };
      }
      const fromSnapshot =
        request.kind === "retry" || request.kind === "file-owner-retry" || request.kind === "direct-retry";
      const label = fromSnapshot ? request.label : request.target.label;
      const displayLabel = fromSnapshot ? request.displayLabel : request.target.label;
      // The exact link chosen at the click (link id and identity), carried by
      // every NEW store write of this send; a frozen replay chooses none.
      const chosen: CommentLinkProof | null = fromSnapshot
        ? null
        : { linkId: request.target.linkId, recipient: request.target.recipient };
      // A retry of one recipient of a send to several replaces that recipient's own notice.
      const rowNoticesWithout = (state: CommentThreadState) => {
        if (!state.recipientNotices[entryId]) return state.recipientNotices;
        if (request.kind === "retry") {
          return { ...state.recipientNotices, [entryId]: without(state.recipientNotices[entryId]!, request.threadRecipientId) };
        }
        if (request.kind === "direct-retry") {
          return { ...state.recipientNotices, [entryId]: without(state.recipientNotices[entryId]!, request.snapshotId) };
        }
        return state.recipientNotices;
      };
      updateThread(controller, threadId, (state) => ({
        ...state,
        sending: { ...state.sending, [entryId]: displayLabel },
        deliveryNotices: without(state.deliveryNotices, entryId),
        recipientNotices: rowNoticesWithout(state),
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
      // What a Retry of this send carries until it is admitted: the ORIGINAL
      // click's baseline and the rows this click registered itself (no
      // admission existed to freeze: a Retry is checked against them again).
      const baseline = direct ? null : authority.membership;
      const healBaseline = direct ? null : (authority.healMembership ?? baseline ?? membershipAt(controller, threadId));
      const own: string[] = [...(authority.own ?? [])];
      const preAdmission = (): PreAdmission => (baseline ? { baseline, own: [...own] } : {});
      let retry: CommentDeliveryRequest = { ...request, ...preAdmission() };
      // Who this thread goes to changed since the click (or cannot be proved):
      // the saved comment stays, nothing more is added or sent, no own add is
      // undone, and the row asks for a current choice (no Retry).
      const changed = (): CommentDeliverResult => {
        finish({ summary: "Not sent", detail: MEMBERSHIP_CHANGED, request: null });
        return { ok: false, error: { message: MEMBERSHIP_CHANGED, detail: null } };
      };
      // The picked link, checked against the host's CURRENT roster before any
      // new membership or admission work: unlinked since the click, nothing
      // is added or sent and a fresh choice is needed (the comment stays).
      const linkGone = (who: string): CommentDeliverResult => {
        finish({ summary: "Not sent", detail: LINK_GONE(who), request: null });
        return { ok: false, error: { message: LINK_GONE(who), detail: null } };
      };
      // The exact chosen link (id and identity) in the host's CURRENT roster;
      // a frozen replay has no new link to check.
      const stillLinked = (): boolean => fromSnapshot || !authority.linked || authority.linked(request.target);
      // What the store must still find, inside its write: the click's rows
      // plus the rows it registered itself (removed rows when they were read),
      // and the chosen link, still the project's link for that identity.
      // A Retry that names only a row carries NO chosen link: the store
      // replays its frozen admission, and refuses a NEW one (nothing proves
      // which link was chosen), inside its write.
      const expected = (): CommentWritePreconditions => ({
        ...(baseline ? { expectedMembership: { active: [...new Set([...baseline.active, ...own])], removed: baseline.removed } } : {}),
        expectedLinks: chosen ? [chosen] : [],
      });
      // Check 0 (the click, before any await of this send): no membership
      // change announced since the click.
      // (A Retry after its own registration is proved by the reads below:
      // its own add was announced too.)
      if (!own.length && !membershipStands(controller, baseline)) return changed();
      // From here, what is announced on the thread until this send settles.
      const watch = baseline ? watchMembership(controller, baseline.threadId) : null;
      const healWatch =
        healBaseline && healBaseline !== baseline
          ? watchMembership(controller, healBaseline.threadId)
          : watch;
      try {
        let threadRecipientId: string | null = null;
        let admitted: CommentAdmissionView["recipients"][number] | undefined;
        if (direct && directTarget) {
          if (!stillLinked()) return linkGone(displayLabel);
          // L4: retrying a direct recipient of a mixed or multi-direct entry must
          // replay the COMPLETE frozen audience so backend digest comparison succeeds.
          const frozenFull = isDirectAgentMode
            ? frozenFullAdmission(storeRef.current, threadId, entryId)
            : { linked: [], direct: [] };
          const replayDirectList =
            request.kind === "direct-retry" && frozenFull.direct.length > 0
              ? frozenFull.direct
              : [{ endpoint: direct, label }];
          const replayLinkedList =
            request.kind === "direct-retry" && (frozenFull.linked.length > 0 || frozenFull.direct.length > 0)
              ? frozenFull.linked
              : [];
          const expectedOwnerCas = !isDirectAgentMode ? delivery.expectedFileOwner : null;
          const admission = isDirectAgentMode
            ? await contained(() =>
                admit.call(current, entryId, replayLinkedList, {
                  directRecipients: replayDirectList,
                }),
              )
            : await contained(() =>
                admit.call(current, entryId, [], {
                  fileOwner: direct,
                  ...(expectedOwnerCas
                    ? {
                        expectedFileOwner: expectedOwnerCas.endpoint,
                        expectedFileOwnerLabel: expectedOwnerCas.label,
                      }
                    : {}),
                }),
              );
          controller.localRevision += 1;
          if (!live()) {
            finish(null);
            return stopped();
          }
          const expectedDirectIdentity = isDirectAgentMode
            ? directAgentRecipient(direct)
            : fileOwnerRecipient(direct);
          const only =
            (request.kind === "direct-retry" || request.kind === "file-owner-retry"
              ? admission.recipients.find((row) => row.snapshotId === request.snapshotId)
              : undefined) ??
            admission.recipients.find((row) => sameRecipient(row.recipient, expectedDirectIdentity)) ??
            (admission.recipients.length === 1 ? admission.recipients[0] : undefined);
          if (
            only &&
            (isDirectAgentMode
              ? sameRecipient(only.recipient, expectedDirectIdentity) ||
                (request.kind === "direct-retry" && only.snapshotId === request.snapshotId)
              : admission.recipients.length === 1 &&
                sameRecipient(only.recipient, directTarget.recipient) &&
                (request.kind !== "file-owner-retry" || only.snapshotId === request.snapshotId))
          ) {
            admitted = only;
            retry = isDirectAgentMode
              ? { kind: "direct-retry", snapshotId: only.snapshotId, recipient: only.recipient, label, displayLabel }
              : { kind: "file-owner-retry", snapshotId: only.snapshotId, recipient: only.recipient, label, displayLabel };
          }
          threadRecipientId = request.kind === "retry" ? request.threadRecipientId : null;
        } else {
          if (request.kind === "file-owner-retry" || request.kind === "direct-retry") return stopped();
          if (request.kind === "target") {
            // Only the zero-membership default and a new thread's first comment
            // register here (the panel says so); a registered recipient is
            // admitted through its row and never added again.
            // Await 1: the membership read before the first registration.
            if (baseline && watch && !(await membershipProved(controller, baseline, own, watch))) {
              if (!live()) { finish(null); return stopped(); }
              return changed();
            }
            if (!live()) { finish(null); return stopped(); }
            if (!stillLinked()) return linkGone(request.target.label);
            // Await 2: the registration, which the store refuses when the
            // thread's rows are not the proved ones or the link is not the chosen one.
            const settle = startLocalWrite(controller, threadId);
            let added: CommentRecipientView;
            try {
              added = await contained(() => current.addRecipient(threadId, request.target.recipient, expected()));
            } finally {
              settle();
            }
            controller.localRevision += 1;
            threadRecipientId = added.id;
            own.push(added.id);
          } else {
            threadRecipientId = request.threadRecipientId;
          }
          // Until it is admitted, a Retry keeps the chosen link with the row.
          retry = request.kind === "retry"
            ? {
                kind: "retry",
                threadRecipientId,
                ...(request.snapshotId ? { snapshotId: request.snapshotId } : {}),
                label,
                displayLabel,
                ...preAdmission(),
              }
            : { kind: "member", threadRecipientId, target: request.target, ...preAdmission() };
          if (!live()) {
            finish(null);
            return stopped();
          }
          // A comment's admission is frozen: when it was admitted for several
          // recipients (including mixed linked + direct), a retry asks again with
          // that COMPLETE set (the store replays it) and then sends to this one recipient only.
          const frozenFull = frozenFullAdmission(storeRef.current, threadId, entryId);
          const frozen = frozenFull.linked;
          const frozenDirect = frozenFull.direct;
          const hasFrozen = frozen.length > 0 || frozenDirect.length > 0;
          // Await 3: the membership read right before admission (none once an
          // admission exists: the frozen audience stands). Exactly the click's
          // rows plus its own registration: anyone else's change stops it.
          if (baseline && watch && !hasFrozen) {
            const proved = await membershipProved(controller, baseline, own, watch);
            if (!live()) { finish(null); return stopped(); }
            if (!proved) return changed();
          }
          // A NEW admission rests on the chosen link being linked now, as chosen.
          if (!hasFrozen && !stillLinked()) return linkGone(displayLabel);
          const set = frozen.some((row) => row.threadRecipientId === threadRecipientId)
            ? frozen
            : [{ threadRecipientId, label }];
          const clickedSnapshotId =
            request.kind === "retry"
              ? request.snapshotId ??
                deliveryRowsOf(storeRef.current, threadId, entryId).find(
                  (row) => row.threadRecipientId === threadRecipientId,
                )?.snapshotId ??
                null
              : null;
          const identity =
            request.kind === "retry"
              ? (clickedSnapshotId
                  ? deliveryRowsOf(storeRef.current, threadId, entryId).find(
                      (row) => row.snapshotId === clickedSnapshotId,
                    )?.recipient
                  : null) ?? recipientOfRow(storeRef.current, threadId, entryId, threadRecipientId)
              : request.target.recipient;
          // Await 4: the admission (the store refuses a NEW one when the
          // thread's rows are not the proved ones or a link is not the chosen
          // one). After it, the audience is frozen.
          const admitOpts = hasFrozen
            ? frozenDirect.length > 0
              ? { directRecipients: frozenDirect }
              : undefined
            : expected();
          const admission = await contained(() => admit.call(current, entryId, set, admitOpts));
          controller.localRevision += 1;
          // An admission that answers in another epoch or for another owner sends nothing.
          if (!live()) {
            finish(null);
            return stopped();
          }
          // L4: always select the clicked snapshot / exact frozen recipient identity
          // irrespective of audience cardinality (mixed linked+direct audiences may
          // reorder accepted siblings ahead of a retargeted singleton linked row).
          admitted =
            (clickedSnapshotId
              ? admission.recipients.find((row) => row.snapshotId === clickedSnapshotId)
              : undefined) ??
            (identity
              ? admission.recipients.find((row) => sameRecipient(row.recipient, identity))
              : undefined) ??
            (!identity && admission.recipients.length === 1 && frozenDirect.length === 0
              ? admission.recipients[0]
              : undefined);
          // From here a Retry replays the frozen admission (no baseline).
          retry = {
            kind: "retry",
            threadRecipientId,
            ...(admitted ? { snapshotId: admitted.snapshotId } : clickedSnapshotId ? { snapshotId: clickedSnapshotId } : {}),
            label,
            displayLabel,
          };
        }
        if (!admitted) {
          const problem: CommentNotice = { message: "Not sent: Lens admitted it for no agent.", detail: null };
          finish({ summary: "Not sent", detail: problem.message, request: retry });
          return { ok: false, error: problem };
        }
        let currentAdmitted = admitted;
        if (currentAdmitted.deliveryState === "accepted_by_bus") {
          finish(null);
          void runRefresh(controller);
          return { ok: true, state: "already_accepted" };
        }
        let target = directTarget ?? delivery.targets.find((candidate) => sameRecipient(candidate.recipient, currentAdmitted.recipient));
        let receipt: CommentReceiptInputView;
        if (!target) {
          // L4 / L5: if ONE failed frozen snapshot targeted a retired agentId that was
          // relinked under a new id with the same name in the same scope, atomically
          // retarget ONLY that snapshot via `retargetRecipient` (preserving every other
          // recipient's frozen snapshot, receipts, and Retry) under click-time authority.
          const cleanName = currentAdmitted.label.replace(/^@/, "").trim().toLowerCase();
          const healedMatches =
            currentAdmitted.deliveryState === "failed" &&
            typeof current.retargetRecipient === "function" &&
            cleanName &&
            !cleanName.includes("@")
              ? delivery.targets.filter(
                  (candidate) =>
                    !candidate.direct &&
                    candidate.state !== "unresolved" &&
                    candidate.recipient.projectId === currentAdmitted.recipient.projectId &&
                    candidate.recipient.kind === currentAdmitted.recipient.kind &&
                    candidate.recipient.source === currentAdmitted.recipient.source &&
                    candidate.label.replace(/^@/, "").trim().toLowerCase() === cleanName,
                )
              : [];
          if (healedMatches.length === 1) {
            const healed = healedMatches[0]!;
            if (!live()) {
              finish(null);
              return stopped();
            }
            // L5: automatic relaunch-healing registers a new recipient/retarget, so it
            // MUST prove the click-time membership captured BEFORE the first await
            // (including remove/re-add during held replay) and carry expectedMembership
            // into both addRecipient and retargetRecipient.
            if (!healBaseline || !healWatch) return changed();
            if (!own.length && !membershipStands(controller, healBaseline)) return changed();
            if (!(await membershipProved(controller, healBaseline, own, healWatch))) {
              if (!live()) { finish(null); return stopped(); }
              return changed();
            }
            if (!live()) { finish(null); return stopped(); }
            if (authority.linked && !authority.linked(healed)) return linkGone(healed.label);
            const healedExpected = (): CommentWritePreconditions => ({
              expectedMembership: {
                active: [...new Set([...healBaseline.active, ...own])],
                removed: healBaseline.removed,
              },
              expectedLinks: [{ linkId: healed.linkId, recipient: healed.recipient }],
            });
            const threadState = storeRef.current.threads.find((t) => t.thread.id === threadId);
            let nextRowId = threadState?.recipients.find((row) => sameRecipient(row, healed.recipient))?.id ?? null;
            if (!nextRowId) {
              const settle = startLocalWrite(controller, threadId);
              try {
                const added = await contained(() => current.addRecipient(threadId, healed.recipient, healedExpected()));
                nextRowId = added.id;
                own.push(added.id);
              } finally {
                settle();
              }
              controller.localRevision += 1;
            }
            if (!live()) { finish(null); return stopped(); }
            const retargeted = await contained(() =>
              current.retargetRecipient!(entryId, currentAdmitted.snapshotId, {
                recipient: { threadRecipientId: nextRowId!, label: healed.label },
                ...healedExpected(),
              }),
            );
            controller.localRevision += 1;
            if (!live()) { finish(null); return stopped(); }
            const replacedSnapshotId = currentAdmitted.snapshotId;
            updateThread(controller, threadId, (state) => ({
              ...state,
              entries: state.entries.map((entry) =>
                entry.id !== entryId
                  ? entry
                  : { ...entry, delivery: entry.delivery.filter((row) => row.snapshotId !== replacedSnapshotId) },
              ),
            }));
            currentAdmitted = retargeted.recipient;
            threadRecipientId = nextRowId!;
            target = healed;
            retry = {
              kind: "retry",
              threadRecipientId: nextRowId!,
              snapshotId: retargeted.recipient.snapshotId,
              label: healed.label,
              displayLabel: healed.label,
            };
          }
        }
        if (!target) {
          receipt = { state: "failed", detail: "The agent is no longer linked to this project." };
        } else {
          sent = await sendThrough(delivery, target, {
            text: currentAdmitted.message,
            key: `lens-comment:${currentAdmitted.snapshotId}`,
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
          await contained(() => record.call(current, currentAdmitted.snapshotId, receipt));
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
          snapshotId: currentAdmitted.snapshotId,
          threadRecipientId,
          recipientLabel: currentAdmitted.label,
          targetId: currentAdmitted.recipient.targetId,
          recipient: currentAdmitted.recipient,
          state: receipt.state,
          detail: receipt.state === "accepted_by_bus" ? "" : receipt.detail,
          messageId: receipt.state === "accepted_by_bus" ? receipt.messageId : null,
        });
        void runRefresh(controller);
        if (receipt.state === "accepted_by_bus") return { ok: true, state: "accepted_by_bus" };
        return { ok: false, error: { message: "Not sent.", detail: receipt.detail } };
      } catch (error) {
        const problem = failure(error);
        // The store found the thread's rows changed inside its write: nothing
        // was added or admitted; a current choice is needed (no Retry).
        if (problem.code === "membership_changed") {
          void runRefresh(controller);
          return changed();
        }
        // The store found the chosen link replaced or unlinked: nothing was
        // added or admitted; a current choice is needed (no Retry).
        if (problem.code === "link_changed") {
          void runRefresh(controller);
          return linkGone(displayLabel);
        }
        if (isStoreRefusal(problem)) latch(controller, problem);
        const result = notice(
          problem.code === "thread_closed" ? "Not sent: this comment thread is closed." : "Not sent.",
          problem,
        );
        finish({ summary: "Not sent", detail: result.detail || result.message, request: retry });
        void runRefresh(controller);
        return { ok: false, error: result };
      } finally {
        if (watch) controller.memberWatches.delete(watch);
        if (healWatch && healWatch !== watch) controller.memberWatches.delete(healWatch);
      }
    },
    [latch, membershipAt, membershipProved, membershipStands, runRefresh, updateThread, watchMembership],
  );

  // One saved comment sent to an explicit choice of several targets.
  // Admission freezes a comment's recipients, so all of them are admitted
  // together (1 to 32; asking again with the same set replays it), then each
  // admitted recipient is sent its own message and its receipt recorded.
  // Registered targets are admitted through their rows (never added again);
  // the rows registered here are kept for a Retry, which therefore never adds
  // anyone again. Every step stays in the click's authority: its owner and
  // refusal epoch, and (before the first registration or admission) the
  // membership the audience was chosen from.
  const deliverToSeveral = useCallback(
    async (
      controller: Controller,
      threadId: string,
      entryId: string,
      targets: readonly CommentDeliveryTarget[],
      delivery: CommentDelivery,
      registered: Readonly<Record<string, string>>,
      authority: Authority,
    ): Promise<CommentDeliverResult> => {
      const { live } = authority;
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
        recipientNotices: without(state.recipientNotices, entryId),
      }));
      const baseline = authority.membership;
      const stopChanged = (): CommentDeliverResult => {
        updateThread(controller, threadId, (state) => ({
          ...state,
          sending: without(state.sending, entryId),
          deliveryNotices: { ...state.deliveryNotices, [entryId]: { summary: "Not sent", detail: MEMBERSHIP_CHANGED, request: null } },
        }));
        return { ok: false, error: { message: MEMBERSHIP_CHANGED, detail: null } };
      };
      // A picked link is no longer linked as chosen (the host's current
      // roster, or the store): nothing more is added or sent.
      const stopLinkGone = (detail: string): CommentDeliverResult => {
        updateThread(controller, threadId, (state) => ({
          ...state,
          sending: without(state.sending, entryId),
          deliveryNotices: { ...state.deliveryNotices, [entryId]: { summary: "Not sent", detail, request: null } },
        }));
        return { ok: false, error: { message: detail, detail: null } };
      };
      // The WHOLE chosen set, in the host's CURRENT roster: the first pick
      // that is no longer linked as chosen, if any.
      const goneNow = () => (authority.linked ? targets.find((target) => !authority.linked!(target)) ?? null : null);
      const projectTargets = targets.filter((target) => !target.direct);
      const directTargets = targets.filter((target) => Boolean(target.direct));
      // The links chosen at the click: every NEW write carries the project link set.
      const proofs: CommentLinkProof[] = projectTargets.map((target) => ({ linkId: target.linkId, recipient: target.recipient }));
      // What the store must still find inside its write: the click's rows plus
      // its own registrations, and every chosen link still the project's link.
      const expected = (): CommentWritePreconditions => ({
        ...(baseline && projectTargets.length
          ? { expectedMembership: { active: [...new Set([...baseline.active, ...own])], removed: baseline.removed } }
          : {}),
        ...(proofs.length ? { expectedLinks: proofs } : {}),
      });
      // Check 0 (the click, before any await of this send): no membership
      // change announced since the click.
      if (projectTargets.length && !(authority.own ?? []).length && !membershipStands(controller, baseline)) return stopChanged();
      // From here, what is announced on the thread until this send settles.
      const watch = baseline && projectTargets.length ? watchMembership(controller, baseline.threadId) : null;
      let admissionProblem: CommentNotice | null = null;
      /** The send stopped after its epoch ended: nothing more is said for the whole set. */
      let retired = false;
      let unsettled = false;
      /** link id → thread recipient row: given, then each one registered here. */
      const rows: Record<string, string> = { ...registered };
      /** The rows this click registered ITSELF (a Retry's earlier own adds included). */
      const own: string[] = [...(authority.own ?? [])];
      /** Per admitted recipient (its row): an outcome that is not a receipt (dispatched, not recorded). */
      const rowIssues: Record<string, CommentDeliveryIssue> = {};
      /** Once admitted, a Retry replays the frozen admission; before, it carries the baseline. */
      let admittedYet = false;
      try {
        const frozen = frozenAdmission(storeRef.current, threadId, entryId);
        const chosen: { threadRecipientId: string; label: string }[] = [];
        const needsRegistration = projectTargets.some((target) => !rows[target.linkId]);
        // Before the first NEW write: every pick still linked as chosen.
        if (!frozen.length) {
          const gone = goneNow();
          if (gone) return stopLinkGone(LINK_GONE(gone.label));
        }
        // Await 1: the membership read before the first registration.
        if (baseline && watch && !frozen.length && needsRegistration) {
          const proved = await membershipProved(controller, baseline, own, watch);
          if (!live()) throw new CommentsPortError("failed", "Not sent: comments are read-only right now.");
          if (!proved) return stopChanged();
        }
        for (const target of projectTargets) {
          if (!live()) throw new CommentsPortError("failed", "Not sent: comments are read-only right now.");
          const row = rows[target.linkId];
          if (row) {
            chosen.push({ threadRecipientId: row, label: target.label });
            continue;
          }
          // Before EACH registration, the whole chosen set (not just this
          // pick) against the host's CURRENT roster, and nothing announced on
          // the thread but this send's own adds (earlier own adds stay).
          const gone = goneNow();
          if (gone) return stopLinkGone(LINK_GONE(gone.label));
          if (foreignChange(watch, own)) return stopChanged();
          // Await 2 (per target): the registration (refused by the store when
          // the thread's rows are not the proved ones or a chosen link is not
          // current); `live` at the loop head.
          const settle = startLocalWrite(controller, threadId);
          let added: CommentRecipientView;
          try {
            added = await contained(() => current.addRecipient(threadId, target.recipient, expected()));
          } finally {
            settle();
          }
          controller.localRevision += 1;
          rows[target.linkId] = added.id;
          own.push(added.id);
          chosen.push({ threadRecipientId: added.id, label: target.label });
        }
        if (!live()) throw new CommentsPortError("failed", "Not sent: comments are read-only right now.");
        // Await 3: the membership read right before admission: exactly the
        // click's rows plus its own registrations. Anyone else's change stops it.
        if (baseline && watch && !frozen.length) {
          const proved = await membershipProved(controller, baseline, own, watch);
          if (!live()) throw new CommentsPortError("failed", "Not sent: comments are read-only right now.");
          if (!proved) return stopChanged();
        }
        // A NEW admission rests on every picked link being linked now, as chosen.
        if (!frozen.length) {
          const gone = goneNow();
          if (gone) return stopLinkGone(LINK_GONE(gone.label));
        }
        let admission: CommentAdmissionView;
        const directRecipients = directTargets.map((target) => ({
          endpoint: target.direct!,
          label: target.label,
        }));
        try {
          // Await 4: the admission (the store refuses a NEW one when the
          // thread's rows are not the proved ones or a chosen link is not
          // current). After it, the audience is frozen.
          const admitOptions = {
            ...(frozen.length ? {} : expected()),
            ...(directRecipients.length ? { directRecipients } : {}),
          };
          admission = await contained(() =>
            admit.call(
              current,
              entryId,
              chosen,
              Object.keys(admitOptions).length ? admitOptions : undefined,
            ),
          );
        } catch (error) {
          const problem = failure(error);
          if (problem.code === "membership_changed") return stopChanged();
          if (problem.code === "link_changed") return stopLinkGone(LINK_CHANGED);
          if (isStoreRefusal(problem)) latch(controller, problem);
          admissionProblem = notice("Not sent: Lens did not admit it for sending.", problem);
          throw error;
        }
        controller.localRevision += 1;
        admittedYet = true;
        if (!live()) {
          retired = true;
          unsettled = true;
        }
        const allDeliveryTargets = [...delivery.targets, ...(delivery.rosterTargets ?? [])];
        for (const admitted of retired ? [] : admission.recipients) {
          // Another epoch or owner stops here: nothing more is dispatched
          // (a recipient not yet dispatched keeps its own record and Retry).
          if (!live()) {
            retired = true;
            unsettled = true;
            break;
          }
          if (admitted.deliveryState === "accepted_by_bus") continue;
          const target = allDeliveryTargets.find((candidate) => sameRecipient(candidate.recipient, admitted.recipient));
          const chosenTarget = targets.find((candidate) => sameRecipient(candidate.recipient, admitted.recipient));
          const rowId = chosenTarget ? rows[chosenTarget.linkId] : undefined;
          // L8: key recipient notices by rowId when linked, or snapshotId for direct recipients.
          const noticeKey = rowId ?? admitted.snapshotId;
          const retryThis: CommentDeliveryRequest | null = rowId
            ? {
                kind: "retry",
                threadRecipientId: rowId,
                snapshotId: admitted.snapshotId,
                label: admitted.label,
                displayLabel: chosenTarget?.label ?? admitted.label,
              }
            : isDirectAgentRecipient(admitted.recipient)
              ? { kind: "direct-retry", snapshotId: admitted.snapshotId, recipient: admitted.recipient, label: admitted.label, displayLabel: chosenTarget?.label ?? admitted.label }
              : null;
          // Await 5 (per recipient): the provider's answer.
          const sentNow = target
            ? await sendThrough(delivery, target, { text: admitted.message, key: `lens-comment:${admitted.snapshotId}` })
            : null;
          const receipt: CommentReceiptInputView = sentNow
            ? receiptFor(sentNow)
            : { state: "failed", detail: "The agent is no longer linked to this project." };
          if (receipt.state !== "accepted_by_bus") unsettled = true;
          if (!live()) {
            // Dispatched under an authority that ended meanwhile: no receipt
            // is written; THIS recipient says its known outcome ("Receipt
            // unavailable", its own Retry with the frozen set and key); the
            // ones not dispatched stay separate (their own records).
            retired = true;
            unsettled = true;
            rowIssues[noticeKey] = {
              summary: receipt.state === "failed" ? "Not sent" : "Receipt unavailable",
              detail: receipt.state === "accepted_by_bus"
                ? `The provider accepted it for ${admitted.label} (${receipt.messageId}), but comments became read-only before Lens could save the receipt, so it is not shown as sent.`
                : "Comments became read-only before Lens could save what happened to this send.",
              request: retryThis,
            };
            break;
          }
          try {
            // Await 6 (per recipient): the receipt write.
            await contained(() => record.call(current, admitted.snapshotId, receipt));
            controller.localRevision += 1;
          } catch (error) {
            const problem = failure(error);
            unsettled = true;
            if (isStoreRefusal(problem)) latch(controller, problem);
            // That recipient's known outcome, never "No receipt yet": a Retry
            // asks again with the frozen set and sends to this one only, with
            // the same key.
            const words = receipt.state === "accepted_by_bus"
              ? `The provider accepted it for ${admitted.label} (${receipt.messageId}), but Lens could not save the receipt, so it is not shown as sent.`
              : `${receipt.detail} Lens could not save what happened to this send.`;
            rowIssues[noticeKey] = {
              summary: receipt.state === "failed" ? "Not sent" : "Receipt unavailable",
              detail: [words, problem.message].filter(Boolean).join(" "),
              request: retryThis,
            };
            if (isStoreRefusal(problem)) break;
          }
        }
      } catch (error) {
        // The store found the thread's rows changed inside a registration:
        // nothing more is added or sent; a current choice is needed.
        if (!admissionProblem && failure(error).code === "membership_changed") {
          void runRefresh(controller);
          return stopChanged();
        }
        // The store found a chosen link replaced or unlinked inside a registration.
        if (!admissionProblem && failure(error).code === "link_changed") {
          void runRefresh(controller);
          return stopLinkGone(LINK_CHANGED);
        }
        if (!admissionProblem) {
          const problem = failure(error);
          if (isStoreRefusal(problem)) latch(controller, problem);
          admissionProblem = notice(retired || !live() ? "Not sent: comments are read-only right now." : "Not sent: a recipient could not be added.", problem);
        }
      } finally {
        if (watch) controller.memberWatches.delete(watch);
      }
      // A Retry of the whole send (only before admission) admits through every
      // row registered so far and is checked against the ORIGINAL click's
      // baseline plus its own rows; after admission, each recipient retries itself.
      const again: CommentDeliveryRequest = {
        kind: "several", targets, registered: { ...rows },
        ...(baseline && !admittedYet ? { baseline, own: [...own] } : {}),
      };
      updateThread(controller, threadId, (state) => ({
        ...state,
        sending: without(state.sending, entryId),
        deliveryNotices: admissionProblem && !admittedYet
          ? {
              ...state.deliveryNotices,
              [entryId]: {
                summary: "Not sent",
                detail: admissionProblem.detail || admissionProblem.message,
                request: again,
              },
            }
          : without(state.deliveryNotices, entryId),
        recipientNotices: Object.keys(rowIssues).length
          ? { ...state.recipientNotices, [entryId]: rowIssues }
          : without(state.recipientNotices, entryId),
      }));
      void runRefresh(controller);
      if (admissionProblem) return { ok: false, error: admissionProblem };
      if (unsettled) return { ok: false, error: { message: "Not every recipient has a confirmed send; see each one.", detail: null } };
      return { ok: true, state: "accepted_by_bus" };
    },
    [latch, membershipAt, membershipProved, membershipStands, runRefresh, updateThread, watchMembership],
  );

  // One append, bound to `controller` from its call to its follow-up refresh,
  // under the click's `authority`. A latched owner dispatches nothing (a
  // retained callback included). With `send`, the saved comment is then sent
  // under the SAME authority: the same owner and refusal epoch (never a fresh
  // one), and only while the membership its audience was chosen from still
  // stands. A change meanwhile leaves the saved comment, adds no one and sends
  // nothing; its row says so. The save's result does not wait for the send,
  // whose state shows on the comment's row.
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
      const { live } = authority;
      const current = controller.port;
      updateThread(controller, threadId, (state) => ({ ...state, busy: "append", error: null }));
      try {
        const entry = await contained(() => current.appendComment(threadId, body));
        controller.localRevision += 1;
        updateThread(controller, threadId, (state) => ({ ...withEntry(state, entry), busy: null }));
        void runRefresh(controller);
        if (send && send.targets.length && live()) {
          if (!(send.targets.length === 1 && send.targets[0].direct) && !membershipStands(controller, authority.membership)) {
            updateThread(controller, threadId, (state) => ({
              ...state,
              deliveryNotices: { ...state.deliveryNotices, [entry.id]: { summary: "Not sent", detail: MEMBERSHIP_CHANGED, request: null } },
            }));
            send.onSent?.(Promise.resolve({ ok: false, error: { message: MEMBERSHIP_CHANGED, detail: null } }));
            return { ok: true, threadId, entry };
          }
          const registered = send.registered ?? {};
          let sending: Promise<CommentDeliverResult>;
          if (send.targets.length === 1) {
            const target = send.targets[0]!;
            const row = registered[target.linkId];
            sending = deliverWith(
              controller, threadId, entry.id,
              row ? { kind: "member", threadRecipientId: row, target } : { kind: "target", target },
              send.delivery, authority,
            );
          } else {
            sending = deliverToSeveral(controller, threadId, entry.id, send.targets, send.delivery, registered, authority);
          }
          send.onSent?.(sending);
        } else if (send?.targets.length) {
          // Saved under the click's authority, which ended before its send: nothing was sent.
          send.onSent?.(Promise.resolve({ ok: false, error: { ...STOPPED, message: "Not sent: comments became read-only or this panel moved on." } }));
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
    [deliverToSeveral, deliverWith, latch, membershipStands, runRefresh, updateThread],
  );

  // An explicit, durable membership change (Bravo 2026-11-24): "Add <name> to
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
      const settle = startLocalWrite(controller, threadId);
      try {
        await contained(() => write(current));
        settle();
        controller.localRevision += 1;
        return true;
      } catch (error) {
        const problem = failure(error);
        if (isStoreRefusal(problem)) latch(controller, problem);
        settle();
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
  // A click's owner and refusal epoch, taken at the click BEFORE any await
  // of the panel (a host's preflight check): handed to startThread, which
  // refuses it once Lens refused (even after a recovery) or moved on.
  const captureClick = useCallback((): CommentClickAuthority | null => {
    const controller = controllerRef.current;
    if (!controller || controller.disposed) return null;
    return { live: epochOf(controller), unrefused: unrefusedOf(controller), token: controller };
  }, [epochOf, unrefusedOf]);

  // The click's authority is taken here, at the click: its owner and refusal
  // epoch, and (for a send) the membership the audience was chosen from.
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
        membership: send?.targets.length ? membershipAt(controller, threadId) : null,
        linked: send?.linked,
      });
    },
    [appendWith, epochOf, membershipAt, unrefusedOf],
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
        // Who the new thread goes to is read at once (its first recipient may
        // have been registered with it): until then nothing is sent by default.
        loadRecipients(controller, [opened.id]);
        // The chained append runs only under the click's authority: a refusal
        // that arrived while the open was out (recovered or not) ends it.
        if (!unrefused()) {
          const stopped = controller.refused ? READ_ONLY : STOPPED;
          updateThread(controller, opened.id, (state) => ({ ...state, error: stopped }));
          return { ok: false, threadId: opened.id, error: stopped };
        }
        // The new thread's membership baseline is EMPTY from its creation (never
        // what it became before the open answered): any change announced on
        // it since (gen above 0), or any row a read finds that this click did
        // not register itself, stops the first send before registration.
        return await appendWith(controller, opened.id, body, send, {
          live,
          unrefused,
          membership: send?.targets.length ? { threadId: opened.id, gen: 0, active: [], removed: [] } : null,
          linked: send?.linked,
        });
      } finally {
        controller.starting = false;
        apply(controller, (state) => ({ ...state, openingThread: false }));
      }
    },
    [appendWith, apply, epochOf, latch, loadRecipients, unrefusedOf, updateThread],
  );

  // A saved comment's row action, under the authority of that click. Before
  // its admission it rests on the membership it was chosen from; once
  // admitted, the frozen audience stands and membership no longer matters.
  const deliver = useCallback(
    (
      threadId: string,
      entryId: string,
      request: CommentDeliveryRequest,
      delivery: CommentDelivery,
      /** The host's current roster checks (see CommentSendIntent). */
      roster?: Pick<CommentSendIntent, "linked">,
    ): Promise<CommentDeliverResult> => {
      const controller = controllerRef.current;
      if (!controller || controller.disposed) {
        return Promise.resolve({ ok: false, error: { message: "Comments are not available.", detail: null } });
      }
      const admitted = frozenAdmission(storeRef.current, threadId, entryId).length > 0;
      // A Retry of a send that never reached admission is checked against the
      // ORIGINAL click's baseline and its own earlier registrations (no
      // admission existed to freeze): changed since, it asks for a current
      // choice. A row action chosen now rests on the membership as it is now.
      const clickMembership = membershipAt(controller, threadId);
      const authority: Authority = {
        live: epochOf(controller),
        unrefused: unrefusedOf(controller),
        membership: admitted ? null : request.baseline ?? clickMembership,
        healMembership: admitted ? clickMembership : (request.baseline ?? clickMembership),
        own: admitted ? undefined : request.own,
        linked: roster?.linked,
      };
      return request.kind === "several"
        ? deliverToSeveral(controller, threadId, entryId, request.targets, delivery, request.registered ?? {}, authority)
        : deliverWith(controller, threadId, entryId, request, delivery, authority);
    },
    [deliverToSeveral, deliverWith, epochOf, membershipAt, unrefusedOf],
  );

  const resetDelivery = useCallback(
    async (
      threadId: string,
      entryId: string,
      options?: { allowUnknown?: boolean },
    ): Promise<boolean> => {
      const controller = controllerRef.current;
      if (!controller || controller.disposed || controller.refused) return false;
      // L2 client interlock: never reset while a send for this entry is actively in flight.
      const knownThread = storeRef.current.threads.find((candidate) => candidate.thread.id === threadId);
      if (knownThread?.sending[entryId] !== undefined) {
        updateThread(controller, threadId, (state) => ({
          ...state,
          deliveryNotices: {
            ...state.deliveryNotices,
            [entryId]: {
              summary: "Not sent",
              detail: "This comment is currently being sent; wait for it to finish before clearing or retargeting.",
              request: null,
            },
          },
        }));
        return false;
      }
      const reset = controller.port.resetDelivery;
      if (typeof reset !== "function") return false;
      try {
        await contained(() => reset.call(controller.port, entryId, options));
        controller.localRevision += 1;
        updateThread(controller, threadId, (state) => ({
          ...state,
          sending: without(state.sending, entryId),
          deliveryNotices: without(state.deliveryNotices, entryId),
          recipientNotices: without(state.recipientNotices, entryId),
          entries: state.entries.map((entry) =>
            entry.id === entryId ? { ...entry, delivery: [] } : entry,
          ),
        }));
        void runRefresh(controller);
        return true;
      } catch (error) {
        const problem = failure(error);
        if (isStoreRefusal(problem)) latch(controller, problem);
        updateThread(controller, threadId, (state) => ({
          ...state,
          deliveryNotices: {
            ...state.deliveryNotices,
            [entryId]: {
              summary: "Not sent",
              detail: problem.message,
              request: null,
            },
          },
        }));
        return false;
      }
    },
    [latch, runRefresh, updateThread],
  );

  const retargetDelivery = useCallback(
    async (
      threadId: string,
      entryId: string,
      target: CommentDeliveryTarget,
      delivery: CommentDelivery,
      roster?: Pick<CommentSendIntent, "linked">,
      options?: { allowUnknown?: boolean },
    ): Promise<CommentDeliverResult> => {
      const controller = controllerRef.current;
      if (!controller || controller.disposed || controller.refused) {
        return { ok: false, error: { message: "Comments are not available.", detail: null } };
      }
      // L5: capture owner/epoch, refusal generation, membership baseline, and link proof
      // BEFORE awaiting reset; never acquire a fresh authority baseline after reset.
      const clickLive = epochOf(controller);
      const clickUnrefused = unrefusedOf(controller);
      const clickMembership = target.direct ? null : membershipAt(controller, threadId);
      const clickLinked = roster?.linked;
      if (clickLinked && !clickLinked(target)) {
        return { ok: false, error: { message: LINK_GONE(target.label), detail: null } };
      }
      const clickWatch = clickMembership ? watchMembership(controller, threadId) : null;
      let cleared = false;
      try {
        cleared = await resetDelivery(threadId, entryId, options);
        if (!cleared) {
          return { ok: false, error: { message: "Could not clear the previous delivery attempt.", detail: null } };
        }
        // Revalidate click-time authority after reset (a refusal+recovery or membership/link
        // change during the awaited reset must stop this old click).
        if (!clickLive() || !clickUnrefused()) {
          return { ok: false, error: STOPPED };
        }
        if (
          clickMembership &&
          (!membershipStands(controller, clickMembership) ||
            (clickWatch && (clickWatch.names.length > 0 || clickWatch.overflow)))
        ) {
          return { ok: false, error: { message: MEMBERSHIP_CHANGED, detail: null } };
        }
        if (clickLinked && !clickLinked(target)) {
          return { ok: false, error: { message: LINK_GONE(target.label), detail: null } };
        }
      } finally {
        if (clickWatch) controller.memberWatches.delete(clickWatch);
      }
      const threadState = storeRef.current.threads.find((candidate) => candidate.thread.id === threadId);
      const existingRow = target.direct
        ? undefined
        : threadState?.recipients.find((row) => sameRecipient(row, target.recipient));
      const request: Exclude<CommentDeliveryRequest, { kind: "several" }> = existingRow
        ? { kind: "member", threadRecipientId: existingRow.id, target }
        : { kind: "target", target };
      const authority: Authority = {
        live: clickLive,
        unrefused: clickUnrefused,
        membership: clickMembership,
        linked: clickLinked,
      };
      return deliverWith(controller, threadId, entryId, request, delivery, authority);
    },
    [deliverWith, epochOf, membershipAt, membershipStands, resetDelivery, unrefusedOf, watchMembership],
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
    deliver,
    resetDelivery,
    retargetDelivery,
    closeThread: (threadId: string) => setThreadState(threadId, "close"),
    reopenThread: (threadId: string) => setThreadState(threadId, "reopen"),
    addToThread,
    removeFromThread,
  };
}
