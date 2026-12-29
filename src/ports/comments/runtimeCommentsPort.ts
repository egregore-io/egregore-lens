// The one adapter between the comments port and the `comments` runtime
// namespace (C39 wire shapes). Every wire field name lives in this file; the
// shared UI sees only the port's types (CommentsPort.ts).
import { humanAgentName } from "@/lib/humanLabels";
import type { CommentSendResult } from "@/runtime/types/comments";
import type { AttachmentRef } from "../attachments/AttachmentStore";
import { useMemo } from "react";
import { fileNameOf } from "@/files/paths";
import { elementKey } from "@/threads/subjects";
import { LensStoreError } from "@/threads/storage/transport";
import { LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import {
  isCommentStoreUnavailableError,
  type CommentDecisionSummary,
  type CommentDeliveryRecipient,
  type CommentFileChange,
  type CommentFileOwner,
  type CommentFileOwnerResult,
  type CommentFileSeen,
  type CommentLastSent,
  type CommentReplier,
  type CommentSubject,
  type CommentSubjectFilter,
  type CommentThread,
  type CommentThreadPage,
  type CommentThreadRecipient,
} from "@/runtime/types/comments";
import {
  isDirectRecipient,
  CommentsPortError,
  type CommentAddressedRecipientView,
  type CommentExpectedMembershipView,
  type CommentLinkProof,
  type CommentFileBlockKind,
  type CommentFileChangeView,
  type CommentFileLocationView,
  type CommentFileOwnershipView,
  type CommentFileOwnerView,
  type CommentFileOwnerEndpoint,
  type CommentFileUnsentItemView,
  type CommentFileView,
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
  type ProjectSurfaceThread,
  type TaskDiscussionSummary,
  CommentAddressInput,
  CommentSendView,
} from "./CommentsPort";
import { commentEntryView, entryPreview, present, receiptState, recipientIdentity, recipientLabel, wireAttachments, wireMentions } from "./commentEntries";

type CommentsRuntime = LensRuntimeContract["comments"];

// Backend bounds (lens/domains/comments/threads.py); clamped here so a caller
// can never be refused for asking too much.
const ENTRY_LIMIT_MAX = 100;
const THREAD_LIMIT_MAX = 50;
const ENTRIES_PAGE_MAX = 200;
const TASK_SUMMARIES_MAX = 200;
const FILE_CHANGES_MAX = 100;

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

function surfaceRow(page: CommentThreadPage, projectId: string): ProjectSurfaceThread | null {
  const raw = page.thread;
  if (raw.project_id !== projectId) return null;
  const stored = raw.subject as Record<string, unknown>;
  // Compatibility with hosts predating the preview option, which return one entry.
  const fallback = page.entries[0];
  const latest = page.latest ? entryPreview(page.latest, page.latest.preview)
    : fallback ? entryPreview(fallback, Array.from(fallback.body).slice(0, 160).join("")) : null;
  if (raw.subject_kind === "element") {
    const { owner, elementId, title, link } = stored;
    if (stored.v !== 1 || stored.kind !== "element" || typeof owner !== "string" || typeof elementId !== "string"
      || typeof title !== "string" || typeof link !== "string") return null;
    const thread = threadView(raw);
    return {
      thread, projectId, threadId: thread.id, alias: thread.alias, createdAt: thread.createdAt,
      count: thread.entryCount, state: thread.state, latest, source: "element", path: "", location: "", link,
      subject: { kind: "element", owner, elementId, projectId, title, link }, title: thread.title?.trim() || title,
    };
  }
  const path = stored.path;
  if (stored.v !== 1 || stored.kind !== raw.subject_kind || typeof path !== "string" || !path) return null;
  const thread = threadView(raw);
  let subject: ProjectSurfaceThread["subject"] = null;
  let source: ProjectSurfaceThread["source"];
  let location: string;
  const lines = (start: number, end: number) => start === end ? `Line ${start}` : `Lines ${start}–${end}`;
  if (raw.subject_kind === "file" && thread.location && (raw.subject_key === path || (typeof stored.fileId === "string" && raw.subject_key === stored.fileId))) {
    source = page.is_project_page ? "page" : "file";
    const { startLine, endLine, state } = thread.location;
    location = lines(startLine, endLine) + (state === "drifted" ? " · Detached" : "");
    subject = { kind: "file", path, projectId };
  } else if (raw.subject_kind === "file_range" && stored.projectId === projectId) {
    const range = stored.range as Record<string, unknown> | undefined;
    const startLine = lineNumber(range?.startLine);
    const endLine = lineNumber(range?.endLine);
    if (!startLine || !endLine || typeof stored.quote !== "string") return null;
    source = "file_range";
    location = lines(startLine, endLine) + (typeof stored.revision === "string" ? " · " + stored.revision : "");
    const { v: _version, ...snapshot } = stored;
    subject = snapshot as Extract<CommentSubjectInput, {kind: "file_range"}>;
  } else if (raw.subject_kind === "file_mark" && (raw.subject_key === path || (typeof stored.fileId === "string" && raw.subject_key === stored.fileId))) {
    source = "file_mark";
    location = [`Mark ${stored.number}`, stored.page != null && `Page ${stored.page}`, stored.version != null && `Version ${stored.version}`]
      .filter(Boolean).join(" · ");
  } else return null;
  return {
    thread, projectId, threadId: thread.id, alias: thread.alias, createdAt: thread.createdAt,
    count: thread.entryCount, state: thread.state, latest, source, subject, path, location,
    title: thread.title?.trim() || (path && fileNameOf(path)) || thread.alias,
  };
}

async function readProjectSurfaceThreads(runtime: CommentsRuntime, projectId: string): Promise<ProjectSurfaceThread[]> {
  if (!projectId.trim()) return [];
  const rows: ProjectSurfaceThread[] = [];
  let before: number | undefined;
  while (true) {
    const page = await runtime.listThreads({ project_id: projectId }, {
      surface_previews: true, entry_limit: 1, thread_limit: THREAD_LIMIT_MAX, threads_before: before,
    });
    for (const thread of page.threads) {
      const row = surfaceRow(thread, projectId);
      if (row) rows.push(row);
    }
    const next = page.threads_before;
    if (next === null) return rows;
    if (!Number.isSafeInteger(next) || next < 1 || (before !== undefined && next >= before)) {
      throw new Error("Invalid project surface thread cursor.");
    }
    before = next;
  }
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

/** The shown project a thread's open must match (none for a view of every project, or a file whose project is not known). */
function expectedProject(subject: CommentSubjectInput): { expect_project_id?: string | null; expect_file_id?: string | null; expect_file_target?: string; expect_file_renames?: number } {
  if (subject.kind === "file" || subject.kind === "file_range") {
    const { seen } = subject;
    // A null project is known: the file was in none.
    return seen ? { expect_file_id: seen.fileId, ...(seen.target === undefined ? {} : { expect_file_target: seen.target }), ...(seen.renames === undefined ? {} : { expect_file_renames: seen.renames }), expect_project_id: seen.projectId } : {};
  }
  return subject.kind === "decision" && typeof subject.projectId === "string" && subject.projectId
    ? { expect_project_id: subject.projectId }
    : {};
}

export function createRuntimeCommentsPort(runtime: CommentsRuntime): DeliveringCommentsPort &
  Required<Pick<CommentsPort,
    "listTaskSummaries" | "listTaskCommentThreads" | "listDecisionSummaries" | "listProjectDecisionSummaries" | "listProjectSurfaceThreads"
    | "observeFile" | "listFileChanges"
  >> {
  return {
    get capabilities() {
      return { deliveryStates: runtime.capabilities?.deliveryStates === true };
    },
    ...(runtime.subscribeCapabilities
      ? { subscribeCapabilities: (listener) => runtime.subscribeCapabilities!(listener) }
      : {}),
    ...(runtime.files ? { attachments: runtime.files } : {}),
    subjectKey,
    listTaskSummaries: (taskIds) => call(() => readTaskMarks(runtime, taskIds)),
    listTaskCommentThreads: (taskIds) => call(() => readTaskCommentThreads(runtime, taskIds)),
    listDecisionSummaries: (decisionIds) => call(() => readDecisionSummaries(runtime, decisionIds)),
    listProjectSurfaceThreads: (projectId) => call(() => readProjectSurfaceThreads(runtime, projectId)),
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
          ...(result.file ? { file: seenFileView(result.file) } : {}),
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
          entries: result.entries.map(commentEntryView),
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
    ...(runtime.openWithEntry && {
      openWithEntry: (subject: CommentSubjectInput, body: string, requestId: string, send?: CommentSendView, attachments?: readonly AttachmentRef[]) =>
        call(async () => {
          const saved = await runtime.openWithEntry!(wireSubject(subject), expectedProject(subject), { body, requestId, ...wireSend(send), ...wireAttachments(attachments) });
          return { thread: threadView(saved.thread), entry: commentEntryView(saved.entry) };
        }),
    }),
    // One local verb: a user note. There is no ask/note split in the UI and no
    // authorship override, so the backend records the default user author.
    appendComment: (threadId, body, answers, requestId, send, attachments, mentions) =>
      call(async () => commentEntryView(await runtime.append(threadId, {
        kind: "note", body, ...(requestId ? { requestId } : {}), ...(answers ? { parent_address: answers.address } : {}), ...wireSend(send),
        ...wireAttachments(attachments),
        ...wireMentions(mentions),
      }))),
    ...(runtime.deliver && {
      deliverEntry: (entryId: string, send: CommentSendView) => call(async () =>
        sentView(await runtime.deliver!(entryId, wireSend(send).deliver!))),
    }),
    ...(runtime.deliverTogether && {
      deliverEntries: (sends: readonly { entryId: string; send: CommentSendView }[]) => call(async () =>
        (await runtime.deliverTogether!(sends.map(({ entryId, send }) => ({ entry_id: entryId, recipients: wireRecipients(send.recipients) })))).map(sentView)),
    }),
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
    // The user's Send: who the comment goes to, as resolved from live data at Send.
    addressEntry: (entryId, recipients) =>
      call(async () => {
        const result = await runtime.address(
          entryId,
          wireRecipients(recipients),
        );
        return {
          entryId: result.entry_id,
          entryAlias: result.entry_ref,
          recipients: result.recipients.map(addressedView),
        };
      }),
    // Only the fields of the receipt's own state are sent.
    recordReceipt: (snapshotId, receipt) =>
      call(async () => {
        const key = receipt.dispatchKey === undefined ? {} : { dispatch_key: receipt.dispatchKey };
        await runtime.recordReceipt(
          snapshotId,
          receipt.state === "accepted_by_bus" || receipt.state === "delivered"
            ? { state: receipt.state, provider_id: receipt.providerId, message_id: receipt.messageId, ...key }
            : { state: receipt.state, detail: receipt.detail, ...key },
        );
      }),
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
                entry: commentEntryView(item.entry),
              }));
            }),
        }
      : {}),
    subscribe: (listener, subject) => {
      if (!subject && runtime.subscribeChanges) {
        return runtime.subscribeChanges(() => listener({ threadId: null, subjectKind: null, subjectKey: null, change: null }));
      }
      if (!subject || !runtime.subscribeSubject) return subscribeToChanges(runtime, listener);
      const key = subjectKey(subject);
      const kind = subject.kind;
      return runtime.subscribeSubject(subjectFilter(subject), () =>
        listener({ threadId: null, subjectKind: kind, subjectKey: key, change: null }));
    },
  };
}

/** The runtime comments port, or `null` outside a runtime. */
const runtimeCommentsPorts = new WeakMap<CommentsRuntime, CommentsPort>();

export function useRuntimeCommentsPort(): CommentsPort | null {
  const runtime = useLensRuntimeOptional();
  return useMemo(() => {
    if (!runtime) return null;
    const existing = runtimeCommentsPorts.get(runtime.comments);
    if (existing) return existing;
    const created = createRuntimeCommentsPort(runtime.comments);
    runtimeCommentsPorts.set(runtime.comments, created);
    return created;
  }, [runtime]);
}

function subjectKey(subject: CommentSubjectInput): string {
  if (subject.kind === "task") return subject.taskId;
  if (subject.kind === "decision") return subject.decisionId;
  if (subject.kind === "file") {
    return subject.earlier ? `${subject.earlier.projectId}:${subject.earlier.fileId}` : subject.path;
  }
  if (subject.kind === "element") return elementKey(subject);
  return `${subject.projectId ?? ""}:${subject.path}`;
}

function subjectFilter(subject: CommentSubjectInput): CommentSubjectFilter {
  if (subject.kind === "task") return { kind: "task", taskId: subject.taskId };
  if (subject.kind === "decision") return { kind: "decision", decisionId: subject.decisionId };
  if (subject.kind === "element") {
    const { owner, elementId, projectId } = subject;
    return { kind: "element", owner, elementId, projectId };
  }
  if (subject.kind === "file") {
    const { path, earlier } = subject;
    return earlier ? { kind: "file", path, earlier: { fileId: earlier.fileId, projectId: earlier.projectId } } : { kind: "file", path };
  }
  const { path, projectId, fileId } = subject;
  return { kind: "file_range", path, ...definedOnly({ projectId, fileId }) };
}

function wireSubject(subject: CommentSubjectInput): CommentSubject {
  if (subject.kind === "task") return { kind: "task", v: 1, taskId: subject.taskId };
  // The id only: the alias, title and shown project never reach the stored subject.
  if (subject.kind === "decision") return { kind: "decision", v: 1, decisionId: subject.decisionId };
  if (subject.kind === "element") {
    const { owner, elementId, projectId, title, link } = subject;
    return { kind: "element", v: 1, owner, elementId, projectId, title, link };
  }
  if (subject.kind === "file") {
    const placement = subject.placement;
    if (!placement) throw new CommentsPortError("invalid", "A file comment needs the lines it is about.");
    return {
      ...definedOnly({
        quote: placement.quote,
        projectId: subject.projectId,
        contentHash: placement.block === "list_item" ? placement.contentHash : undefined,
        revision: placement.revision
          ? definedOnly({ commit: placement.revision.commit, branch: placement.revision.branch })
          : undefined,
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
  const { kind: _kind, seen: _seen, range, ...rest } = subject;
  return {
    ...definedOnly(rest),
    kind: "file_range",
    v: 1,
    path: subject.path,
    quote: subject.quote,
    range: definedOnly(range),
  };
}

function seenFileView({ project_id, file_id, target, renames, earlier }: CommentFileSeen): CommentFileView {
  return {
    projectId: project_id, fileId: file_id, ...(target === undefined ? {} : { target }), ...(renames === undefined ? {} : { renames }),
    earlier: earlier ? { fileId: earlier.file_id, projectId: earlier.project_id, projectName: earlier.project_name } : null,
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
  "paragraph", "heading", "list", "list_item", "table", "code", "image", "blockquote", "html", "rule", "math", "block", "component", "file",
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
  const rawRev = subject.revision && typeof subject.revision === "object"
    ? (subject.revision as { commit?: unknown; branch?: unknown })
    : null;
  const revision = rawRev && typeof rawRev.commit === "string" && rawRev.commit
    ? { commit: rawRev.commit, ...(typeof rawRev.branch === "string" && rawRev.branch ? { branch: rawRev.branch } : {}) }
    : undefined;
  return {
    path,
    block,
    anchor,
    ...(typeof subject.quote === "string" && subject.quote ? { quote: subject.quote } : {}),
    ...(block === "list_item" && typeof subject.contentHash === "string" ? { contentHash: subject.contentHash } : {}),
    ...(revision ? { revision } : {}),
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
      result.source === "record" || result.source === "page_author" || result.source === "mockup_owner"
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

function threadPageView(page: CommentThreadPage): CommentThreadPageView {
  const inlineRecipients = Array.isArray(page.recipients) && Array.isArray(page.repliers)
    ? {
        recipients: page.recipients.map(recipientView),
        repliers: page.repliers.flatMap(replierView),
      }
    : {};
  return {
    thread: threadView(page.thread),
    entries: (Array.isArray(page.entries) ? page.entries : []).map(commentEntryView),
    olderEntries: typeof page.entries_before === "number" ? page.entries_before : null,
    ...inlineRecipients,
  };
}

function addressedView(recipient: CommentDeliveryRecipient): CommentAddressedRecipientView {
  return {
    snapshotId: recipient.snapshot_id,
    recipient: recipientIdentity(recipient.recipient),
    label: recipient.label,
    deliveryState: receiptState(recipient.delivery_state),
    ...(recipient.dispatch_key === undefined ? {} : { dispatchKey: recipient.dispatch_key }),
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
  // A comment can go to an agent directly, outside every project.
  if ((!identity.projectId && !isDirectRecipient(identity)) || !identity.kind || !identity.source || !identity.targetId) return null;
  return { ...identity, label: humanAgentName(lastSent.label, identity.targetId), sentAt: lastSent.sent_at };
}

function recipientView(recipient: CommentThreadRecipient): CommentRecipientView {
  return {
    id: recipient.id,
    label: recipientLabel(recipient.recipient),
    ...recipientIdentity(recipient.recipient),
    removed: recipient.removed_at !== null && recipient.removed_at !== undefined,
  };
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
    // Out-of-process CLI writers stage events on the bus and nudge the app;
    // keep only the visibilitychange check when returning to a hidden tab.
    document.addEventListener("visibilitychange", poll);
    watch = {
      listeners,
      stop: () => {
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

// The shared store's refusals by kind, in words for the person. Its own
// messages name subjects and revisions. A kind that is not here says it itself.
const BUSY: [CommentsPortErrorCode, string] = ["unavailable", "Nexus is busy. Try again in a moment."];
const CHANGED: [CommentsPortErrorCode, string] = ["failed", "The discussion changed at the same moment. Try again."];
const STORE_REFUSALS: Partial<Record<string, [CommentsPortErrorCode, string]>> = {
  comment_membership_changed: ["membership_changed", "The recipients of this discussion changed. Try again."],
  comment_link_changed: ["link_changed", "The project's link to this agent changed. Choose the agent again."],
  stale_revision: CHANGED,
  conflict: CHANGED,
  constraint_violation: CHANGED,
  ref_counter_conflict: CHANGED,
  precondition_failed: CHANGED,
  file_moved: ["file_moved", "This file was moved or replaced."],
  selection_changed: ["selection_changed", "This file changed since you selected the text."],
  plugin_required: ["unavailable", "Comments need the Lens plugin for Nexus. Install or enable it and check access. What you typed stays here."],
  nexus_away: ["unavailable", "Comments need Nexus, which cannot be reached right now. What you typed stays here."],
  nexus_too_old: ["unavailable", "Comments need a newer Nexus. Update Nexus, then try again. What you typed stays here."],
  source_changed: ["unavailable", "The connection to Nexus changed. Check the discussion before you send again."],
  wrong_boot: ["unavailable", "Nexus restarted. Try again."],
  rate_limited: BUSY,
  resource_exhausted: BUSY,
  unauthorized: ["unavailable", "Nexus did not accept this device. Sign in again."],
  forbidden: ["unavailable", "Nexus did not allow this here."],
  invalid_response: ["failed", "Nexus sent an answer that Lens cannot read."],
  internal_error: ["failed", "Nexus could not do this."],
};

const wireRecipients = (recipients: readonly CommentAddressInput[]) => recipients.map(({ recipient, label, agentId }) => ({
  recipient: { project_id: recipient.projectId, kind: recipient.kind, source: recipient.source, target_id: recipient.targetId },
  label, ...(agentId ? { agent_id: agentId } : {}),
}));
const sentView = ({ recipients }: CommentSendResult) => recipients.map(({ recipient, state, detail }) => ({
  recipient: { projectId: recipient.project_id, kind: recipient.kind, source: recipient.source, targetId: recipient.target_id }, state, detail: detail ?? "" }));

const wireSend = (send?: CommentSendView) => send?.recipients.length
  ? { deliver: { recipients: wireRecipients(send.recipients), ...(send.voiceContext ? { voice_context: send.voiceContext } : {}) } } : {};

/** Keep the backend's words; classify them so the UI can choose a state. */
export function toPortError(error: unknown): CommentsPortError {
  if (error instanceof CommentsPortError) return error;
  if (error instanceof LensStoreError) {
    const [code, message] = STORE_REFUSALS[error.kind]
      ?? [error.kind === "not_found" ? "not_found" : classify(error.message), error.message];
    return new CommentsPortError(code, message);
  }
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
    /bridge is not available|backend is unavailable|does not implement|timed out|bridge exited/i.test(message)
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
