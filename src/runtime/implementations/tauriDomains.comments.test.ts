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
  addressComment,
  appendComment,
  recordCommentReceipt,
  closeCommentThread,
  COMMENT_STORE_UNAVAILABLE,
  deleteActionItem,
  isCommentStoreUnavailableError,
  listCommentDecisionSummaries,
  listProjectCommentDecisionSummaries,
  listCommentEntries,
  listCommentRecipients,
  listCommentThreads,
  openCommentThread,
  removeCommentRecipient,
  reopenCommentThread,
  type CommentEntry,
  type CommentFileRangeSubject,
  type CommentMetadata,
  type CommentRecipientIdentity,
  type CommentThreadsChangedPayload,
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
  target_id: "peer",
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
      author: { id: "host", label: "Host" },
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
        { thread_id: "thread-1", kind: "ask", body: "Check?", author: { id: "host", label: "Host" } },
      ],
      ["comments.thread_close", { thread_id: "thread-1" }],
      ["comments.thread_reopen", { thread_id: "thread-1" }],
      ["comments.recipients_list", { thread_id: "thread-1" }],
      ["comments.recipients_list", { thread_id: "thread-1", include_removed: true }],
      ["comments.recipient_add", { thread_id: "thread-1", recipient }],
      ["comments.recipient_remove", { thread_id: "thread-1", recipient_id: "recipient-1" }],
    ]);
  });

  it("sends decision subjects, the expected project and decision summaries with exact arguments", async () => {
    await listCommentThreads({ subject: { kind: "decision", decisionId: "decision-1" } });
    await openCommentThread({ kind: "decision", v: 1, decisionId: "decision-1" });
    await openCommentThread({ kind: "decision", v: 1, decisionId: "decision-1" }, { expect_project_id: "project-1" });
    await listCommentDecisionSummaries(["decision-1", "decision-2"]);
    await listProjectCommentDecisionSummaries("project-1");

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["comments.threads_list", { subject: { kind: "decision", decisionId: "decision-1" } }],
      ["comments.thread_open", { subject: { kind: "decision", v: 1, decisionId: "decision-1" } }],
      [
        "comments.thread_open",
        { subject: { kind: "decision", v: 1, decisionId: "decision-1" }, expect_project_id: "project-1" },
      ],
      ["comments.decision_summaries", { decision_ids: ["decision-1", "decision-2"] }],
      ["comments.decision_summaries", { project_id: "project-1" }],
    ]);
  });

  it("sends mention metadata only when given", async () => {
    const metadata: CommentMetadata = { v: 1, mentions: [{ recipient, label: "Peer" }] };
    await appendComment("thread-1", { kind: "ask", body: "@Peer check?", metadata });
    await appendComment("thread-1", { kind: "note", body: "plain", metadata: undefined });
    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["comments.entry_append", { thread_id: "thread-1", kind: "ask", body: "@Peer check?", metadata }],
      ["comments.entry_append", { thread_id: "thread-1", kind: "note", body: "plain" }],
    ]);
  });

  it("types v2 comments: door replies, metadata and labelled snapshots", () => {
    const reply: CommentEntry = {
      id: "e2",
      ref: "TH-1#2",
      thread_id: "thread-1",
      number: 2,
      kind: "reply",
      author: { type: "agent", id: "peer", label: "Peer" },
      source: "local_reply_door",
      relay: null,
      body: "Checked.",
      created_at: 1,
      metadata: { v: 1, mentions: [] },
      reply_to_entry_id: "e1",
      reply_capability_id: "cap-1",
      recipients: [],
    };
    const asked: CommentEntry = {
      ...reply,
      id: "e1",
      kind: "ask",
      author: { type: "user", id: "user", label: "User" },
      source: "local_user",
      reply_to_entry_id: null,
      reply_capability_id: null,
      recipients: [
        {
          id: "s1",
          origin: "mention",
          thread_recipient_id: null,
          mention_ordinal: 1,
          link_id: "link-1",
          label: "Peer",
          recipient,
          agent_id: null,
          session_id: null,
          admitted_at: 1,
          delivery: null,
        },
      ],
    };
    const change: CommentThreadsChangedPayload["change"] = "reply";
    expect([reply.source, asked.recipients[0].origin, change]).toEqual([
      "local_reply_door",
      "mention",
      "reply",
    ]);
  });

  it("recognises the comment-store-unavailable failure", () => {
    expect(COMMENT_STORE_UNAVAILABLE).toBe("comment store unavailable");
    expect(
      isCommentStoreUnavailableError(
        new Error("comments.entries_list: comment store unavailable: unknown comment schema"),
      ),
    ).toBe(true);
    expect(isCommentStoreUnavailableError("comment store unavailable: x")).toBe(true);
    expect(isCommentStoreUnavailableError(new Error("comment thread not found: x"))).toBe(false);
    expect(isCommentStoreUnavailableError(undefined)).toBe(false);
  });

  it("normalises list results", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce({});
    await expect(listCommentThreads({ project_id: "p" })).resolves.toStrictEqual({
      threads: [],
      threads_before: null,
      last_sent: null,
      subject_closed: null,
    });
    vi.mocked(invokeBackend).mockResolvedValueOnce({ threads: [{ thread: {} }], threads_before: 3 });
    await expect(listCommentThreads({ project_id: "p" })).resolves.toStrictEqual({
      threads: [{ thread: {} }],
      threads_before: 3,
      last_sent: null,
      subject_closed: null,
    });
    vi.mocked(invokeBackend).mockResolvedValueOnce({ subject_closed: "T-1 is done: reopen it to start a discussion" });
    expect((await listCommentThreads({ project_id: "p" })).subject_closed).toBe("T-1 is done: reopen it to start a discussion");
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
      repliers: [],
    });
  });

  it("reads shared mode from the Board and rejects a malformed answer", async () => {
    const board = createTauriPythonRuntime().actionItems;
    vi.mocked(invokeBackend).mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValueOnce("false");
    await expect(board.sharedDiscussionsEnabled!()).resolves.toBe(false);
    await expect(board.sharedDiscussionsEnabled!()).resolves.toBe(true);
    await expect(board.sharedDiscussionsEnabled!()).rejects.toThrow("Invalid Board discussion mode");
    expect(invokeBackend).toHaveBeenCalledWith("board.shared_discussions_enabled", {});
  });

  it("binds Undo to a single deletion and preserves the refusal code", async () => {
    const board = createTauriPythonRuntime().actionItems;
    const receipt = { id: "item-1", deletion: "first" };
    vi.mocked(invokeBackend)
      .mockResolvedValueOnce({ ok: true, ...receipt, deleted: true })
      .mockResolvedValueOnce({ ok: true, ...receipt, restored: true, skippedLinks: ["T-7"] })
      .mockResolvedValueOnce({ ok: false, code: "DELETED_AGAIN", message: "Deleted again" })
      .mockResolvedValueOnce({ ok: false, code: "CHANGED", message: "Restore the parent first", parentRef: "T-42" })
      .mockResolvedValueOnce({ ok: true, ...receipt, restored: true, skippedLinks: [], deletion: "other" })
      .mockResolvedValueOnce({ ok: true, ...receipt, restored: true, skippedLinks: [42] });
    await expect(board.deleteWithUndo!(receipt.id)).resolves.toEqual(receipt);
    await expect(board.undoDelete!(receipt)).resolves.toStrictEqual({ restored: true, skippedLinks: ["T-7"] });
    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      ["board.item_delete", { id: receipt.id, requireUndo: true }],
      ["board.item_undo_delete", receipt],
    ]);
    await expect(board.undoDelete!(receipt)).rejects.toMatchObject({ code: "DELETED_AGAIN" });
    await expect(board.undoDelete!(receipt)).rejects.toMatchObject({ code: "CHANGED", parentRef: "T-42" });
    await expect(board.undoDelete!(receipt)).rejects.toThrow("Unexpected ticket restore receipt");
    await expect(board.undoDelete!(receipt)).rejects.toThrow("Unexpected ticket restore receipt");
  });

  it("asks to delete a task's comment threads only when told to", async () => {
    vi.mocked(invokeBackend)
      .mockResolvedValueOnce({ ok: true, id: "item-1", deleted: true })
      .mockResolvedValueOnce({ ok: true, id: "item-1", deleted: true });
    await expect(deleteActionItem("item-1")).resolves.toBe(true);
    await expect(deleteActionItem("item-1", { delete_threads: true })).resolves.toBe(true);
    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["board.item_delete", { id: "item-1" }],
      ["board.item_delete", { id: "item-1", deleteThreads: true }],
    ]);
    vi.mocked(invokeBackend).mockResolvedValueOnce({ ok: false, message: "Task has open discussions." });
    await expect(deleteActionItem("item-1")).rejects.toThrow("Task has open discussions.");
  });

  it("sends the send-side verbs with exact arguments and no caller authority", async () => {
    await addressComment("entry-1", [
      {
        recipient: { project_id: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_triage" },
        label: "triage",
      },
    ]);
    await recordCommentReceipt("snap-1", {
      state: "accepted_by_bus",
      provider_id: "lens.nexus",
      message_id: "m_42",
    });
    await recordCommentReceipt("snap-1", { state: "failed", detail: "Nexus is not connected" });

    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      [
        "comments.entry_address",
        {
          entry_id: "entry-1",
          recipients: [
            {
              recipient: { project_id: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_triage" },
              label: "triage",
            },
          ],
        },
      ],
      [
        "comments.receipt_record",
        {
          entry_recipient_id: "snap-1",
          state: "accepted_by_bus",
          provider_id: "lens.nexus",
          message_id: "m_42",
        },
      ],
      [
        "comments.receipt_record",
        { entry_recipient_id: "snap-1", state: "failed", detail: "Nexus is not connected" },
      ],
    ]);
  });

  it("routes the comments runtime namespace to the comments wires", async () => {
    const comments = createTauriPythonRuntime().comments;

    await comments.getReplyStatus();
    await comments.latestEntryId();
    await comments.listTaskSummaries(["a", "b"]);
    await comments.listDecisionSummaries(["d"]);
    await comments.listProjectDecisionSummaries("p");
    await comments.listThreads({ project_id: "p" });
    await comments.listEntries("thread-1");
    await comments.openThread({ kind: "task", v: 1, taskId: "item-1" });
    await comments.append("thread-1", { kind: "system", body: "Closed" });
    await comments.closeThread("thread-1");
    await comments.reopenThread("thread-1");
    await comments.listRecipients("thread-1");
    await comments.addRecipient("thread-1", recipient);
    await comments.removeRecipient("thread-1", "recipient-1");
    await comments.address("entry-1", [{ recipient: { project_id: "p1", kind: "nexus-agent", source: "s", target_id: "a" }, label: "triage" }]);
    await comments.recordReceipt("snap-1", { state: "unknown", detail: "No answer" });

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "comments.reply_status",
      "comments.latest_entry_id",
      "comments.task_summaries",
      "comments.decision_summaries",
      "comments.decision_summaries",
      "comments.threads_list",
      "comments.entries_list",
      "comments.thread_open",
      "comments.entry_append",
      "comments.thread_close",
      "comments.thread_reopen",
      "comments.recipients_list",
      "comments.recipient_add",
      "comments.recipient_remove",
      "comments.entry_address",
      "comments.receipt_record",
    ]);
  });
});
