// The one adapter between the comments port and the `comments` runtime
// namespace (C39 wire shapes). Every wire field name lives in this file; the
// shared UI sees only the port's types (CommentsPort.ts).
import { OUT_OF_PROCESS_SAFETY_POLL_MS } from "@/runtime/lanes/boardLane";
import { useMemo } from "react";
import { agentDisplayName } from "./CommentDeliveryPort";
import { LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import {
  isCommentStoreUnavailableError,
  type CommentDecisionSummary,
  type CommentDeliveryRecipient,
  type CommentEntry,
  type CommentDeliveryBatch,
  type CommentEntryPreview,
  type CommentEntryRecipient,
  type CommentFileChange,
  type CommentFileOwner,
  type CommentFileOwnerResult,
  type CommentLastSent,
  type CommentRecipientIdentity,
  type CommentReplier,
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
  type CommentDirectRecipientInput,
  type CommentEntryView,
  type CommentExpectedMembershipView,
  type CommentLinkProof,
  type CommentWritePreconditions,
  type CommentDeliveryBatchMemberInputView,
  type CommentDeliveryBatchView,
  type CommentFileBlockKind,
  type CommentFileChangeView,
  type CommentFileLocationView,
  type CommentFileOwnershipView,
  type CommentFileOwnerView,
  type CommentFileOwnerEndpoint,
  type CommentFileUnsentItemView,
  type CommentProvenance,
  type CommentReceiptInputView,
  type CommentReceiptStateView,
  type CommentRecipientInput,
  type CommentLastSentView,
  type CommentRecipientView,
  type CommentReplierView,
  type CommentSubjectInput,
  type CommentThreadPageView,
  type CommentThreadView,
  type CommentsChange,
  type CommentsPort,
  type CommentsPortErrorCode,
  type DecisionDiscussionSummary,
  type DeliveringCommentsPort,
  type ProjectTaskCommentThread,
  type TaskDiscussionSummary,
} from "./CommentsPort";

type CommentsRuntime = LensRuntimeContract["comments"];

// Backend bounds (lens/domains/comments/threads.py); clamped here so a caller
// can never be refused for asking too much.
const ENTRY_LIMIT_MAX = 100;
const THREAD_LIMIT_MAX = 50;
const ENTRIES_PAGE_MAX = 200;
const TASK_SUMMARIES_MAX = 200;
const FILE_CHANGES_MAX = 100;

const RECEIPT_STATES = new Set(["not_sent", "accepted_by_bus", "failed", "unknown"]);

type TaskSummaryRow = Awaited<ReturnType<CommentsRuntime["listTaskSummaries"]>>["summaries"][number] & {
  state?: CommentThread["state"];
  only_thread?: { id: string; created_at: number } | null;
};

async function readTaskSummaries(runtime: CommentsRuntime, taskIds: readonly string[]): Promise<TaskSummaryRow[]> {
  const ids = [...new Set(taskIds)];
  const rows: TaskSummaryRow[] = [];
  for (let i = 0; i < ids.length; i += TASK_SUMMARIES_MAX) {
    const batch = await runtime.listTaskSummaries(ids.slice(i, i + TASK_SUMMARIES_MAX));
    rows.push(...batch.summaries);
  }
  return rows;
}

function taskSummaryView(row: TaskSummaryRow) {
  return {
    taskId: row.task_id, count: row.count,
    latest: row.latest && entryPreview(row.latest, row.latest.preview),
  };
}

async function readSubjectDiscussions(runtime: CommentsRuntime, taskId: string): Promise<ProjectTaskCommentThread[]> {
  const rows: ProjectTaskCommentThread[] = [];
  let before: number | null = null;
  do {
    const page = await runtime.listThreads({ subject: { kind: "task", taskId: taskId } }, {
      entry_limit: 1, thread_limit: THREAD_LIMIT_MAX, threads_before: before ?? undefined,
    });
    for (const { thread, entries } of page.threads) {
      if (thread.subject_kind !== "task" || thread.subject_key !== taskId) continue;
      const entry = entries[0];
      rows.push({
        threadId: thread.id, taskId: thread.subject_key, state: thread.state,
        count: thread.entry_count, createdAt: thread.created_at,
        latest: entry ? entryPreview(entry, Array.from(entry.body).slice(0, 160).join("")) : null,
      });
    }
    const next = page.threads_before;
    if (next !== null && (!Number.isSafeInteger(next) || next < 1 || (before !== null && next >= before))) {
      throw new Error("Invalid comment thread page cursor.");
    }
    before = next;
  } while (before !== null);
  return rows;
}

async function legacySummaryState(runtime: CommentsRuntime, row: TaskSummaryRow) {
  const discussions = await readSubjectDiscussions(runtime, row.task_id);
  if (row.latest) {
    const latestId = row.latest.id;
    // A newer entry can supersede the preview between these two reads.
    return discussions.find(({ latest }) => latest?.id === latestId)?.state ?? "unknown";
  }
  if (!discussions.length) return "unknown";
  return discussions.some(({ state }) => state === "open") ? "open" : "closed";
}

async function readTaskMarks(runtime: CommentsRuntime, taskIds: readonly string[]): Promise<TaskDiscussionSummary[]> {
  const marks: TaskDiscussionSummary[] = [];
  for (const row of await readTaskSummaries(runtime, taskIds)) {
    marks.push({ ...taskSummaryView(row), state: row.state ?? await legacySummaryState(runtime, row) });
  }
  return marks;
}

/** Multiple discussions on one task cannot share a count, last speaker or position in the list. */
async function readTaskCommentThreads(runtime: CommentsRuntime, taskIds: readonly string[]): Promise<ProjectTaskCommentThread[]> {
  const rows: ProjectTaskCommentThread[] = [];
  for (const row of await readTaskSummaries(runtime, taskIds)) {
    if (row.only_thread && row.state) {
      rows.push({ ...taskSummaryView(row), state: row.state, threadId: row.only_thread.id, createdAt: row.only_thread.created_at });
    } else {
      for (const discussion of await readSubjectDiscussions(runtime, row.task_id)) rows.push(discussion);
    }
  }
  return rows;
}

/** A decision row as the view may show it; anything it cannot read refuses the whole answer. */
function decisionSummaryView(row: CommentDecisionSummary): DecisionDiscussionSummary {
  const count = row?.count;
  const openThreads = row?.open_threads;
  if (
    !present(row?.decision_id) ||
    !Number.isSafeInteger(count) || count < 0 ||
    !Number.isSafeInteger(openThreads) || openThreads < 0 ||
    (row.state !== "open" && row.state !== "closed")
  ) {
    throw new Error("Invalid decision discussion summary.");
  }
  return {
    decisionId: row.decision_id,
    decisionRef: typeof row.ref === "string" && /^D-[1-9]\d*$/.test(row.ref) ? row.ref : null,
    title: typeof row.title === "string" && row.title ? row.title : null,
    count, openThreads, state: row.state,
    latest: row.latest ? entryPreview(row.latest, row.latest.preview) : null,
  };
}

async function readProjectDecisionSummaries(
  runtime: CommentsRuntime,
  projectId: string,
): Promise<{ rows: DecisionDiscussionSummary[]; more: boolean }> {
  const result = await runtime.listProjectDecisionSummaries(projectId);
  if (!Array.isArray(result?.summaries)) throw new Error("Invalid decision discussion summaries.");
  return { rows: result.summaries.map(decisionSummaryView), more: result.has_more === true };
}

async function readDecisionSummaries(
  runtime: CommentsRuntime,
  decisionIds: readonly string[],
): Promise<DecisionDiscussionSummary[]> {
  const ids = [...new Set(decisionIds)];
  const rows: DecisionDiscussionSummary[] = [];
  for (let i = 0; i < ids.length; i += TASK_SUMMARIES_MAX) {
    const batch = await runtime.listDecisionSummaries(ids.slice(i, i + TASK_SUMMARIES_MAX));
    if (!Array.isArray(batch?.summaries)) throw new Error("Invalid decision discussion summaries.");
    rows.push(...batch.summaries.map(decisionSummaryView));
  }
  return rows;
}

/** The shown project a decision thread's open must match (none for a view of every project). */
function expectedProject(subject: CommentSubjectInput): { expect_project_id?: string } {
  return subject.kind === "decision" && typeof subject.projectId === "string" && subject.projectId
    ? { expect_project_id: subject.projectId }
    : {};
}

export function createRuntimeCommentsPort(runtime: CommentsRuntime): DeliveringCommentsPort &
  Required<Pick<CommentsPort,
    "listTaskSummaries" | "listTaskCommentThreads" | "listDecisionSummaries" | "listProjectDecisionSummaries"
    | "observeFile" | "listFileChanges"
  >> {
  return {
    subjectKey,
    listTaskSummaries: (taskIds) => call(() => readTaskMarks(runtime, taskIds)),
    listTaskCommentThreads: (taskIds) => call(() => readTaskCommentThreads(runtime, taskIds)),
    listDecisionSummaries: (decisionIds) => call(() => readDecisionSummaries(runtime, decisionIds)),
    listProjectDecisionSummaries: (projectId) => call(() => readProjectDecisionSummaries(runtime, projectId)),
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
          lastSent: lastSentView(result.last_sent),
          subjectClosed: result.subject_closed ?? null,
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
            {
              ...(options.title === undefined ? {} : { title: options.title }),
              ...expectedProject(subject),
            },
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
    listRecipientContext: (threadId) =>
      call(async () => {
        const result = await runtime.listRecipients(threadId, { include_removed: true });
        return {
          recipients: result.recipients.map(recipientView),
          repliers: (Array.isArray(result.repliers) ? result.repliers : []).flatMap(replierView),
        };
      }),
    addRecipient: (threadId, recipient, options) =>
      call(async () =>
        recipientView(
          await runtime.addRecipient(threadId, {
            project_id: recipient.projectId,
            kind: recipient.kind,
            source: recipient.source,
            target_id: recipient.targetId,
          }, expectedWire(options?.expectedMembership), linksWire(options?.expectedLinks)),
        ),
      ),
    removeRecipient: (threadId, recipientId) =>
      call(async () => recipientView(await runtime.removeRecipient(threadId, recipientId))),
    // The user's Send: explicit thread recipients with their frozen labels,
    // no authority, evidence or mention field (the backend builds those).
    admitForDelivery: (entryId, recipients, options) =>
      call(async () => {
        const directWire = options?.directRecipients?.length
          ? options.directRecipients.map((item) => ({
              endpoint: fileOwnerEndpointWire(item.endpoint),
              label: item.label,
            }))
          : undefined;
        const result = await runtime.admit(
          entryId,
          recipients.map((recipient) => ({
            thread_recipient_id: recipient.threadRecipientId,
            label: recipient.label,
          })),
          expectedWire(options?.expectedMembership),
          linksWire(options?.expectedLinks),
          options?.forBatch,
          options?.fileOwner ? fileOwnerEndpointWire(options.fileOwner) : undefined,
          directWire,
          options?.expectedFileOwner ? fileOwnerEndpointWire(options.expectedFileOwner) : undefined,
          options?.expectedFileOwnerLabel,
          options?.directRecipient
            ? {
                endpoint: fileOwnerEndpointWire(options.directRecipient.endpoint),
                label: options.directRecipient.label,
              }
            : undefined,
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
    ...(typeof runtime.resetDelivery === "function"
      ? {
          resetDelivery: (entryId: string, options?: { allowUnknown?: boolean }) =>
            call(async () => {
              const result = await runtime.resetDelivery!(entryId, {
                ...(options?.allowUnknown ? { allow_unknown: true } : {}),
              });
              return Boolean(result?.cleared);
            }),
        }
      : {}),
    ...(typeof runtime.retargetRecipient === "function"
      ? {
          retargetRecipient: (
            entryId: string,
            snapshotId: string,
            options: CommentWritePreconditions & {
              recipient?: { threadRecipientId: string; label: string };
              directRecipient?: CommentDirectRecipientInput;
              allowUnknown?: boolean;
            },
          ) =>
            call(async () => {
              const result = await runtime.retargetRecipient!(entryId, snapshotId, {
                ...(options.recipient
                  ? {
                      recipient: {
                        thread_recipient_id: options.recipient.threadRecipientId,
                        label: options.recipient.label,
                      },
                    }
                  : {}),
                ...(options.directRecipient
                  ? {
                      direct_recipient: {
                        endpoint: fileOwnerEndpointWire(options.directRecipient.endpoint),
                        label: options.directRecipient.label,
                      },
                    }
                  : {}),
                expected_membership: expectedWire(options.expectedMembership),
                expected_links: linksWire(options.expectedLinks),
                ...(options.allowUnknown ? { allow_unknown: true } : {}),
              });
              return {
                entryId: result.entry_id,
                entryAlias: result.entry_ref,
                replacedSnapshotId: result.replaced_snapshot_id,
                recipient: admittedView(result.recipient),
              };
            }),
        }
      : {}),
    observeFile: (path) =>
      call(async () => {
        const result = await runtime.observeFile(path);
        return {
          path: result.path,
          tracked: Boolean(result.tracked),
          exists: Boolean(result.exists),
          changed: Boolean(result.changed),
          // "No project" is only an explicit null; an answer that does not say is undefined.
          projectId: typeof result.project_id === "string" && result.project_id
            ? result.project_id
            : result.project_id === null ? null : undefined,
          change: result.change ? fileChangeView(result.change) : null,
        };
      }),
    listFileChanges: (path, options = {}) =>
      call(async () => {
        const result = await runtime.listFileChanges(path, {
          before: options.olderThan,
          limit: clamp(options.limit, FILE_CHANGES_MAX),
        });
        return {
          path: result.path,
          changes: result.changes.map(fileChangeView),
          olderChanges: result.before,
        };
      }),
    ...(typeof runtime.getFileOwner === "function"
      ? {
          getFileOwner: (path: string) =>
            call(async () => fileOwnershipView(await runtime.getFileOwner!(path))),
        }
      : {}),
    ...(typeof runtime.setFileOwner === "function"
      ? {
          setFileOwner: (path: string, owner: CommentFileOwnerView | null) =>
            call(async () =>
              fileOwnershipView(
                await runtime.setFileOwner!(path, owner ? fileOwnerWire(owner) : null),
              ),
            ),
        }
      : {}),
    ...(typeof runtime.listFileUnsent === "function"
      ? {
          listFileUnsent: (path: string, options: { limit?: number } = {}) =>
            call(async (): Promise<CommentFileUnsentItemView[]> => {
              const result = await runtime.listFileUnsent!(path, options);
              return result.items.map((item) => ({
                thread: threadView(item.thread),
                entry: entryView(item.entry),
              }));
            }),
        }
      : {}),
    ...(typeof runtime.prepareDeliveryBatch === "function"
      ? {
          prepareDeliveryBatch: (args: {
            path: string;
            recipient: CommentRecipientInput;
            recipientLabel: string;
            messageBody: string;
            members: readonly CommentDeliveryBatchMemberInputView[];
            replayOnly?: boolean;
            reviewSnapshot?: { sha256: string | null; requested?: boolean };
          }) =>
            call(async () => {
              const result = await runtime.prepareDeliveryBatch!({
                path: args.path,
                recipient: {
                  project_id: args.recipient.projectId,
                  kind: args.recipient.kind,
                  source: args.recipient.source,
                  target_id: args.recipient.targetId,
                },
                recipient_label: args.recipientLabel,
                message_body: args.messageBody,
                members: args.members.map((member) => ({
                  entry_recipient_id: member.entryRecipientId,
                  thread_id: member.threadId,
                  entry_id: member.entryId,
                })),
                ...(args.replayOnly ? { replay_only: true } : {}),
                ...(args.reviewSnapshot ? { review_snapshot: args.reviewSnapshot } : {}),
              });
              return {
                batch: result.batch ? deliveryBatchView(result.batch) : null,
                replayed: Boolean(result.replayed),
                resumable: Boolean(result.resumable),
              };
            }),
        }
      : {}),
    ...(typeof runtime.recordBatchReceipt === "function"
      ? {
          recordBatchReceipt: (batchId: string, receipt: CommentReceiptInputView) =>
            call(async () =>
              deliveryBatchView(
                await runtime.recordBatchReceipt!(
                  batchId,
                  receipt.state === "accepted_by_bus"
                    ? { state: receipt.state, provider_id: receipt.providerId, message_id: receipt.messageId }
                    : { state: receipt.state, detail: receipt.detail },
                ),
              ),
            ),
        }
      : {}),
    subscribe: (listener) => subscribeToChanges(runtime, listener),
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
  if (subject.kind === "task") return subject.taskId;
  if (subject.kind === "decision") return subject.decisionId;
  if (subject.kind === "file") return subject.path;
  return `${subject.projectId ?? ""}:${subject.path}`;
}

function subjectFilter(subject: CommentSubjectInput): CommentSubjectFilter {
  if (subject.kind === "task") return { kind: "task", taskId: subject.taskId };
  if (subject.kind === "decision") return { kind: "decision", decisionId: subject.decisionId };
  if (subject.kind === "file") return { kind: "file", path: subject.path };
  return subject.projectId === undefined
    ? { kind: "file_range", path: subject.path }
    : { kind: "file_range", projectId: subject.projectId, path: subject.path };
}

function wireSubject(subject: CommentSubjectInput): CommentSubject {
  if (subject.kind === "task") return { kind: "task", v: 1, taskId: subject.taskId };
  // The id only: the alias, title and shown project never reach the stored subject.
  if (subject.kind === "decision") return { kind: "decision", v: 1, decisionId: subject.decisionId };
  if (subject.kind === "file") {
    const placement = subject.placement;
    if (!placement) throw new CommentsPortError("invalid", "A file comment needs the lines it is about.");
    return {
      ...definedOnly({
        quote: placement.quote,
        projectId: subject.projectId,
        contentHash: placement.block === "list_item" ? placement.contentHash : undefined,
      }),
      kind: "file",
      v: 1,
      path: subject.path,
      startLine: placement.startLine,
      endLine: placement.endLine,
      block: placement.block,
      anchor: placement.anchor,
    };
  }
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
  const view: CommentThreadView = {
    id: thread.id,
    alias: thread.ref,
    state: thread.state === "closed" ? "closed" : "open",
    title: thread.title ?? null,
    subjectAlias: thread.subject_ref ?? null,
    ...(typeof thread.project_id === "string" || thread.project_id === null ? { projectId: thread.project_id } : {}),
    entryCount: typeof thread.entry_count === "number" ? thread.entry_count : 0,
    createdAt: thread.created_at,
    closedAt: thread.closed_at ?? null,
    closedReason: thread.state === "closed" ? thread.closed_reason ?? null : null,
  };
  const location = thread.subject_kind === "file" ? fileLocationView(thread) : null;
  return location ? { ...view, location } : view;
}

const FILE_BLOCKS = new Set<CommentFileBlockKind>([
  "paragraph", "heading", "list", "list_item", "table", "code", "image", "blockquote", "html", "rule", "math", "block",
]);

function lineNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** A file thread's placement (its subject) and where it is now (its anchor row). */
function fileLocationView(thread: CommentThread): CommentFileLocationView | null {
  const subject = thread.subject as Record<string, unknown>;
  const path = typeof subject.path === "string" ? subject.path : null;
  const placedStart = lineNumber(subject.startLine);
  const placedEnd = lineNumber(subject.endLine);
  const anchor = typeof subject.anchor === "string" ? subject.anchor : null;
  if (!path || placedStart === null || placedEnd === null || anchor === null) return null;
  const block = typeof subject.block === "string" && FILE_BLOCKS.has(subject.block as CommentFileBlockKind)
    ? (subject.block as CommentFileBlockKind)
    : "block";
  const now = thread.file_anchor ?? null;
  const startLine = lineNumber(now?.start_line) ?? placedStart;
  const endLine = Math.max(startLine, lineNumber(now?.end_line) ?? placedEnd);
  const state = now?.state === "edited" || now?.state === "drifted" ? now.state : "placed";
  return {
    path,
    block,
    anchor,
    ...(typeof subject.quote === "string" && subject.quote ? { quote: subject.quote } : {}),
    ...(block === "list_item" && typeof subject.contentHash === "string" ? { contentHash: subject.contentHash } : {}),
    startLine,
    endLine,
    placedStartLine: placedStart,
    placedEndLine: placedEnd,
    state,
    changeAlias: typeof now?.change_ref === "string" ? now.change_ref : null,
  };
}

function fileChangeView(change: CommentFileChange): CommentFileChangeView {
  return {
    id: change.id,
    alias: change.ref,
    path: change.path,
    changedAt: change.changed_at,
    author: typeof change.author === "string" && change.author ? change.author : null,
    added: change.added,
    removed: change.removed,
    diff: String(change.diff ?? ""),
    truncated: Boolean(change.truncated),
    moved: (Array.isArray(change.moved) ? change.moved : []).map((item) => ({
      threadId: item.thread_id,
      threadAlias: item.thread_ref,
      state: item.state === "edited" || item.state === "drifted" ? item.state : "placed",
      fromLines: [item.from_start, item.from_end],
      toLines: [item.to_start, item.to_end],
    })),
  };
}

function fileOwnerEndpointWire(endpoint: CommentFileOwnerEndpoint) {
  return { provider_id: endpoint.providerId, gateway_url: endpoint.gatewayUrl,
    agent_id: endpoint.agentId, node: endpoint.node };
}

function fileOwnerWire(owner: CommentFileOwnerView): CommentFileOwner {
  return {
    kind: owner.kind,
    id: owner.id,
    label: owner.label,
    ...(owner.direct ? { direct: fileOwnerEndpointWire(owner.direct) } : {}),
    recipient: owner.recipient
      ? {
          project_id: owner.recipient.projectId,
          kind: owner.recipient.kind,
          source: owner.recipient.source,
          target_id: owner.recipient.targetId,
        }
      : null,
  };
}

function fileOwnershipView(result: CommentFileOwnerResult): CommentFileOwnershipView {
  const owner = result.owner
    ? {
        kind: result.owner.kind === "human" ? ("human" as const) : ("agent" as const),
        id: result.owner.id,
        label: result.owner.label,
        ...(result.owner.direct ? { direct: {
          providerId: result.owner.direct.provider_id,
          gatewayUrl: result.owner.direct.gateway_url,
          agentId: result.owner.direct.agent_id,
          node: result.owner.direct.node ?? null,
        } } : {}),
        recipient: result.owner.recipient
          ? {
              projectId: result.owner.recipient.project_id,
              kind: result.owner.recipient.kind,
              source: result.owner.recipient.source,
              targetId: result.owner.recipient.target_id,
            }
          : null,
      }
    : null;
  return {
    path: result.path,
    storageKind: "record",
    owner,
    source:
      result.source === "record" || result.source === "mockup_owner"
        ? result.source
        : "none",
    projectId: typeof result.project_id === "string" && result.project_id ? result.project_id : null,
    explicitlyCleared: result.explicitly_cleared === true,
    lastWriter: result.last_writer
      ? {
          sessionId: result.last_writer.session_id,
          agentId: result.last_writer.agent_id ?? null,
          agentName: result.last_writer.agent_name ?? null,
          projectId: result.last_writer.project_id ?? null,
        }
      : null,
  };
}

function deliveryBatchView(batch: CommentDeliveryBatch): CommentDeliveryBatchView {
  const state =
    batch.state === "accepted_by_bus" || batch.state === "failed" || batch.state === "unknown"
      ? batch.state
      : "pending";
  return {
    id: batch.id,
    path: batch.path,
    idempotencyKey: batch.idempotency_key,
    recipient: {
      projectId: batch.recipient.project_id,
      kind: batch.recipient.kind,
      source: batch.recipient.source,
      targetId: batch.recipient.target_id,
    },
    recipientLabel: batch.recipient_label,
    messageBody: batch.message_body,
    state,
    providerId: batch.provider_id ?? null,
    messageId: batch.message_id ?? null,
    detail: batch.detail ?? "",
    members: (Array.isArray(batch.members) ? batch.members : []).map((member) => ({
      ordinal: member.ordinal,
      entryRecipientId: member.entry_recipient_id,
      threadId: member.thread_id,
      entryId: member.entry_id,
    })),
    createdAt: batch.created_at,
    updatedAt: batch.updated_at,
  };
}

function threadPageView(page: CommentThreadPage): CommentThreadPageView {
  const inlineRecipients = Array.isArray(page.recipients) && Array.isArray(page.repliers)
    ? {
        recipients: page.recipients.map(recipientView),
        repliers: page.repliers.flatMap(replierView),
      }
    : {};
  return {
    thread: threadView(page.thread),
    entries: (Array.isArray(page.entries) ? page.entries : []).map(entryView),
    olderEntries: typeof page.entries_before === "number" ? page.entries_before : null,
    ...inlineRecipients,
  };
}

const AUTHOR_KIND: Record<CommentProvenance, CommentAuthorKind> = {
  local: "user",
  relay: "agent",
  script: "agent",
  reply_door: "reply_door",
  unrecognised: "unrecognised",
};

const FALLBACK_LABEL: Record<CommentProvenance, string> = {
  local: "User",
  relay: "Agent",
  script: "Agent",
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
 * relay, script or door reply) carries the stored author id, as avatar seed
 * material: it is read from the stored author alone, never from a capability,
 * relay or request id, and it is not authenticated caller proof.
 */
type AuthorEvidence = Pick<CommentEntryPreview,
  "kind" | "author" | "source" | "relay" | "reply_to_entry_id" | "reply_capability_id"
>;

function entryPreview(entry: CommentEntryPreview | CommentEntry, preview: string): NonNullable<TaskDiscussionSummary["latest"]> {
  return {
    id: entry.id, createdAt: entry.created_at, preview,
    author: authorView(entry, provenanceOf(entry)),
  };
}

function authorView(entry: AuthorEvidence, provenance: CommentProvenance): CommentEntryView["author"] {
  const kind = AUTHOR_KIND[provenance];
  if (provenance === "unrecognised") return { kind, label: FALLBACK_LABEL[provenance] };
  const storedId = entry.author?.id;
  if (provenance === "script") return { kind, id: storedId, label: entry.author.label || storedId };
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
    case "local_script":
      return entry.kind === "reply" && entry.author?.type === "agent" && present(entry.author.id)
        && !entry.relay && !entry.reply_to_entry_id && !entry.reply_capability_id ? "script" : "unrecognised";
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

function admittedView(recipient: CommentDeliveryRecipient): CommentAdmittedRecipientView {
  return {
    snapshotId: recipient.snapshot_id,
    recipient: recipientIdentity(recipient.recipient),
    label: recipient.label,
    deliveryState: receiptState(recipient.delivery_state),
    message: recipient.message,
  };
}

const REPLIER_VIA: Record<string, CommentReplierView["via"]> = {
  relay: "relay",
  local_reply_door: "reply_door",
  local_script: "script",
};

/** A replier as a suggestion source; an unreadable row is dropped. */
function replierView(replier: CommentReplier): CommentReplierView[] {
  const via = REPLIER_VIA[replier?.source];
  if (!via || typeof replier.author_id !== "string" || !replier.author_id || typeof replier.last_reply_at !== "number") return [];
  return [{
    via,
    authorId: replier.author_id,
    label: typeof replier.author_label === "string" && replier.author_label ? replier.author_label : replier.author_id,
    lastReplyAt: replier.last_reply_at,
  }];
}

/** The last accepted send, only with a complete identity (else no suggestion). */
function lastSentView(lastSent: CommentLastSent | null | undefined): CommentLastSentView | null {
  if (!lastSent?.recipient || typeof lastSent.sent_at !== "number") return null;
  const identity = recipientIdentity(lastSent.recipient);
  if (!identity.projectId || !identity.kind || !identity.source || !identity.targetId) return null;
  return { ...identity, label: lastSent.label || identity.targetId, sentAt: lastSent.sent_at };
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

type ChangeListener = (change: CommentsChange) => void;
type EntryWatch = { listeners: Set<ChangeListener>; stop: () => void };
const entryWatches = new WeakMap<CommentsRuntime, EntryWatch>();

// A helper process can commit without a Lens event. All panels and cards
// sharing a runtime need only one indexed probe per interval.
function watchEntries(runtime: CommentsRuntime, listener: ChangeListener): () => void {
  let watch = entryWatches.get(runtime);
  if (!watch) {
    const listeners = new Set<ChangeListener>();
    let latest: string | null | undefined;
    let pending = false;
    const poll = async () => {
      if (document.hidden || pending) return;
      pending = true;
      let id: string | null;
      try {
        id = await runtime.latestEntryId();
      } catch {
        // A busy or unavailable store is retried on the next visible tick.
        return;
      } finally {
        pending = false;
      }
      if (document.hidden || id === latest) return;
      // Invalidate even on the first sample: the initial page read may
      // already have completed before an external write and this sample.
      latest = id;
      for (const notify of listeners) {
        notify({ threadId: null, subjectKind: null, subjectKey: null, change: "appended" });
      }
    };
    // T-1170 B3: was 3 s. Ticket/decision discussions arrive on the board
    // lane; this probe stays only for out-of-process SQL writers.
    const timer = window.setInterval(poll, OUT_OF_PROCESS_SAFETY_POLL_MS);
    document.addEventListener("visibilitychange", poll);
    watch = {
      listeners,
      stop: () => {
        window.clearInterval(timer);
        document.removeEventListener("visibilitychange", poll);
        entryWatches.delete(runtime);
      },
    };
    entryWatches.set(runtime, watch);
  }
  watch.listeners.add(listener);
  return () => {
    watch.listeners.delete(listener);
    if (!watch.listeners.size) watch.stop();
  };
}

function subscribeToChanges(runtime: CommentsRuntime, listener: ChangeListener): () => void {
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
      ...(typeof record.recipientId === "string" ? { recipientId: record.recipientId } : {}),
    });
  };
  window.addEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, handler);
  const unwatch = watchEntries(runtime, (change) => listener(change));
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    window.removeEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, handler);
    unwatch();
  };
}

/** The wire form of an expected membership: exact ids, removed `null` when not known. */
function expectedWire(
  expected: CommentExpectedMembershipView | undefined,
): { active: string[]; removed: string[] | null } | undefined {
  if (!expected) return undefined;
  return { active: [...expected.active], removed: expected.removed === null ? null : [...expected.removed] };
}

/** The wire form of the chosen links: each runtime link id with its exact identity. */
function linksWire(
  links: readonly CommentLinkProof[] | undefined,
): { link_id: string; recipient: { project_id: string; kind: string; source: string; target_id: string } }[] | undefined {
  if (!links) return undefined;
  return links.map(({ linkId, recipient }) => ({
    link_id: linkId,
    recipient: { project_id: recipient.projectId, kind: recipient.kind, source: recipient.source, target_id: recipient.targetId },
  }));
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
/** The decision-outcome recipient on the wire (C35): only this adapter names wire fields. */
export function decisionOutcomeRecipientWire(recipient: {
  projectId: string; kind: string; source: string; targetId: string;
}): { project_id: string; kind: string; source: string; target_id: string } {
  return { project_id: recipient.projectId, kind: recipient.kind, source: recipient.source, target_id: recipient.targetId };
}

/** A delivery result as the decision-outcome receipt the backend records. */
export function decisionOutcomeReceiptWire(
  result: { status: string; providerId?: string | null; messageId?: string | null; reason?: string },
): { status: "accepted_by_bus" | "failed" | "unknown"; provider_id?: string; message_id?: string; detail?: string } {
  if (result.status === "accepted") {
    return { status: "accepted_by_bus", provider_id: result.providerId ?? undefined, message_id: result.messageId ?? undefined };
  }
  return { status: result.status === "refused" ? "failed" : "unknown", detail: result.reason };
}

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
  if (/\bcomment_membership_changed\b/.test(message)) return "membership_changed";
  if (/\bcomment_link_changed\b/.test(message)) return "link_changed";
  if (/\bis closed\b/i.test(message)) return "thread_closed";
  if (/\bnot found\b/i.test(message)) return "not_found";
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
