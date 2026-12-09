// The core comments port (contract C40, docs/contracts/comment-threads-ui.md).
//
// Shared UI (src/ui/features/comments) reads and writes comment threads only
// through this port. Its types are the UI's own: no wire field name crosses
// it, so a change to the `comments` runtime namespace's shape is a fix in the
// one adapter file (runtimeCommentsPort.ts), never in a component.
//
// Nothing here sends anything anywhere. Appending stores a comment. Delivery
// is separate and evidence-backed: the user's Send admits a saved comment
// (which returns the exact message to send), a provider outside this port
// sends it (CommentDeliveryPort.ts), and its answer is recorded as a receipt.

/** CodeMirror convention: 1-based lines, 0-based UTF-16 columns, end exclusive. */
export type CommentRange = {
  startLine: number;
  endLine: number;
  startColumn?: number;
  endColumn?: number;
};

/** What a file-reader comment points at. */
export type CommentFileBlockKind =
  | "paragraph"
  | "heading"
  | "list"
  | "list_item"
  | "table"
  | "code"
  | "image"
  | "blockquote"
  | "html"
  | "rule"
  | "math"
  | "block";

/**
 * Where a new file comment is placed (crit's model): 1-based inclusive
 * source lines, the full source text of those lines (`anchor`) and, for a
 * highlight, the exact selected words (`quote`).
 */
export type CommentFilePlacement = {
  startLine: number;
  endLine: number;
  block: CommentFileBlockKind;
  anchor: string;
  /** The saved file bytes from which this explicit list item was captured. */
  contentHash?: string;
  quote?: string;
};

/**
 * A file comment as it is now. `placed`: its anchor text is at these lines;
 * `edited`: a rewritten version of it is; `drifted`: it is gone or heavily
 * rewritten (the lines are only near where it was, `anchor` is the original).
 */
export type CommentFileLocationView = CommentFilePlacement & {
  path: string;
  state: "placed" | "edited" | "drifted";
  /** Where it was placed. */
  placedStartLine: number;
  placedEndLine: number;
  /** `FC-<n>`: the change that last edited or drifted it. */
  changeAlias: string | null;
};

/** One comment a file change moved, edited or drifted. */
export type CommentFileMovedView = {
  threadId: string;
  threadAlias: string;
  state: CommentFileLocationView["state"];
  fromLines: [number, number];
  toLines: [number, number];
};

/** One observed change of a commented file. `author` only when actually known. */
export type CommentFileChangeView = {
  id: string;
  /** `FC-<n>`. */
  alias: string;
  path: string;
  changedAt: number;
  author: string | null;
  added: number;
  removed: number;
  /** Unified hunks of the affected lines, bounded. */
  diff: string;
  truncated: boolean;
  moved: CommentFileMovedView[];
};

export type CommentFileObservationView = {
  path: string;
  /** The file has comment threads. */
  tracked: boolean;
  exists: boolean;
  changed: boolean;
  /**
   * The project the file belongs to (its Nerve Center or linked folder);
   * `null` only when the backend answered that it is in none; `undefined`
   * when the answer does not say (an older or unsupported backend), which is
   * never taken as "none".
   */
  projectId?: string | null;
  change: CommentFileChangeView | null;
};

export type CommentFileChangesPageView = {
  path: string;
  changes: CommentFileChangeView[];
  olderChanges: number | null;
};

/** One exact agent on a provider's live roster, independent of project membership. */
export type CommentFileOwnerEndpoint = Readonly<{
  providerId: string;
  gatewayUrl: string;
  agentId: string;
  node: string | null;
}>;

/** Snapshot tuple for a file-owner endpoint. The empty project slot means no project. */
export function fileOwnerRecipient(endpoint: CommentFileOwnerEndpoint): CommentRecipientInput {
  return {
    projectId: "",
    kind: `file-owner:${endpoint.providerId}`,
    source: endpoint.gatewayUrl,
    targetId: JSON.stringify([endpoint.agentId, endpoint.node]),
  };
}

export function isFileOwnerRecipient(recipient: CommentRecipientInput | null | undefined): recipient is CommentRecipientInput {
  return Boolean(recipient && recipient.projectId === "" && recipient.kind.startsWith("file-owner:"));
}

/** Snapshot tuple for a direct unlinked roster recipient (T-1073 / T-1055). */
export function directAgentRecipient(endpoint: CommentFileOwnerEndpoint): CommentRecipientInput {
  return {
    projectId: "",
    kind: `direct-agent:${endpoint.providerId}`,
    source: endpoint.gatewayUrl,
    targetId: JSON.stringify([endpoint.agentId, endpoint.node]),
  };
}

export function isDirectAgentRecipient(recipient: CommentRecipientInput | null | undefined): recipient is CommentRecipientInput {
  return Boolean(recipient && recipient.projectId === "" && recipient.kind.startsWith("direct-agent:"));
}

export function isDirectRecipient(recipient: CommentRecipientInput | null | undefined): recipient is CommentRecipientInput {
  return isFileOwnerRecipient(recipient) || isDirectAgentRecipient(recipient);
}

/** Explicit live-roster agent routed directly without a project link. */
export type CommentDirectRecipientInput = Readonly<{
  endpoint: CommentFileOwnerEndpoint;
  label: string;
}>;

/** One file's synthetic comment-routing owner: either a linked/named agent or a human (e.g. Owner). */
export type CommentFileOwnerView = {
  kind: "agent" | "human";
  id: string;
  label: string;
  recipient?: CommentRecipientInput | null;
  direct?: CommentFileOwnerEndpoint;
};

/** Tier-1 lookup of the session that most recently wrote or edited a file. */
export type CommentFileLastWriterView = {
  sessionId: string;
  agentId: string | null;
  agentName: string | null;
  projectId: string | null;
};

/** Resolved file ownership stored in Lens's own database (with legacy .mockup-owner fallback). */
export type CommentFileOwnershipView = {
  path: string;
  storageKind: "record";
  owner: CommentFileOwnerView | null;
  source: "record" | "mockup_owner" | "none";
  projectId: string | null;
  explicitlyCleared?: boolean;
  lastWriter?: CommentFileLastWriterView | null;
};

/** One open unsent local user comment on a file (including earlier drafts on multi-entry threads). */
export type CommentFileUnsentItemView = {
  thread: CommentThreadView;
  entry: CommentEntryView;
};

/** One member snapshot frozen into a durable batch delivery attempt. */
export type CommentDeliveryBatchMemberInputView = {
  entryRecipientId: string;
  threadId: string;
  entryId: string;
};

export type CommentDeliveryBatchMemberView = {
  ordinal: number;
  entryRecipientId: string;
  threadId: string;
  entryId: string;
};

/** One durable, immutable batch delivery attempt (C39/C40). */
export type CommentDeliveryBatchView = {
  id: string;
  path: string;
  idempotencyKey: string;
  recipient: CommentRecipientInput;
  recipientLabel: string;
  messageBody: string;
  state: "pending" | "accepted_by_bus" | "failed" | "unknown";
  providerId: string | null;
  messageId: string | null;
  detail: string;
  members: CommentDeliveryBatchMemberView[];
  createdAt: number;
  updatedAt: number;
};

export type CommentDeliveryBatchPrepareResultView = {
  batch: CommentDeliveryBatchView | null;
  replayed: boolean;
  resumable?: boolean;
};

/**
 * What a thread is about, as the host knows it. `alias` and `title` on a task
 * are display hints for the subject chip only; they are never stored.
 * A `file_range` is a captured reference: showing it never reads or opens the
 * file. A `file` subject is keyed by its absolute path; opening a thread on
 * it needs a `placement`.
 */
export type CommentSubjectInput =
  | {
      kind: "file";
      path: string;
      projectId?: string;
      placement?: CommentFilePlacement;
    }
  | {
      kind: "task";
      taskId: string;
      alias?: string | null;
      title?: string | null;
    }
  | {
      /** An Action Board decision; its threads take the decision's own project. */
      kind: "decision";
      decisionId: string;
      /** `D-<n>` and the question: display hints for the subject chip only, never stored. */
      alias?: string | null;
      title?: string | null;
      /**
       * The project the host shows the decision in. Opening a thread is
       * refused, before anything is written, when the stored decision is in
       * another project. `null` or absent: no expectation (a view of every
       * project).
       */
      projectId?: string | null;
    }
  | {
      kind: "file_range";
      path: string;
      range: CommentRange;
      quote: string;
      projectId?: string;
      resourceId?: string;
      revision?: string;
      contentHash?: string;
      before?: string;
      after?: string;
      headingPath?: string[];
      language?: string;
    };

/** A recorded receipt state. There is deliberately no "delivered". */
export type CommentReceiptStateView = "not_sent" | "accepted_by_bus" | "failed" | "unknown";

/** One recipient of one comment's frozen delivery snapshot, with its receipt. */
export type CommentDeliveryView = {
  /** The snapshot row: one recipient of one comment. */
  snapshotId: string;
  /** The thread recipient it was admitted for, or `null` (a mention, or legacy). */
  threadRecipientId: string | null;
  /** The original admission label for replay. Older records can carry a raw id. */
  recipientLabel: string;
  targetId: string;
  /** Exact identity for resolving a display name on historical unlabelled receipts. */
  recipient?: CommentRecipientInput;
  /** The latest recorded receipt, or `null` when none was recorded. Never "delivered". */
  state: CommentReceiptStateView | null;
  detail: string;
  /** The bus's message id on that receipt (the receipt itself), else `null`. */
  messageId: string | null;
};

/** One recipient a comment was admitted for, and the exact message to send it. */
export type CommentAdmittedRecipientView = {
  snapshotId: string;
  recipient: CommentRecipientInput;
  label: string;
  /** The latest receipt state, so an accepted message is never sent again. */
  deliveryState: CommentReceiptStateView | null;
  /** The complete, serialized discussion message. */
  message: string;
};

export type CommentAdmissionView = {
  entryId: string;
  /** `TH-<n>#<m>`. */
  entryAlias: string;
  /** An identical earlier admission, returned unchanged (nothing reminted). */
  replayed: boolean;
  recipients: CommentAdmittedRecipientView[];
};

/** A provider's answer, recorded as evidence. Never "sent" without a message id. */
export type CommentReceiptInputView =
  | { state: "accepted_by_bus"; providerId: string; messageId: string }
  | { state: "failed" | "unknown"; detail: string };

/**
 * Who a comment is from, as its stored provenance shows (C40 mapping rule):
 * - `user`: typed here; the only kind that is the user's.
 * - `agent`: a relayed comment or an agent named by the local reply script.
 * - `reply_door`: a reply the local reply command delivered for a captured
 *   recipient, with its stored evidence. Possession of the comment's reply
 *   key, not authenticated authorship.
 * - `unrecognised`: any other source, or a relay or door reply whose stored
 *   evidence is missing or malformed. Never the user, never an agent.
 */
export type CommentAuthorKind = "user" | "agent" | "reply_door" | "unrecognised";

export type CommentProvenance = "local" | "relay" | "script" | "reply_door" | "unrecognised";

export type CommentEntryView = {
  id: string;
  /** Display alias `TH-<n>#<m>`. */
  alias: string;
  number: number;
  threadId: string;
  /**
   * Recognised agent authors use the stored name when available and "Agent"
   * otherwise. Unrecognised authors have an empty label.
   *
   * `id` is the stored author id, present only on recognised agent rows
   * (`agent`, `reply_door`) that have one. It is display seed material for an
   * avatar, not authenticated caller proof, never a capability or request id,
   * and not qualified by source, so two sources can share one.
   */
  author: { kind: CommentAuthorKind; label: string; id?: string };
  provenance: CommentProvenance;
  body: string;
  createdAt: number;
  /** Empty until the comment is admitted for delivery. */
  delivery: CommentDeliveryView[];
};

export type TaskDiscussionSummary = {
  taskId: string;
  count: number;
  /** State of the latest entry's comment thread, or unknown if a legacy lookup raced an append. */
  state?: CommentThreadView["state"] | "unknown";
  /**
   * Null if all of this task's threads are empty. `addressedToPerson`: one of
   * the entry's recipients is the person. The store has no recipient kind for
   * the person yet (only runtime links), so it is absent: not a question to them.
   */
  latest: { id: string; preview: string; author: CommentEntryView["author"]; createdAt: number; addressedToPerson?: boolean } | null;
};

/** A decision's discussions, as a task card reads its own, plus its open threads. */
export type DecisionDiscussionSummary = {
  decisionId: string;
  /** The decision's `D-<n>` and question as the store names them; null once it is gone. */
  decisionRef: string | null;
  title: string | null;
  /** Every comment on every thread of the decision. */
  count: number;
  /** How many of its comment threads are open. */
  openThreads: number;
  /** The latest entry's thread state, else open when any thread is. */
  state: CommentThreadView["state"];
  /** Null if all of this decision's threads are empty. */
  latest: TaskDiscussionSummary["latest"];
};

/** One comment thread on a current project task, including empty discussions. */
export type ProjectTaskCommentThread = TaskDiscussionSummary & {
  threadId: string;
  state: CommentThreadView["state"];
  createdAt: number;
};

export type CommentThreadView = {
  id: string;
  /** Display alias `TH-<n>`. */
  alias: string;
  state: "open" | "closed";
  title: string | null;
  /** `T-<n>` when the subject is a task, `D-<n>` when it is a decision. */
  subjectAlias: string | null;
  /** The project the thread was opened in (it never changes); absent when the store did not say. */
  projectId?: string | null;
  entryCount: number;
  createdAt: number;
  closedAt: number | null;
  /**
   * Why its ticket or decision closed it ("ticket done"); absent when open or
   * closed by hand. Such a thread never reopens: a new discussion starts instead.
   */
  closedReason?: string | null;
  /** File-reader comments: what it points at and where it is now. */
  location?: CommentFileLocationView | null;
};

/** A cursor to pass back for the next older page, or `null` when none is older. */
export type CommentCursor = number | null;

export type CommentThreadPageView = {
  thread: CommentThreadView;
  /** Oldest first: the thread's newest comments. */
  entries: CommentEntryView[];
  olderEntries: CommentCursor;
  /** Inline recipients (including removed tombstones) when supplied by the backend. */
  recipients?: CommentRecipientView[];
  /** Inline agent repliers (newest first, suggestions only) when supplied by the backend. */
  repliers?: CommentReplierView[];
};

export type CommentThreadsPageView = {
  /** Newest thread first. */
  threads: CommentThreadPageView[];
  olderThreads: CommentCursor;
  /** The agent of the newest accepted comment send (any thread): a suggestion only. */
  lastSent?: CommentLastSentView | null;
  /**
   * The subject is done, dropped, decided or withdrawn: why no discussion may
   * start on it now ("T-12 is done: reopen it to start a discussion").
   */
  subjectClosed?: string | null;
};

/** The agent of the newest accepted comment send: an exact identity, offered, never applied. */
export type CommentLastSentView = CommentRecipientInput & { label: string; sentAt: number };

/**
 * An agent that replied on a thread: a SUGGESTION source only (Bravo
 * 2026-11-24). `via` says how its replies arrived: a relay reply was checked
 * against a current link when it was filed ("verified sender"); a script
 * reply only names someone ("suggested from reply name"). No identity is
 * bound, and a reply never makes its author a recipient.
 */
export type CommentReplierView = {
  via: "relay" | "reply_door" | "script";
  authorId: string;
  label: string;
  lastReplyAt: number;
};

/** A thread's recipients (removed ones included) and who replied on it, in one read. */
export type CommentRecipientContextView = {
  recipients: CommentRecipientView[];
  repliers: CommentReplierView[];
};

export type CommentEntriesPageView = {
  threadId: string;
  entries: CommentEntryView[];
  olderEntries: CommentCursor;
};

/** A selection on the thread: who it is addressed to, never proof of delivery. */
export type CommentRecipientView = CommentRecipientInput & {
  id: string;
  label: string;
  removed: boolean;
};

/** An opaque project runtime-link identity, copied verbatim. */
export type CommentRecipientInput = {
  projectId: string;
  kind: string;
  source: string;
  targetId: string;
};

/** A committed comment thread write, as the backend reported it. */
/** A thread's recipient rows as a caller proved them: exact active ids, and removed ids when known (else null). */
export type CommentExpectedMembershipView = { active: readonly string[]; removed: readonly string[] | null };

/**
 * One link chosen at the click: the runtime link id and its exact identity.
 * Carried by every NEW registration and admission of that choice; the store
 * refuses (`link_changed`) unless the link is still the project's current
 * link for that identity.
 */
export type CommentLinkProof = { linkId: string; recipient: CommentRecipientInput };

/** Preconditions a NEW registration or admission carries (each checked by the store in its write). */
export type CommentWritePreconditions = {
  expectedMembership?: CommentExpectedMembershipView;
  /** The WHOLE chosen set's links (the row written among them). */
  expectedLinks?: readonly CommentLinkProof[];
};

export type CommentsChange = {
  threadId: string | null;
  subjectKind: string | null;
  subjectKey: string | null;
  change: string | null;
  /** The recipient row a recipient change names (`recipient_added` / `recipient_removed`), when the event says. */
  recipientId?: string | null;
};

/**
 * `unavailable`: no bridge or runtime answered. `store_unavailable`: this
 * profile's comment store was refused when it opened, so every comments call
 * fails (other Lens features keep working); it is decided before any other
 * code, whatever the reason says.
 */
export type CommentsPortErrorCode =
  | "store_unavailable"
  | "not_found"
  | "thread_closed"
  /** A write whose expected thread membership no longer holds in the store (nothing written). */
  | "membership_changed"
  /** A write whose chosen link is no longer the project's link for that identity (nothing written). */
  | "link_changed"
  | "invalid"
  | "unavailable"
  | "failed";

/** Every port call rejects with this, carrying the backend's own message. */
export class CommentsPortError extends Error {
  readonly code: CommentsPortErrorCode;

  constructor(code: CommentsPortErrorCode, message: string) {
    super(message);
    this.name = "CommentsPortError";
    this.code = code;
  }
}

export interface CommentsPort {
  /** Includes only tasks with a thread. Legacy thread-only ports can omit this read. */
  listTaskSummaries?(taskIds: readonly string[]): Promise<TaskDiscussionSummary[]>;
  listTaskCommentThreads?(taskIds: readonly string[]): Promise<ProjectTaskCommentThread[]>;
  /**
   * Includes only decisions with a thread: a decision missing from a
   * successful answer has none. A failed read rejects; it is never an empty list.
   */
  listDecisionSummaries?(decisionIds: readonly string[]): Promise<DecisionDiscussionSummary[]>;
  /**
   * A project's decisions that have a comment thread, the latest activity
   * first; `more`: the read is bounded and more exist. A failed read rejects.
   */
  listProjectDecisionSummaries?(projectId: string): Promise<{ rows: DecisionDiscussionSummary[]; more: boolean }>;
  /** The key the backend files a subject's threads under (for matching changes). */
  subjectKey(subject: CommentSubjectInput): string;
  listThreads(
    subject: CommentSubjectInput,
    options?: { entryLimit?: number; threadLimit?: number; olderThan?: number },
  ): Promise<CommentThreadsPageView>;
  listEntries(
    threadId: string,
    options?: { olderThan?: number; limit?: number },
  ): Promise<CommentEntriesPageView>;
  openThread(
    subject: CommentSubjectInput,
    options?: { title?: string },
  ): Promise<CommentThreadView>;
  /** Store one user comment. Storing is not sending. */
  appendComment(threadId: string, body: string): Promise<CommentEntryView>;
  closeThread(threadId: string): Promise<CommentThreadView>;
  reopenThread(threadId: string): Promise<CommentThreadView>;
  listRecipients(threadId: string): Promise<CommentRecipientView[]>;
  /** Recipients (removed ones included, so an explicit removal keeps its record) and repliers. */
  listRecipientContext?(threadId: string): Promise<CommentRecipientContextView>;
  /**
   * Register a recipient. `expectedMembership`: the thread's rows as the
   * caller proved them; the store refuses (`membership_changed`) inside its
   * transaction when they differ, adding no one.
   */
  addRecipient(
    threadId: string,
    recipient: CommentRecipientInput,
    options?: CommentWritePreconditions,
  ): Promise<CommentRecipientView>;
  removeRecipient(threadId: string, recipientId: string): Promise<CommentRecipientView>;
  /**
   * The user's Send of a saved comment: freeze its recipients and get the
   * exact message for each. Sends nothing. An identical repeat replays.
   * Optional with `recordReceipt`: a port without both cannot deliver (a
   * read-only or legacy adapter), and the panel then offers no agent send.
   */
  admitForDelivery?(
    entryId: string,
    recipients: readonly { threadRecipientId: string; label: string }[],
    /** For a NEW admission only (a frozen replay ignores it), as on `addRecipient`. */
    options?: CommentWritePreconditions & {
      forBatch?: boolean;
      fileOwner?: CommentFileOwnerEndpoint;
      expectedFileOwner?: CommentFileOwnerEndpoint;
      expectedFileOwnerLabel?: string;
      directRecipients?: readonly CommentDirectRecipientInput[];
      directRecipient?: { endpoint: CommentFileOwnerEndpoint; label: string };
    },
  ): Promise<CommentAdmissionView>;
  /** Record the provider's answer for one admitted recipient. */
  recordReceipt?(snapshotId: string, receipt: CommentReceiptInputView): Promise<void>;
  /** Clear a stuck non-accepted delivery admission so the comment can be retargeted or left as a draft. */
  resetDelivery?(entryId: string, options?: { allowUnknown?: boolean }): Promise<boolean>;
  /** Atomically replace ONE non-accepted snapshot on an admitted comment while preserving all other recipients (L4/L5). */
  retargetRecipient?(
    entryId: string,
    snapshotId: string,
    options: CommentWritePreconditions & {
      recipient?: { threadRecipientId: string; label: string };
      directRecipient?: CommentDirectRecipientInput;
      allowUnknown?: boolean;
    },
  ): Promise<{
    entryId: string;
    entryAlias: string;
    replacedSnapshotId: string;
    recipient: CommentAdmissionView["recipients"][number];
  }>;
  /**
   * File reader: compare a commented file on disk with its baseline; a change
   * relocates its comments by anchor text and records one change entry.
   */
  observeFile?(path: string): Promise<CommentFileObservationView>;
  /** File reader: a commented file's change entries, newest first. */
  listFileChanges?(
    path: string,
    options?: { olderThan?: number; limit?: number },
  ): Promise<CommentFileChangesPageView>;
  /** File ownership: read the file's synthetic owner from Lens's store. */
  getFileOwner?(path: string): Promise<CommentFileOwnershipView>;
  /** File ownership: assign or clear the file's synthetic owner in Lens's store. */
  setFileOwner?(
    path: string,
    owner: CommentFileOwnerView | null,
  ): Promise<CommentFileOwnershipView>;
  /** File batch delivery: enumerate all unsent open local user comments for a file. */
  listFileUnsent?(path: string, options?: { limit?: number }): Promise<CommentFileUnsentItemView[]>;
  /** File batch delivery: ratify or replay one immutable durable batch attempt. */
  prepareDeliveryBatch?(args: {
    path: string;
    recipient: CommentRecipientInput;
    recipientLabel: string;
    messageBody: string;
    members: readonly CommentDeliveryBatchMemberInputView[];
    replayOnly?: boolean;
    /** Review marks in one durable message and one generated document image. */
    /** `requested`: a screenshot was asked for, yet none is attached (T-1128). */
    reviewSnapshot?: { sha256: string | null; requested?: boolean };
  }): Promise<CommentDeliveryBatchPrepareResultView>;
  /** File batch delivery: atomically link one delivery outcome to every member of a durable batch. */
  recordBatchReceipt?(
    batchId: string,
    receipt: CommentReceiptInputView,
  ): Promise<CommentDeliveryBatchView>;
  /** Committed changes; the returned function is idempotent. */
  subscribe(listener: (change: CommentsChange) => void): () => void;
}

/** A port that can deliver: the runtime adapter is one. */
export type DeliveringCommentsPort = CommentsPort &
  Required<Pick<CommentsPort, "admitForDelivery" | "recordReceipt">>;
