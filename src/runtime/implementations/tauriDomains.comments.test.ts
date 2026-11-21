import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => {
  const invokeBackend = vi.fn(async (command: string, args: Record<string, unknown>) => ({
    command,
    args,
  }));
  return {
    hasBackendBridge: vi.fn(() => true),
    hasElectronBridge: vi.fn(() => false),
    isTauriRuntime: vi.fn(() => false),
    invokeBackend,
    invokeBackendWithDevFallback: vi.fn(
      async (options: { command: string; args?: Record<string, unknown> }) =>
        invokeBackend(options.command, options.args ?? {}),
    ),
    withTimeout: vi.fn((promise: Promise<unknown>) => promise),
  };
});

import { invokeBackend } from "../transports/nativeBackend";
import { createTauriPythonRuntime } from "./tauriPythonRuntime";
import {
  addCommentRecipient,
  appendComment,
  closeCommentThread,
  deleteActionItem,
  listCommentEntries,
  listCommentRecipients,
  listCommentThreads,
  openCommentThread,
  removeCommentRecipient,
  reopenCommentThread,
  type CommentFileRangeSubject,
  type CommentRecipientIdentity,
} from "./tauriDomains";

const fileSubject: CommentFileRangeSubject = {
  kind: "file_range",
  v: 1,
  projectId: "project-1",
  path: "docs/plan.md",
  range: { startLine: 3, startColumn: 0, endLine: 4, endColumn: 12 },
  quote: "Build only the storage.",
};
const recipient: CommentRecipientIdentity = {
  project_id: "project-1",
  kind: "nexus-agent",
  source: "http://127.0.0.1:8765",
  target_id: "prism",
};

describe("comments runtime domain", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
  });

  it("sends comment commands with exact snake_case arguments", async () => {
    await listCommentThreads({ subject: { kind: "task", taskId: "item-1" } });
    await listCommentThreads(
      { project_id: "project-1" },
      { entry_limit: 5, thread_limit: 2, threads_before: 9 },
    );
    await listCommentEntries("thread-1");
    await listCommentEntries("thread-1", { before: 4, limit: 10 });
    await openCommentThread({ kind: "task", v: 1, taskId: "item-1" });
    await openCommentThread(fileSubject, { title: "Scope", recipients: [recipient] });
    await appendComment("thread-1", { kind: "note", body: "Line one\nline two" });
    await appendComment("thread-1", {
      kind: "ask",
      body: "Check?",
      author: { id: "owner", label: "Owner" },
    });
    await closeCommentThread("thread-1");
    await reopenCommentThread("thread-1");
    await listCommentRecipients("thread-1");
    await listCommentRecipients("thread-1", { include_removed: true });
    await addCommentRecipient("thread-1", recipient);
    await removeCommentRecipient("thread-1", "recipient-1");

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["comments.threads_list", { subject: { kind: "task", taskId: "item-1" } }],
      [
        "comments.threads_list",
        { project_id: "project-1", entry_limit: 5, thread_limit: 2, threads_before: 9 },
      ],
      ["comments.entries_list", { thread_id: "thread-1" }],
      ["comments.entries_list", { thread_id: "thread-1", before: 4, limit: 10 }],
      ["comments.thread_open", { subject: { kind: "task", v: 1, taskId: "item-1" } }],
      [
        "comments.thread_open",
        { subject: fileSubject, title: "Scope", recipients: [recipient] },
      ],
      ["comments.entry_append", { thread_id: "thread-1", kind: "note", body: "Line one\nline two" }],
      [
        "comments.entry_append",
        { thread_id: "thread-1", kind: "ask", body: "Check?", author: { id: "owner", label: "Owner" } },
      ],
      ["comments.thread_close", { thread_id: "thread-1" }],
      ["comments.thread_reopen", { thread_id: "thread-1" }],
      ["comments.recipients_list", { thread_id: "thread-1" }],
      ["comments.recipients_list", { thread_id: "thread-1", include_removed: true }],
      ["comments.recipient_add", { thread_id: "thread-1", recipient }],
      ["comments.recipient_remove", { thread_id: "thread-1", recipient_id: "recipient-1" }],
    ]);
  });

  it("normalises list results", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce({});
    await expect(listCommentThreads({ project_id: "p" })).resolves.toStrictEqual({
      threads: [],
      threads_before: null,
    });
    vi.mocked(invokeBackend).mockResolvedValueOnce({ threads: [{ thread: {} }], threads_before: 3 });
    await expect(listCommentThreads({ project_id: "p" })).resolves.toStrictEqual({
      threads: [{ thread: {} }],
      threads_before: 3,
    });
    vi.mocked(invokeBackend).mockResolvedValueOnce(null);
    await expect(listCommentEntries("thread-1")).resolves.toStrictEqual({
      thread_id: "thread-1",
      entries: [],
      before: null,
    });
    vi.mocked(invokeBackend).mockResolvedValueOnce({ recipients: "nope" });
    await expect(listCommentRecipients("thread-1")).resolves.toStrictEqual({
      thread_id: "thread-1",
      recipients: [],
    });
  });

  it("asks to delete a task's comment threads only when told to", async () => {
    await deleteActionItem("item-1");
    await deleteActionItem("item-1", { delete_threads: true });
    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["projects.action_item_delete", { id: "item-1" }],
      ["projects.action_item_delete", { id: "item-1", delete_threads: true }],
    ]);
  });

  it("routes the comments runtime namespace to the comments wires", async () => {
    const comments = createTauriPythonRuntime().comments;

    await comments.listThreads({ project_id: "p" });
    await comments.listEntries("thread-1");
    await comments.openThread({ kind: "task", v: 1, taskId: "item-1" });
    await comments.append("thread-1", { kind: "system", body: "Closed" });
    await comments.closeThread("thread-1");
    await comments.reopenThread("thread-1");
    await comments.listRecipients("thread-1");
    await comments.addRecipient("thread-1", recipient);
    await comments.removeRecipient("thread-1", "recipient-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "comments.threads_list",
      "comments.entries_list",
      "comments.thread_open",
      "comments.entry_append",
      "comments.thread_close",
      "comments.thread_reopen",
      "comments.recipients_list",
      "comments.recipient_add",
      "comments.recipient_remove",
    ]);
  });
});
