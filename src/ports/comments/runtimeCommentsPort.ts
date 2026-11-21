// The one adapter between the comments port and the `comments` runtime
// namespace (C39 wire shapes). Every wire field name lives in this file; the
// shared UI sees only the port's types (CommentsPort.ts).
import { useMemo } from "react";
import { LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import type {
  CommentEntry,
  CommentEntryRecipient,
  CommentRecipientIdentity,
  CommentSubject,
  CommentSubjectFilter,
  CommentThread,
  CommentThreadPage,
  CommentThreadRecipient,
} from "@/runtime/types/comments";
import {
  CommentsPortError,
  type CommentDeliveryView,
  type CommentEntryView,
  type CommentRecipientView,
  type CommentSubjectInput,
  type CommentThreadPageView,
  type CommentThreadView,
  type CommentsChange,
  type CommentsPort,
  type CommentsPortErrorCode,
} from "./CommentsPort";

type CommentsRuntime = LensRuntimeContract["comments"];

// Backend bounds (lens/domains/comments/threads.py); clamped here so a caller
// can never be refused for asking too much.
const ENTRY_LIMIT_MAX = 100;
const THREAD_LIMIT_MAX = 50;
const ENTRIES_PAGE_MAX = 200;

const RECEIPT_STATES = new Set(["not_sent", "accepted_by_bus", "failed", "unknown"]);

export function createRuntimeCommentsPort(runtime: CommentsRuntime): CommentsPort {
  return {
    subjectKey,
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

function entryView(entry: CommentEntry): CommentEntryView {
  const relay = entry.source === "relay";
  // Agent authorship is shown only for verified ingress (a relay with its
  // provider and message ids); a local comment is always the user's.
  const agent = relay && entry.relay !== null && entry.author?.type === "agent";
  const fallbackLabel = agent ? "Agent" : "User";
  return {
    id: entry.id,
    alias: entry.ref,
    number: entry.number,
    threadId: entry.thread_id,
    author: {
      kind: agent ? "agent" : "user",
      label: entry.author?.label || entry.author?.id || fallbackLabel,
    },
    provenance: relay ? "relay" : "local",
    body: String(entry.body ?? ""),
    createdAt: entry.created_at,
    delivery: (Array.isArray(entry.recipients) ? entry.recipients : []).map(deliveryView),
  };
}

function deliveryView(recipient: CommentEntryRecipient): CommentDeliveryView {
  const recorded = recipient.delivery?.state;
  return {
    recipientLabel: recipientLabel(recipient.recipient),
    state:
      recorded === undefined || recorded === null
        ? null
        : RECEIPT_STATES.has(recorded)
          ? (recorded as CommentDeliveryView["state"])
          : "unknown",
    detail: recipient.delivery?.detail ?? "",
  };
}

function recipientView(recipient: CommentThreadRecipient): CommentRecipientView {
  return {
    id: recipient.id,
    label: recipientLabel(recipient.recipient),
    kind: recipient.recipient?.kind ?? "",
    targetId: recipient.recipient?.target_id ?? "",
    removed: recipient.removed_at !== null && recipient.removed_at !== undefined,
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
