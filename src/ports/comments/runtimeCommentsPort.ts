// The one adapter between the comments port and the `comments` runtime
// namespace (C39 wire shapes). Every wire field name lives in this file; the
// shared UI sees only the port's types (CommentsPort.ts).
import { useMemo } from "react";
import { agentDisplayName } from "./CommentDeliveryPort";
import { LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import {
  isCommentStoreUnavailableError,
  type CommentDeliveryRecipient,
  type CommentEntry,
  type CommentEntryPreview,
  type CommentEntryRecipient,
  type CommentRecipientIdentity,
  type CommentSubject,
  type CommentSubjectFilter,
  type CommentThread,
  type CommentThreadPage,
  type CommentThreadRecipient,
} from "@/runtime/types/comments";
import {
  CommentsPortError,
  type CommentAdmittedRecipientView,
  type CommentAuthorKind,
  type CommentDeliveryView,
  type CommentEntryView,
  type CommentProvenance,
  type CommentReceiptStateView,
  type CommentRecipientInput,
  type CommentRecipientView,
  type CommentSubjectInput,
  type CommentThreadPageView,
  type CommentThreadView,
  type CommentsChange,
  type CommentsPort,
  type CommentsPortErrorCode,
  type DeliveringCommentsPort,
  type TaskDiscussionSummary,
} from "./CommentsPort";

type CommentsRuntime = LensRuntimeContract["comments"];

// Backend bounds (lens/domains/comments/threads.py); clamped here so a caller
// can never be refused for asking too much.
const ENTRY_LIMIT_MAX = 100;
const THREAD_LIMIT_MAX = 50;
const ENTRIES_PAGE_MAX = 200;
const TASK_SUMMARIES_MAX = 200;

const RECEIPT_STATES = new Set(["not_sent", "accepted_by_bus", "failed", "unknown"]);

export function createRuntimeCommentsPort(runtime: CommentsRuntime): DeliveringCommentsPort &
  Required<Pick<CommentsPort, "listTaskSummaries" | "getReplyStatus">> {
  return {
    subjectKey,
    getReplyStatus: () => call(() => runtime.getReplyStatus()),
    listTaskSummaries: (taskIds) =>
      call(async () => {
        const ids = [...new Set(taskIds)];
        const summaries: TaskDiscussionSummary[] = [];
        for (let i = 0; i < ids.length; i += TASK_SUMMARIES_MAX) {
          const batch = await runtime.listTaskSummaries(ids.slice(i, i + TASK_SUMMARIES_MAX));
          for (const { task_id, count, latest } of batch.summaries) {
            summaries.push({
              taskId: task_id, count,
              latest: latest && {
                id: latest.id,
                createdAt: latest.created_at,
                preview: latest.preview,
                author: authorView(latest, provenanceOf(latest)),
              },
            });
          }
        }
        return summaries;
      }),
    listThreads: (subject, options = {}) =>
      call(async () => {
        const result = await runtime.listThreads(
          { subject: subjectFilter(subject) },
          {
            entry_limit: clamp(options.entryLimit, ENTRY_LIMIT_MAX),
            thread_limit: clamp(options.threadLimit, THREAD_LIMIT_MAX),
            threads_before: options.olderThan,
          },
        );
        return {
          threads: result.threads.map(threadPageView),
          olderThreads: result.threads_before,
        };
      }),
    listEntries: (threadId, options = {}) =>
      call(async () => {
        const result = await runtime.listEntries(threadId, {
          before: options.olderThan,
          limit: clamp(options.limit, ENTRIES_PAGE_MAX),
        });
        return {
          threadId: result.thread_id,
          entries: result.entries.map(entryView),
          olderEntries: result.before,
        };
      }),
    openThread: (subject, options = {}) =>
      call(async () =>
        threadView(
          await runtime.openThread(
            wireSubject(subject),
            options.title === undefined ? {} : { title: options.title },
          ),
        ),
      ),
    // One local verb: a user note. There is no ask/note split in the UI and no
    // authorship override, so the backend records the default user author.
    appendComment: (threadId, body) =>
      call(async () => entryView(await runtime.append(threadId, { kind: "note", body }))),
    closeThread: (threadId) =>
      call(async () => threadView(await runtime.closeThread(threadId))),
    reopenThread: (threadId) =>
      call(async () => threadView(await runtime.reopenThread(threadId))),
    listRecipients: (threadId) =>
      call(async () =>
        (await runtime.listRecipients(threadId)).recipients.map(recipientView),
      ),
    addRecipient: (threadId, recipient) =>
      call(async () =>
        recipientView(
          await runtime.addRecipient(threadId, {
            project_id: recipient.projectId,
            kind: recipient.kind,
            source: recipient.source,
            target_id: recipient.targetId,
          }),
        ),
      ),
    removeRecipient: (threadId, recipientId) =>
      call(async () => recipientView(await runtime.removeRecipient(threadId, recipientId))),
    // The user's Send: explicit thread recipients with their frozen labels,
    // no authority, evidence or mention field (the backend builds those).
    admitForDelivery: (entryId, recipients) =>
      call(async () => {
        const result = await runtime.admit(
          entryId,
          recipients.map((recipient) => ({
            thread_recipient_id: recipient.threadRecipientId,
            label: recipient.label,
          })),
        );
        return {
          entryId: result.entry_id,
          entryAlias: result.entry_ref,
          replayed: result.replayed,
          recipients: result.recipients.map(admittedView),
        };
      }),
    // Only the fields of the receipt's own state are sent.
    recordReceipt: (snapshotId, receipt) =>
      call(async () => {
        await runtime.recordReceipt(
          snapshotId,
          receipt.state === "accepted_by_bus"
            ? { state: receipt.state, provider_id: receipt.providerId, message_id: receipt.messageId }
            : { state: receipt.state, detail: receipt.detail },
        );
      }),
    subscribe: subscribeToChanges,
  };
}

/** The runtime comments port, or `null` outside a runtime. */
export function useRuntimeCommentsPort(): CommentsPort | null {
  const runtime = useLensRuntimeOptional();
  return useMemo(
    () => (runtime ? createRuntimeCommentsPort(runtime.comments) : null),
    [runtime],
  );
}

function subjectKey(subject: CommentSubjectInput): string {
  return subject.kind === "task"
    ? subject.taskId
    : `${subject.projectId ?? ""}:${subject.path}`;
}

function subjectFilter(subject: CommentSubjectInput): CommentSubjectFilter {
  if (subject.kind === "task") return { kind: "task", taskId: subject.taskId };
  return subject.projectId === undefined
    ? { kind: "file_range", path: subject.path }
    : { kind: "file_range", projectId: subject.projectId, path: subject.path };
}

function wireSubject(subject: CommentSubjectInput): CommentSubject {
  if (subject.kind === "task") return { kind: "task", v: 1, taskId: subject.taskId };
  // Only the stored fields, and only those given: the backend refuses unknown
  // fields, so display-only hints never reach it.
  const { kind: _kind, range, ...rest } = subject;
  return {
    ...definedOnly(rest),
    kind: "file_range",
    v: 1,
    path: subject.path,
    quote: subject.quote,
    range: definedOnly(range),
  };
}

function definedOnly<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter((entry) => entry[1] !== undefined),
  ) as T;
}

function threadView(thread: CommentThread): CommentThreadView {
  return {
    id: thread.id,
    alias: thread.ref,
    state: thread.state === "closed" ? "closed" : "open",
    title: thread.title ?? null,
    subjectAlias: thread.subject_ref ?? null,
    entryCount: typeof thread.entry_count === "number" ? thread.entry_count : 0,
    createdAt: thread.created_at,
    closedAt: thread.closed_at ?? null,
  };
}

function threadPageView(page: CommentThreadPage): CommentThreadPageView {
  return {
    thread: threadView(page.thread),
    entries: (Array.isArray(page.entries) ? page.entries : []).map(entryView),
    olderEntries: typeof page.entries_before === "number" ? page.entries_before : null,
  };
}

const AUTHOR_KIND: Record<CommentProvenance, CommentAuthorKind> = {
  local: "user",
  relay: "agent",
  reply_door: "reply_door",
  unrecognised: "unrecognised",
};

const FALLBACK_LABEL: Record<CommentProvenance, string> = {
  local: "User",
  relay: "Agent",
  reply_door: "Agent",
  unrecognised: "",
};

function entryView(entry: CommentEntry): CommentEntryView {
  const provenance = provenanceOf(entry);
  return {
    id: entry.id,
    alias: entry.ref,
    number: entry.number,
    threadId: entry.thread_id,
    author: authorView(entry, provenance),
    provenance,
    body: String(entry.body ?? ""),
    createdAt: entry.created_at,
    delivery: (Array.isArray(entry.recipients) ? entry.recipients : []).map(deliveryView),
  };
}

/**
 * The author as the view may show it. An unrecognised row exposes neither its
 * stored label nor its stored id. Only a recognised agent row (a verified
 * relay or a door reply) carries the stored author id, as avatar seed
 * material: it is read from the stored author alone, never from a capability,
 * relay or request id, and it is not authenticated caller proof.
 */
type AuthorEvidence = Pick<CommentEntryPreview,
  "kind" | "author" | "source" | "relay" | "reply_to_entry_id" | "reply_capability_id"
>;

function authorView(entry: AuthorEvidence, provenance: CommentProvenance): CommentEntryView["author"] {
  const kind = AUTHOR_KIND[provenance];
  if (provenance === "unrecognised") return { kind, label: FALLBACK_LABEL[provenance] };
  const storedId = entry.author?.id;
  const agentRow = provenance === "relay" || provenance === "reply_door";
  const label = agentRow
    ? agentDisplayName(entry.author?.label, storedId) ?? FALLBACK_LABEL[provenance]
    : entry.author?.label || storedId || FALLBACK_LABEL[provenance];
  return agentRow && present(storedId) ? { kind, label, id: storedId } : { kind, label };
}

/**
 * The explicit provenance cases (C40 mapping rule). A comment is the user's
 * only when its source is `local_user`. A `relay` is an agent's only with its
 * relay ids and an agent author. A `local_reply_door` reply is the door's only
 * with its stored evidence: the capability it consumed and the comment it
 * answers, no relay ids, an agent-authored `reply` for a named recipient. Any
 * other source (one added later included) or incomplete evidence is
 * unrecognised: it never falls through to the user or to a verified agent.
 */
function provenanceOf(entry: AuthorEvidence): CommentProvenance {
  switch (entry.source) {
    case "local_user":
      return "local";
    case "relay":
      return hasRelayIds(entry.relay) && entry.author?.type === "agent" ? "relay" : "unrecognised";
    case "local_reply_door":
      return hasDoorEvidence(entry) ? "reply_door" : "unrecognised";
    default:
      return "unrecognised";
  }
}

function hasRelayIds(relay: CommentEntry["relay"] | undefined): boolean {
  return Boolean(relay) && present(relay?.provider_id) && present(relay?.message_id);
}

// `reply_capability_id` is a provenance reference, read here only to recognise
// the row. It is never copied into the view, so no component can display it.
function hasDoorEvidence(entry: AuthorEvidence): boolean {
  return (
    present(entry.reply_capability_id) &&
    present(entry.reply_to_entry_id) &&
    (entry.relay === null || entry.relay === undefined) &&
    entry.kind === "reply" &&
    entry.author?.type === "agent" &&
    (present(entry.author.label) || present(entry.author.id))
  );
}

function present(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function deliveryView(recipient: CommentEntryRecipient): CommentDeliveryView {
  const messageId = recipient.delivery?.message_id;
  return {
    snapshotId: recipient.id,
    threadRecipientId: present(recipient.thread_recipient_id) ? recipient.thread_recipient_id : null,
    recipientLabel: present(recipient.label) ? recipient.label : recipientLabel(recipient.recipient),
    targetId: recipient.recipient?.target_id ?? "",
    recipient: recipientIdentity(recipient.recipient),
    state: receiptState(recipient.delivery?.state),
    detail: recipient.delivery?.detail ?? "",
    messageId: present(messageId) ? messageId : null,
  };
}

/** A recorded state as the view may show it: never upgraded, unknown when unrecognised. */
function receiptState(recorded: unknown): CommentReceiptStateView | null {
  if (recorded === undefined || recorded === null) return null;
  return typeof recorded === "string" && RECEIPT_STATES.has(recorded)
    ? (recorded as CommentReceiptStateView)
    : "unknown";
}

/**
 * One admitted recipient. Readiness is the backend's (`reply_ready`); a
 * missing or malformed value is never ready. The request id is not copied:
 * it is inside the message, which is what is sent.
 */
function admittedView(recipient: CommentDeliveryRecipient): CommentAdmittedRecipientView {
  const ready = recipient.reply_ready === true && typeof recipient.message === "string";
  return {
    snapshotId: recipient.snapshot_id,
    recipient: recipientIdentity(recipient.recipient),
    label: recipient.label,
    replyReady: ready,
    replyProblem: ready ? null : replyProblem(recipient),
    deliveryState: receiptState(recipient.delivery_state),
    message: typeof recipient.message === "string" ? recipient.message : "",
  };
}

function replyProblem(recipient: CommentDeliveryRecipient): string {
  switch (recipient.capability_state) {
    case "revoked":
      return "Its reply key was withdrawn (the thread was closed or the agent was unlinked).";
    case "consumed":
      return "The agent already replied with its reply key.";
    default:
      break;
  }
  if (recipient.credential !== "present") return "Its reply key is not available in this Lens profile.";
  return "Its reply key has expired.";
}

function recipientView(recipient: CommentThreadRecipient): CommentRecipientView {
  return {
    id: recipient.id,
    label: recipientLabel(recipient.recipient),
    ...recipientIdentity(recipient.recipient),
    removed: recipient.removed_at !== null && recipient.removed_at !== undefined,
  };
}

function recipientIdentity(identity: CommentRecipientIdentity | undefined): CommentRecipientInput {
  return {
    projectId: identity?.project_id ?? "",
    kind: identity?.kind ?? "",
    source: identity?.source ?? "",
    targetId: identity?.target_id ?? "",
  };
}

function recipientLabel(identity: CommentRecipientIdentity | undefined): string {
  return identity?.target_id || identity?.kind || "recipient";
}

function subscribeToChanges(listener: (change: CommentsChange) => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => undefined;
  }
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    const record =
      detail && typeof detail === "object" ? (detail as Record<string, unknown>) : {};
    listener({
      threadId: typeof record.threadId === "string" ? record.threadId : null,
      subjectKind: typeof record.subjectKind === "string" ? record.subjectKind : null,
      subjectKey: typeof record.subjectKey === "string" ? record.subjectKey : null,
      change: typeof record.change === "string" ? record.change : null,
    });
  };
  window.addEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, handler);
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    window.removeEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, handler);
  };
}

function clamp(value: number | undefined, high: number): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.min(high, Math.max(1, Math.floor(value)));
}

async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw toPortError(error);
  }
}

/** Keep the backend's words; classify them so the UI can choose a state. */
export function toPortError(error: unknown): CommentsPortError {
  if (error instanceof CommentsPortError) return error;
  const raw =
    error instanceof Error && error.message
      ? error.message
      : typeof error === "string" && error
        ? error
        : "The comment store did not answer.";
  return new CommentsPortError(classify(raw), backendMessage(raw));
}

/**
 * The backend's own words without transport prefixes: Electron's "Error
 * invoking remote method ...: Error: " and the bridge's "comments.verb: ".
 */
export function backendMessage(raw: string): string {
  return raw
    .replace(/^Error invoking remote method '[^']*':\s*/, "")
    .replace(/^[A-Za-z]*Error:\s*/, "")
    .replace(/^[a-z_]+\.[a-z_]+:\s*/, "");
}

function classify(message: string): CommentsPortErrorCode {
  // First: a refused comment store, whatever its reason says ("must",
  // "cannot", "not found" or "is closed" included).
  if (isCommentStoreUnavailableError(message)) return "store_unavailable";
  if (/\bis closed\b/i.test(message)) return "thread_closed";
  if (/\bnot found\b/i.test(message)) return "not_found";
  // The reply door is a send-side precondition, not a malformed request.
  if (/reply door is not running/i.test(message)) return "failed";
  if (
    /bridge is not available|does not implement|timed out|bridge exited/i.test(message)
  ) {
    return "unavailable";
  }
  if (
    /\b(must|cannot|invalid|exceeds|contains control|at most|needs|forbid)/i.test(message)
  ) {
    return "invalid";
  }
  return "failed";
}
