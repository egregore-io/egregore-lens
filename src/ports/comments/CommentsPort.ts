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
import type { AttachmentRef, AttachmentStore } from "../attachments/AttachmentStore";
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
  | "block"
  /** A component tag on a Nerve Center page (`<TicketClose …>`), anchored by its tag text. */
  | "component"
  /** The file as a whole. */
  | "file";

/** Git revision a file comment was placed on, when written against a commit or branch. */
export type CommentFileRevision = {
  commit: string;
  branch?: string;
};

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
  /** Commit (and optional branch) the comment was written on. */
  revision?: CommentFileRevision;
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

/** Snapshot tuple for a direct unlinked roster recipient. */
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

/** One file's synthetic comment-routing owner: either a linked/named agent or a human (e.g. Operator). */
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

/**
 * Resolved file ownership stored in Lens's own database. While no owner was
 * ever set, a Markdown page's header `author:` (`page_author`) and then the
 * legacy .mockup-owner sidecar stand in. A cleared owner reads `none`.
 */
export type CommentFileOwnershipView = {
  path: string;
  storageKind: "record";
  owner: CommentFileOwnerView | null;
  source: "record" | "page_author" | "mockup_owner" | "none";
  projectId: string | null;
  explicitlyCleared?: boolean;
  lastWriter?: CommentFileLastWriterView | null;
};

/** One open unsent local user comment on a file (including earlier drafts on multi-entry threads). */
export type CommentFileUnsentItemView = {
  thread: CommentThreadView;
  entry: CommentEntryView;
};

/** Comments on a file that stayed with the project it was in before. */
export type CommentEarlierFileView = Readonly<{ fileId: string; projectId: string; projectName: string }>;

/** The file a list was read for, as the store knew it then. The ID is never shown or built here. */
export type CommentFileView = Readonly<{
  /** The project the file is in now. */
  projectId: string | null;
  /** Null until somebody comments on the file. */
  fileId: string | null;
  /** The place behind links, as the store found it. */
  target?: string;
  /** The store's own count for this place, handed back as it is. */
  renames?: number;
  earlier: CommentEarlierFileView | null;
}>;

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
      /** The file the person looked at, from the last list: a new discussion goes to that one or is refused. */
      seen?: CommentFileView;
      /** Its comments that stayed with a project it has left, to read only. */
      earlier?: CommentEarlierFileView;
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
      /**
       * Something that a plugin shows. `owner` is the plugin's id, `elementId` its own name for it. The title and the
       * link (`lens://…`) are stored with a new discussion, for whoever reads it elsewhere.
       */
      kind: "element";
      owner: string;
      elementId: string;
      projectId: string;
      title: string;
      link: string;
    }
  | {
      kind: "file_range";
      path: string;
      /** The file it was captured from, as a stored discussion names it. */
      fileId?: string;
      /** As on a `file`. */
      seen?: CommentFileView;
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

/** A recorded receipt state. */
export type CommentReceiptStateView = "not_sent" | "accepted_by_bus" | "delivered" | "failed" | "unknown";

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

/** One agent a comment was addressed to at Send, and the exact message Nexus is handed. */
export type CommentAddressedRecipientView = {
  /** Its stored row: who the comment went to, with Nexus's answer as a receipt. */
  snapshotId: string;
  recipient: CommentRecipientInput;
  label: string;
  /** The latest recorded receipt state (data only: nothing is decided on it). */
  deliveryState: CommentReceiptStateView | null;
  /** Reuse this key when resuming an unresolved send. */
  dispatchKey?: string;
  /** The complete, serialized discussion message. */
  message: string;
};

export type CommentAddressView = {
  entryId: string;
  /** `TH-<n>#<m>`. */
  entryAlias: string;
  /** In the order asked, one per distinct recipient. */
  recipients: CommentAddressedRecipientView[];
};

/** One agent to address a comment to, resolved from live data at Send. */
export type CommentAddressInput = Readonly<{
  /** The exact identity the send goes through (a project link, or a direct roster agent). */
  recipient: CommentRecipientInput;
  label: string;
  agentId?: string;
}>;

/** To whom a comment goes, said with the comment itself. The port sends it, and goes on with that whatever becomes of the window. */
export type CommentSendView = Readonly<{
  recipients: readonly CommentAddressInput[];
  voiceContext?: import("@/ports/chat/ChatPort").ChatInput["voiceContext"];
}>;
/** `sent`: Nexus has it. `refused`: it certainly has not. `unknown`: Lens asks Nexus by itself. */
export type CommentSentView = Readonly<{ recipient: CommentRecipientInput; state: "sent" | "refused" | "unknown"; detail: string }>;

/** A provider's answer, recorded as evidence. Never "sent" without a message id. */
export type CommentReceiptInputView = { dispatchKey?: string } & (
  | { state: "accepted_by_bus"; providerId: string; messageId: string }
  | { state: "delivered"; providerId: string; messageId: string }
  | { state: "failed" | "unknown"; detail: string }
);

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

/** An agent of this computer that a comment names: who it is, and the name as written. */
export type CommentMentionView = { id: string; label: string; projectId: string };

export type CommentEntryView = {
  id: string;
  /** Display alias `TH-<n>#<m>`. */
  alias: string;
  /** Where it stands among the answers. For Lens and agents only: never shown. Absent in a store without it. */
  address?: string;
  number: number;
  threadId: string;
  /**
   * Recognised agent authors use the stored name when available and "Agent"
   * otherwise. Unrecognised authors have an empty label.
   *
   * `id` is the stored author id, present only on recognised agent rows
   * (`agent`, `reply_door`) that have one. It is display seed material for the
   * avatar of an agent without a known name, not authenticated caller proof, never a capability or request id,
   * and not qualified by source, so two sources can share one.
   */
  author: { kind: CommentAuthorKind; label: string; id?: string };
  provenance: CommentProvenance;
  body: string;
  /** Links to the files of this comment, in order. Its text may then be empty. */
  attachments?: readonly AttachmentRef[];
  createdAt: number;
  /** Recorded display labels for project filtering only, never delivery targets. */
  agentMentions?: { projectId: string; label: string }[];
  /** Stored mention identities (ID + written label) for live-name rendering on rename. */
  mentions?: readonly { id: string; kind: string; label: string; projectId?: string }[];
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

/** A project's thread on a file, or on something that a plugin shows. A Nerve page is one file discussion, counted once. */
export type ProjectSurfaceThread = Pick<ProjectTaskCommentThread, "threadId" | "createdAt" | "count" | "latest" | "state"> & {
  projectId: string;
  alias: string;
  source: "file" | "page" | "file_range" | "file_mark" | "element";
  title: string;
  /** Empty for what is no file. */
  path: string;
  location: string;
  /** Where something that a plugin shows is opened. */
  link?: string;
  thread: CommentThreadView;
  /** Visual marks belong to the review host and have no writable generic subject. */
  subject: Extract<CommentSubjectInput, {kind: "file" | "file_range" | "element"}> | null;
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
  /** For a file, from a store that names files by ID. */
  file?: CommentFileView;
};

/** The agent of the newest accepted comment send: an exact identity, offered, never applied. */
export type CommentLastSentView = CommentRecipientInput & { label: string; sentAt: number };

/**
 * An agent that replied on a thread: a SUGGESTION source only (Reviewer
 * ). `via` says how its replies arrived: a relay reply was checked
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
  /** The file is not at its place any more, or another one is there now (nothing written). */
  | "file_moved"
  /** The part of the file that was selected reads differently now (nothing written). */
  | "selection_changed"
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

export type CommentsCapabilities = Readonly<{
  deliveryStates: boolean;
}>;

export interface CommentsPort {
  /** Capabilities advertised by the active comments bridge (all opt-in flags default to false). */
  readonly capabilities?: CommentsCapabilities;
  /** Subscribe to live capability changes (connect, reconnect, disconnect). */
  subscribeCapabilities?(listener: (capabilities: CommentsCapabilities) => void): () => void;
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
  listProjectSurfaceThreads?(projectId: string): Promise<ProjectSurfaceThread[]>;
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
  /**
   * Where the files of comments are. Absent: comments take no files here, and
   * nothing offers it.
   */
  attachments?: AttachmentStore;
  /** Store the new discussion and its first note together. Reuse the request ID after an uncertain save. */
  openWithEntry?(
    subject: CommentSubjectInput,
    body: string,
    requestId: string,
    send?: CommentSendView,
    attachments?: readonly AttachmentRef[],
  ): Promise<{ thread: CommentThreadView; entry: CommentEntryView }>;
  /** Store one user comment. Storing is not sending. */
  appendComment(
    threadId: string, body: string, answers?: { address: string }, requestId?: string, send?: CommentSendView,
    attachments?: readonly AttachmentRef[],
    mentions?: readonly CommentMentionView[],
  ): Promise<CommentEntryView>;
  /** Send a saved comment, all of it. Each recipient gets it once, however often this is asked. Absent: `addressEntry` and the provider's own send. */
  deliverEntry?(entryId: string, send: CommentSendView): Promise<CommentSentView[]>;
  /** The same for comments of one place that go out with one press: an agent gets those for it as one message, in this order. */
  deliverEntries?(sends: readonly { entryId: string; send: CommentSendView }[]): Promise<CommentSentView[][]>;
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
   * The user's Send of a saved comment: record who it goes to (the owner
   * first, then its @mentions, resolved from live data at Send) and get each one's message.
   * Returns committed messages for Nexus delivery. Optional with `recordReceipt`: a
   * port without both cannot send (a read-only or legacy adapter), and the panel saves only.
   */
  addressEntry?(entryId: string, recipients: readonly CommentAddressInput[]): Promise<CommentAddressView>;
  /** Record Nexus's answer for one addressed recipient (data: the "Sent to" chips and reply filing). */
  recordReceipt?(snapshotId: string, receipt: CommentReceiptInputView): Promise<void>;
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
  /** A file's open local user comments not sent yet (saved only). */
  listFileUnsent?(path: string, options?: { limit?: number }): Promise<CommentFileUnsentItemView[]>;
  /** Committed changes; the returned function is idempotent. */
  subscribe(listener: (change: CommentsChange) => void, subject?: CommentSubjectInput): () => void;
}

/** A port that can deliver: the runtime adapter is one. */
export type DeliveringCommentsPort = CommentsPort &
  Required<Pick<CommentsPort, "addressEntry" | "recordReceipt">>;
