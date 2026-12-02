import { describe, expect, it, vi } from "vitest";
import type {
  CommentDelivery,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentDeliveryBatchView,
  CommentEntryView,
  CommentRecipientView,
  CommentThreadView,
  DeliveringCommentsPort,
} from "@/ports/comments/CommentsPort";
import type { FileCommentMark } from "./useFileComments";
import {
  batchIdempotencyKey,
  COMMENT_BATCH_MESSAGE_MAX,
  formatBatchCommentMessage,
  sendFileCommentsBatch,
  unsentFileComments,
} from "./batchSendFileComments";

const targetCoordinator: CommentDeliveryTarget = {
  linkId: "link-triage",
  label: "Triage",
  recipient: {
    projectId: "proj-1",
    kind: "nexus_agent",
    source: "http://127.0.0.1:8788",
    targetId: "a_triage",
  },
  state: "online",
};

const targetBoard: CommentDeliveryTarget = {
  linkId: "link-bravo",
  label: "Bravo",
  recipient: {
    projectId: "proj-1",
    kind: "nexus_agent",
    source: "http://127.0.0.1:8788",
    targetId: "a_bravo",
  },
  state: "online",
};

function makeMark(
  id: string,
  alias: string,
  body: string,
  createdAt: number,
  options: {
    state?: "open" | "closed";
    provenance?: CommentEntryView["provenance"];
    delivery?: CommentEntryView["delivery"];
  } = {},
): FileCommentMark {
  const thread: CommentThreadView = {
    id,
    alias,
    subjectAlias: null,
    projectId: "proj-1",
    title: null,
    state: options.state ?? "open",
    createdAt,
    closedAt: null,
    closedReason: null,
    entryCount: 1,
    location: {
      path: "/repo/brief.md",
      startLine: 10,
      endLine: 10,
      placedStartLine: 10,
      placedEndLine: 10,
      block: "paragraph",
      anchor: "Some paragraph",
      state: "placed",
      changeAlias: null,
    },
  };
  const entry: CommentEntryView = {
    id: `entry-${id}`,
    alias: `${alias}#1`,
    threadId: id,
    number: 1,
    author: { kind: "user", label: "Owner" },
    provenance: options.provenance ?? "local",
    body,
    createdAt,
    delivery: options.delivery ?? [],
  };
  return { thread, latest: entry };
}

function makePort(options: {
  recipientsByThread?: Record<string, CommentRecipientView[]>;
} = {}): DeliveringCommentsPort {
  const batches = new Map<string, CommentDeliveryBatchView>();
  const snapshotToBatch = new Map<string, string>();
  const providerMessageOwner = new Map<string, string>();
  let batchSeq = 0;

  return {
    subjectKey: () => "file:/repo/brief.md",
    listThreads: vi.fn(),
    listEntries: vi.fn(),
    openThread: vi.fn(),
    appendComment: vi.fn(),
    closeThread: vi.fn(),
    reopenThread: vi.fn(),
    listRecipients: vi.fn(async (threadId: string) =>
      (options.recipientsByThread?.[threadId] ?? []).filter((row) => !row.removed),
    ),
    listRecipientContext: vi.fn(async (threadId: string) => ({
      recipients: options.recipientsByThread?.[threadId] ?? [],
      repliers: [],
    })),
    addRecipient: vi.fn(async (threadId: string, recipient) => ({
      id: `rec-${threadId}`,
      projectId: recipient.projectId,
      kind: recipient.kind,
      source: recipient.source,
      targetId: recipient.targetId,
      label: recipient.targetId,
      removed: false,
    })),
    removeRecipient: vi.fn(),
    admitForDelivery: vi.fn(async (entryId: string, recipients) => {
      const threadId = entryId.replace(/^entry-/, "");
      return {
        entryId,
        entryAlias: `TH-${threadId}#1`,
        replayed: false,
        recipients: [
          {
            snapshotId: `snap-${threadId}`,
            recipient: targetCoordinator.recipient,
            label: recipients[0].label,
            deliveryState: "not_sent" as const,
            message: JSON.stringify({
              type: "message-thread",
              payload: {
                at: `/repo/brief.md, line 10`,
                reply: `lens reply TH-${threadId}`,
                history: `lens history TH-${threadId}`,
              },
            }),
          },
        ],
      };
    }),
    recordReceipt: vi.fn(async () => undefined),
    prepareDeliveryBatch: vi.fn<NonNullable<DeliveringCommentsPort["prepareDeliveryBatch"]>>(
      async (args) => {
        for (const member of args.members) {
          const existingId = snapshotToBatch.get(member.entryRecipientId);
          if (existingId) {
            const existing = batches.get(existingId);
            if (existing) {
              return { batch: existing, replayed: true };
            }
          }
        }
        if (args.replayOnly) {
          return { batch: null, replayed: false };
        }
        const id = `batch-${++batchSeq}`;
        const idempotencyKey = batchIdempotencyKey(
          args.members.map((m) => ({ snapshotId: m.entryRecipientId })),
        );
        const batch: CommentDeliveryBatchView = {
          id,
          path: args.path,
          idempotencyKey,
          recipient: args.recipient,
          recipientLabel: args.recipientLabel,
          messageBody: args.messageBody,
          state: "pending",
          providerId: null,
          messageId: null,
          detail: "",
          members: args.members.map((m, ordinal) => ({ ordinal, ...m })),
          createdAt: 100,
          updatedAt: 100,
        };
        batches.set(id, batch);
        for (const member of args.members) {
          snapshotToBatch.set(member.entryRecipientId, id);
        }
        return { batch, replayed: false };
      },
    ),
    recordBatchReceipt: vi.fn<NonNullable<DeliveringCommentsPort["recordBatchReceipt"]>>(
      async (batchId, receipt) => {
        const batch = batches.get(batchId);
        if (!batch) throw new Error(`batch not found: ${batchId}`);
        if (receipt.state === "accepted_by_bus") {
          const owner = providerMessageOwner.get(receipt.messageId);
          if (owner && owner !== batchId) {
            throw new Error(`message ${receipt.messageId} already belongs to another batch`);
          }
          providerMessageOwner.set(receipt.messageId, batchId);
          batch.state = "accepted_by_bus";
          batch.providerId = receipt.providerId;
          batch.messageId = receipt.messageId;
        } else {
          batch.state = receipt.state;
          batch.detail = receipt.detail ?? "";
        }
        return batch;
      },
    ),
    subscribe: () => () => undefined,
  };
}

function makeDelivery(send: CommentDelivery["send"]): CommentDelivery {
  return {
    targets: [targetCoordinator, targetBoard],
    projectManagerLinkId: targetCoordinator.linkId,
    assigneeLinkId: null,
    unavailableReason: null,
    send,
  };
}

describe("batchSendFileComments", () => {
  it("selects only open local user comments not yet accepted by the bus", () => {
    const draft1 = makeMark("t1", "TH-1", "First draft", 20);
    const draft2 = makeMark("t2", "TH-2", "Second draft", 10);
    const closed = makeMark("t3", "TH-3", "Closed draft", 5, { state: "closed" });
    const agentReply = makeMark("t4", "TH-4", "Agent reply", 15, { provenance: "script" });
    const sent = makeMark("t5", "TH-5", "Already sent", 25, {
      delivery: [
        {
          snapshotId: "snap-5",
          threadRecipientId: "rec-5",
          recipientLabel: "Triage",
          targetId: "a_triage",
          recipient: targetCoordinator.recipient,
          state: "accepted_by_bus",
          detail: "",
          messageId: "m-5",
        },
      ],
    });
    const failedRetryable = makeMark("t6", "TH-6", "Failed send", 30, {
      delivery: [
        {
          snapshotId: "snap-6",
          threadRecipientId: "rec-6",
          recipientLabel: "Triage",
          targetId: "a_triage",
          recipient: targetCoordinator.recipient,
          state: "failed",
          detail: "offline",
          messageId: null,
        },
      ],
    });

    const pending = unsentFileComments([draft1, draft2, closed, agentReply, sent, failedRetryable]);
    expect(pending.map((item) => item.thread.alias)).toEqual(["TH-2", "TH-1", "TH-6"]);
  });

  it("regression review: batch keys satisfy the production dm_agent contract", () => {
    const item = {
      threadId: "t1", threadAlias: "TH-1", entryId: "e1", snapshotId: "snap-1",
      message: "Body", body: "Body", at: null, replyCommand: null, historyCommand: null,
    };
    const two = [item, { ...item, snapshotId: "snap-2" }];
    expect(batchIdempotencyKey(two)).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    const five = Array.from({ length: 5 }, (_, n) => ({ ...item, snapshotId: String(n).repeat(32) }));
    expect(batchIdempotencyKey(five)).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
  });

  it("refuses batches over the 20,000-character send limit BEFORE admitting any entry", async () => {
    const port = makePort();
    const send = vi.fn<CommentDelivery["send"]>();
    const huge1 = makeMark("t1", "TH-1", "a".repeat(12_000), 10);
    const huge2 = makeMark("t2", "TH-2", "b".repeat(10_000), 20);
    const result = await sendFileCommentsBatch({
      path: "/repo/brief.md",
      items: unsentFileComments([huge1, huge2]),
      port,
      delivery: makeDelivery(send),
      target: targetCoordinator,
    });
    expect(result.status).toBe("refused");
    expect(result.error).toContain(COMMENT_BATCH_MESSAGE_MAX.toLocaleString());
    expect(port.addRecipient).not.toHaveBeenCalled();
    expect(port.admitForDelivery).not.toHaveBeenCalled();
    expect(port.prepareDeliveryBatch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("uses full recipient context including removed tombstones when preparing expectedMembership", async () => {
    const removedRow: CommentRecipientView = {
      id: "rec-removed-1",
      projectId: "proj-1",
      kind: "nexus_agent",
      source: "http://127.0.0.1:8788",
      targetId: "a_old",
      label: "Old",
      removed: true,
    };
    const port = makePort({ recipientsByThread: { t1: [removedRow] } });
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted" as const,
      providerId: "lens.nexus",
      messageId: "m-tombstone",
    }));
    const mark = makeMark("t1", "TH-1", "With removed recipient", 10);

    const result = await sendFileCommentsBatch({
      path: "/repo/brief.md",
      items: unsentFileComments([mark]),
      port,
      delivery: makeDelivery(send),
      target: targetCoordinator,
    });

    expect(result.status).toBe("accepted");
    expect(port.listRecipientContext).toHaveBeenCalledWith("t1");
    expect(port.addRecipient).toHaveBeenCalledWith("t1", targetCoordinator.recipient, {
      expectedLinks: [{ linkId: targetCoordinator.linkId, recipient: targetCoordinator.recipient }],
      expectedMembership: { active: [], removed: ["rec-removed-1"] },
    });
    expect(port.admitForDelivery).toHaveBeenCalledWith(
      "entry-t1",
      [{ threadRecipientId: "rec-t1", label: "Triage" }],
      {
        expectedLinks: [{ linkId: targetCoordinator.linkId, recipient: targetCoordinator.recipient }],
        expectedMembership: { active: ["rec-t1"], removed: ["rec-removed-1"] },
        forBatch: true,
      },
    );
  });

  it("real envelope overhead must be checked before freezing a near-limit batch", async () => {
    const path = "/home/developer/Projects/product/docs/workbench/implementation/architecture.md";
    const command = "python3 -I /home/developer/Projects/egregore-project/egregore-lens/src-tauri/src-python/lens/domains/comments/lens_thread.py --home /home/developer/.local/share/egregore-lens";
    const port = makePort();
    const original = vi.mocked(port.admitForDelivery).getMockImplementation()!;
    vi.mocked(port.admitForDelivery).mockImplementation(async (...args) => {
      const admission = await original(...args);
      return { ...admission, recipients: admission.recipients.map((recipient) => ({
        ...recipient,
        message: JSON.stringify({
          type: "message-thread",
          payload: { at: `${path}:10`, reply: `${command} reply TH-1 "<your reply>"`, history: `${command} history TH-1` },
        }),
      })) };
    });
    const send = vi.fn<CommentDelivery["send"]>();
    const outcome = await sendFileCommentsBatch({
      path, port, target: targetCoordinator, delivery: makeDelivery(send),
      items: unsentFileComments([1, 2, 3].map((n) => makeMark(`t${n}`, `TH-${n}`, "x".repeat(6400), n))),
    });
    expect(outcome.status).toBe("refused");
    expect(send).not.toHaveBeenCalled();
    expect(port.admitForDelivery).not.toHaveBeenCalled();
    expect(port.addRecipient).not.toHaveBeenCalled();
  });

  it("admits each unsent comment, delivers ONE Nexus batch with valid key, and records ONE atomic batch receipt", async () => {
    const port = makePort();
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted" as const,
      providerId: "lens.nexus",
      messageId: "m-batch-1",
    }));
    const delivery = makeDelivery(send);
    const items = unsentFileComments([
      makeMark("t1", "TH-1", "Clarify scope", 10),
      makeMark("t2", "TH-2", "Add rollback plan", 20),
    ]);

    const result = await sendFileCommentsBatch({
      path: "/repo/brief.md",
      items,
      port,
      delivery,
      target: targetCoordinator,
    });

    expect(result).toEqual({
      status: "accepted",
      sentCount: 2,
      admittedCount: 2,
      error: null,
      skippedMismatchedAliases: [],
    });
    expect(send).toHaveBeenCalledTimes(1);
    const [sentTarget, sentPayload] = send.mock.calls[0]!;
    const sentMsg = sentPayload.text;
    const sentKey = sentPayload.key;
    expect(sentTarget).toBe(targetCoordinator);
    expect(sentKey).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    expect(sentKey).toBe(
      batchIdempotencyKey([{ snapshotId: "snap-t1" }, { snapshotId: "snap-t2" }]),
    );
    expect(sentMsg).toContain("2 file comments on /repo/brief.md (reply per thread):");
    expect(sentMsg).toContain("1. TH-1 (/repo/brief.md, line 10)");
    expect(sentMsg).toContain("Clarify scope");
    expect(sentMsg).toContain("Reply: lens reply TH-t1");
    expect(sentMsg).toContain("2. TH-2 (/repo/brief.md, line 10)");
    expect(sentMsg).toContain("Add rollback plan");
    expect(sentMsg).toContain("Reply: lens reply TH-t2");

    expect(port.prepareDeliveryBatch).toHaveBeenCalledTimes(1);
    expect(port.recordBatchReceipt).toHaveBeenCalledTimes(1);
    expect(port.recordBatchReceipt).toHaveBeenCalledWith("batch-1", {
      state: "accepted_by_bus",
      providerId: "lens.nexus",
      messageId: "m-batch-1",
    });
    expect(port.recordReceipt).not.toHaveBeenCalled();
  });

  it("regression review: retry must not send an already accepted batch member under a singleton key", async () => {
    const port = makePort();
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted" as const,
      providerId: "lens.nexus",
      messageId: "m_batch",
    }));
    const delivery = makeDelivery(send);
    const first = makeMark("t1", "TH-1", "First", 10);
    const second = makeMark("t2", "TH-2", "Second", 20);
    const run = (marks: FileCommentMark[]) =>
      sendFileCommentsBatch({
        path: "/repo/brief.md",
        items: unsentFileComments(marks),
        port,
        delivery,
        target: targetCoordinator,
      });

    const firstOutcome = await run([first, second]);
    expect(firstOutcome.status).toBe("accepted");
    expect(send).toHaveBeenCalledTimes(1);

    // Even if stale UI state marks only `first` accepted and retries `[second]`,
    // the durable batch store recognises `snap-t2` as already accepted and sends NOTHING!
    first.latest!.delivery = [
      {
        snapshotId: "snap-t1",
        threadRecipientId: "rec-t1",
        recipientLabel: "triage",
        targetId: "a_triage",
        recipient: targetCoordinator.recipient,
        state: "accepted_by_bus",
        detail: "",
        messageId: "m_batch",
      },
    ];
    const retryOutcome = await run([first, second]);
    expect(retryOutcome.status).toBe("accepted");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("replays the exact immutable batch key and body when retrying an unknown outcome", async () => {
    const port = makePort();
    let calls = 0;
    const send = vi.fn<CommentDelivery["send"]>(async () => {
      calls += 1;
      if (calls === 1) {
        return { status: "unknown" as const, reason: "Gateway timed out" };
      }
      return { status: "accepted" as const, providerId: "lens.nexus", messageId: "m_recovered" };
    });
    const delivery = makeDelivery(send);
    const first = makeMark("t1", "TH-1", "First", 10);
    const second = makeMark("t2", "TH-2", "Second", 20);

    const unknownResult = await sendFileCommentsBatch({
      path: "/repo/brief.md",
      items: unsentFileComments([first, second]),
      port,
      delivery,
      target: targetCoordinator,
    });
    expect(unknownResult.status).toBe("unknown");

    // Production comments.entry_admit refuses a standalone dispatch grant
    // once a distinct unresolved batch owns the snapshot.
    vi.mocked(port.admitForDelivery).mockRejectedValue(new Error(
      "This comment belongs to an unsettled file delivery batch. Retry from the file bar.",
    ));
    second.latest!.delivery = [{
      snapshotId: "snap-t2", threadRecipientId: "rec-t2", recipientLabel: "Triage",
      targetId: "a_triage", recipient: targetCoordinator.recipient, state: "unknown",
      detail: "Gateway timed out", messageId: null,
    }];

    // Retry with only `second` passed in: durable batch replays the original 2-member key and body!
    const recovered = await sendFileCommentsBatch({
      path: "/repo/brief.md",
      items: unsentFileComments([second]),
      port,
      delivery,
      target: targetCoordinator,
    });
    expect(recovered.status).toBe("accepted");
    expect(recovered.sentCount).toBe(2);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![1].key).toBe(send.mock.calls[0]![1].key);
    expect(send.mock.calls[1]![1].text).toBe(send.mock.calls[0]![1].text);
  });

  it("one refused individual send does not block an unrelated file-bar draft", async () => {
    const port = makePort();
    const prepare = vi.mocked(port.prepareDeliveryBatch!);
    const originalPrepare = prepare.getMockImplementation()!;
    const individuallyClaimed = "snap-t1";
    prepare.mockImplementation(async (args) => {
      // Mirror the production key fence: the prior individual reservation
      // cannot join a multi-member key even after a known offline refusal.
      if (!args.replayOnly && args.members.length > 1
        && args.members.some((member) => member.entryRecipientId === individuallyClaimed)) {
        throw new Error("One or more comments already have a claimed individual send attempt. Retry from that thread instead of bundling into a new batch.");
      }
      return originalPrepare(args);
    });
    const refused = makeMark("t1", "TH-1", "First, tried individually offline", 10, {
      delivery: [{
        snapshotId: individuallyClaimed, threadRecipientId: "rec-t1", recipientLabel: "Triage",
        targetId: "a_triage", recipient: targetCoordinator.recipient, state: "failed",
        detail: "Gateway disconnected before send", messageId: null,
      }],
    });
    const fresh = makeMark("t2", "TH-2", "Second, unrelated draft", 20);
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted", providerId: "lens.nexus", messageId: "m_fresh",
    }));
    const outcome = await sendFileCommentsBatch({
      path: "/repo/brief.md", port, target: targetCoordinator, delivery: makeDelivery(send),
      items: unsentFileComments([refused, fresh]),
    });
    expect(outcome.status).toBe("accepted");
    expect(outcome.sentCount).toBe(1);
    expect(send.mock.calls.map(([, request]) => request.key)).toContain("lens-comment:snap-t2");
  });

  it("long but valid command paths cannot cause post-admission size refusal", async () => {
    const path = "/home/owner/Projects/product/docs/workbench/implementation/architecture.md";
    const install = "/home/owner/Projects/" + "workspace-folder/".repeat(9) + "egregore-lens";
    const data = "/home/owner/.local/state/" + "shared-lens-profile/".repeat(6) + "data";
    const command = `python3 -I ${install}/src-tauri/src-python/lens/domains/comments/lens_thread.py --home ${data}`;
    const port = makePort();
    const original = vi.mocked(port.admitForDelivery).getMockImplementation()!;
    vi.mocked(port.admitForDelivery).mockImplementation(async (...args) => {
      const admission = await original(...args);
      return { ...admission, recipients: admission.recipients.map((recipient) => ({
        ...recipient,
        message: JSON.stringify({ type: "message-thread", payload: {
          at: `${path}:10`, reply: `${command} reply TH-1 "<your reply>"`, history: `${command} history TH-1`,
        } }),
      })) };
    });
    const send = vi.fn<CommentDelivery["send"]>();
    const outcome = await sendFileCommentsBatch({
      path, port, target: targetCoordinator, delivery: makeDelivery(send),
      items: unsentFileComments([1, 2, 3].map((n) => makeMark(`t${n}`, `TH-${n}`, "x".repeat(5900), n))),
    });
    expect(outcome.status).toBe("refused");
    expect(send).not.toHaveBeenCalled();
    expect(port.admitForDelivery).not.toHaveBeenCalled();
    expect(port.addRecipient).not.toHaveBeenCalled();
  });

  it("skips comments already admitted to another agent without mutating their admission", async () => {
    const port = makePort();
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted" as const,
      providerId: "lens.nexus",
      messageId: "m-2",
    }));
    const delivery = makeDelivery(send);
    const boardStarted = makeMark("t1", "TH-1", "Started for Bravo", 10, {
      delivery: [
        {
          snapshotId: "snap-bravo",
          threadRecipientId: "rec-bravo",
          recipientLabel: "Bravo",
          targetId: "a_bravo",
          recipient: targetBoard.recipient,
          state: "failed",
          detail: "offline",
          messageId: null,
        },
      ],
    });
    const fresh = makeMark("t2", "TH-2", "For Triage", 20);

    const result = await sendFileCommentsBatch({
      path: "/repo/brief.md",
      items: unsentFileComments([boardStarted, fresh]),
      port,
      delivery,
      target: targetCoordinator,
    });

    expect(result.status).toBe("accepted");
    expect(result.sentCount).toBe(1);
    expect(result.skippedMismatchedAliases).toEqual(["TH-1"]);
    expect(port.admitForDelivery).toHaveBeenCalledTimes(1);
    expect(port.admitForDelivery).toHaveBeenCalledWith(
      "entry-t2",
      [{ threadRecipientId: "rec-t2", label: "Triage" }],
      expect.anything(),
    );
  });

  it("preserves the single-comment envelope verbatim when only one comment is batched", () => {
    const item = {
      threadId: "t1",
      threadAlias: "TH-1",
      entryId: "e1",
      snapshotId: "snap-1",
      message: '{"type":"message-thread"}',
      body: "Solo note",
      at: "/repo/brief.md, line 1",
      replyCommand: "lens reply TH-1",
      historyCommand: "lens history TH-1",
    };
    expect(formatBatchCommentMessage("/repo/brief.md", [item])).toBe('{"type":"message-thread"}');
    expect(batchIdempotencyKey([item])).toBe("lens-comment:snap-1");
  });
});
