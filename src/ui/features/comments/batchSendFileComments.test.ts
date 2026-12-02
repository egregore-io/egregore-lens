// Unit tests for batch file comment delivery (T-660).
import { describe, expect, it, vi } from "vitest";
import type {
  CommentDelivery,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentEntryView,
  CommentThreadView,
  DeliveringCommentsPort,
} from "@/ports/comments/CommentsPort";
import type { FileCommentMark } from "./useFileComments";
import {
  batchIdempotencyKey,
  formatBatchCommentMessage,
  sendFileCommentsBatch,
  unsentFileComments,
} from "./batchSendFileComments";

const targetTrisha: CommentDeliveryTarget = {
  linkId: "link-trisha",
  label: "trisha",
  recipient: { projectId: "p1", kind: "nexus", source: "nexus", targetId: "a_trisha" },
  state: "online",
};

const targetOther: CommentDeliveryTarget = {
  linkId: "link-bob",
  label: "Bob",
  recipient: { projectId: "p1", kind: "nexus", source: "nexus", targetId: "a_bob" },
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
    state: options.state ?? "open",
    title: null,
    subjectAlias: null,
    entryCount: 1,
    createdAt,
    closedAt: null,
    location: {
      path: "/repo/brief.md",
      startLine: createdAt,
      endLine: createdAt,
      placedStartLine: createdAt,
      placedEndLine: createdAt,
      block: "paragraph",
      anchor: `Line ${createdAt}`,
      state: "placed",
      changeAlias: null,
    },
  };
  const latest: CommentEntryView = {
    id: `entry-${id}`,
    alias: `${alias}#1`,
    number: 1,
    threadId: id,
    author: { kind: options.provenance === "relay" ? "agent" : "user", label: "Earl" },
    provenance: options.provenance ?? "local",
    body,
    createdAt,
    delivery: options.delivery ?? [],
  };
  return { thread, latest };
}

function makePort() {
  const snapshots = new Map<string, string>();
  const port = {
    subjectKey: () => "/repo/brief.md",
    listThreads: vi.fn(),
    listEntries: vi.fn(),
    openThread: vi.fn(),
    appendComment: vi.fn(),
    closeThread: vi.fn(),
    reopenThread: vi.fn(),
    listRecipients: vi.fn(async () => []),
    addRecipient: vi.fn(async (threadId: string, recipient: CommentDeliveryTarget["recipient"]) => ({
      id: `rec-${threadId}`,
      threadId,
      ...recipient,
      addedAt: 1,
      removed: false,
    })),
    removeRecipient: vi.fn(),
    admitForDelivery: vi.fn(async (entryId: string, recipients: readonly { threadRecipientId: string; label: string }[]) => {
      const threadId = entryId.replace(/^entry-/, "");
      const alias = `TH-${threadId.replace(/^t/, "")}`;
      const snapshotId = snapshots.get(entryId) ?? `snap-${threadId}`;
      snapshots.set(entryId, snapshotId);
      const message = JSON.stringify({
        type: "message-thread",
        source: "file-reader",
        payload: {
          id: alias,
          type: "file",
          seq: 0,
          content: `body for ${alias}`,
          at: `/repo/brief.md:${threadId.replace(/^t/, "")}`,
          reply: `python3 -I lens_thread.py reply ${alias} "<your reply>"`,
          history: `python3 -I lens_thread.py history ${alias}`,
        },
      });
      return {
        entryId,
        entryAlias: `${alias}#1`,
        replayed: false,
        recipients: [
          {
            snapshotId,
            recipient: targetTrisha.recipient,
            label: recipients[0]!.label,
            deliveryState: null,
            message,
          },
        ],
      };
    }),
    recordReceipt: vi.fn(async () => undefined),
    subscribe: vi.fn(() => () => undefined),
  } as unknown as DeliveringCommentsPort;
  return port;
}

function makeDelivery(
  sendImpl: CommentDelivery["send"] = vi.fn(async () => ({
    status: "accepted" as const,
    providerId: "lens.nexus",
    messageId: "m_batch_1",
  })),
): CommentDelivery {
  return {
    targets: [targetTrisha, targetOther],
    projectManagerLinkId: targetTrisha.linkId,
    assigneeLinkId: null,
    unavailableReason: null,
    send: sendImpl,
  };
}

describe("batchSendFileComments (T-660)", () => {
  it("selects only open unsent local comments in chronological order", () => {
    const marks = [
      makeMark("t3", "TH-3", "Third", 30),
      makeMark("t1", "TH-1", "First", 10),
      makeMark("t2", "TH-2", "Already sent", 20, {
        delivery: [{
          snapshotId: "s2",
          threadRecipientId: "r2",
          recipientLabel: "trisha",
          targetId: "a_trisha",
          state: "accepted_by_bus",
          detail: "",
          messageId: "m2",
        }],
      }),
      makeMark("t4", "TH-4", "Closed draft", 5, { state: "closed" }),
      makeMark("t5", "TH-5", "Agent reply", 15, { provenance: "relay" }),
    ];
    expect(unsentFileComments(marks).map((item) => item.thread.alias)).toEqual(["TH-1", "TH-3"]);
  });

  it("admits multiple comments individually, sends ONE Nexus batch, and records receipts on every snapshot", async () => {
    const port = makePort();
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted" as const,
      providerId: "lens.nexus",
      messageId: "m_batch_99",
    }));
    const delivery = makeDelivery(send);
    const items = unsentFileComments([
      makeMark("t1", "TH-1", "Check table rendering", 10),
      makeMark("t2", "TH-2", "Verify file chip punctuation", 20),
    ]);

    const result = await sendFileCommentsBatch({
      path: "/repo/brief.md",
      items,
      port,
      delivery,
      target: targetTrisha,
    });

    expect(result).toEqual({
      status: "accepted",
      sentCount: 2,
      admittedCount: 2,
      error: null,
      skippedMismatchedAliases: [],
    });
    expect(port.addRecipient).toHaveBeenCalledTimes(2);
    expect(port.admitForDelivery).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
    const [sentTarget, payload] = send.mock.calls[0]!;
    expect(sentTarget).toBe(targetTrisha);
    expect(payload.key).toBe("lens-comment-batch:snap-t1,snap-t2");
    expect(payload.text).toContain("2 file comments on /repo/brief.md");
    expect(payload.text).toContain("TH-1 (/repo/brief.md:1)");
    expect(payload.text).toContain("Check table rendering");
    expect(payload.text).toContain('lens_thread.py reply TH-1 "<your reply>"');
    expect(payload.text).toContain("TH-2 (/repo/brief.md:2)");
    expect(payload.text).toContain("Verify file chip punctuation");
    expect(payload.text).toContain('lens_thread.py reply TH-2 "<your reply>"');
    expect(port.recordReceipt).toHaveBeenCalledTimes(2);
    expect(port.recordReceipt).toHaveBeenCalledWith("snap-t1", {
      state: "accepted_by_bus",
      providerId: "lens.nexus",
      messageId: "m_batch_99",
    });
    expect(port.recordReceipt).toHaveBeenCalledWith("snap-t2", {
      state: "accepted_by_bus",
      providerId: "lens.nexus",
      messageId: "m_batch_99",
    });
  });

  it("records failed receipts honestly on send failure and skips frozen admissions for another agent", async () => {
    const port = makePort();
    const send = vi.fn(async () => ({
      status: "refused" as const,
      reason: "Nexus bus offline",
    }));
    const delivery = makeDelivery(send);
    const items = unsentFileComments([
      makeMark("t1", "TH-1", "Fresh note", 10),
      makeMark("t2", "TH-2", "Frozen for Bob", 20, {
        delivery: [{
          snapshotId: "snap-bob",
          threadRecipientId: "rec-bob",
          recipientLabel: "Bob",
          targetId: "a_bob",
          recipient: targetOther.recipient,
          state: "failed",
          detail: "offline",
          messageId: null,
        }],
      }),
    ]);

    const result = await sendFileCommentsBatch({
      path: "/repo/brief.md",
      items,
      port,
      delivery,
      target: targetTrisha,
    });

    expect(result.status).toBe("refused");
    expect(result.sentCount).toBe(0);
    expect(result.admittedCount).toBe(1);
    expect(result.error).toBe("Nexus bus offline");
    expect(result.skippedMismatchedAliases).toEqual(["TH-2"]);
    expect(port.admitForDelivery).toHaveBeenCalledTimes(1);
    expect(port.recordReceipt).toHaveBeenCalledWith("snap-t1", {
      state: "failed",
      detail: "Nexus bus offline",
    });
  });

  it("formats single-item batches as the exact canonical message with single-item key", () => {
    const item = {
      threadId: "t1",
      threadAlias: "TH-1",
      entryId: "e1",
      snapshotId: "snap-1",
      message: '{"type":"message-thread"}',
      body: "Solo",
      at: "/repo/brief.md:1",
      replyCommand: null,
      historyCommand: null,
    };
    expect(formatBatchCommentMessage("/repo/brief.md", [item])).toBe('{"type":"message-thread"}');
    expect(batchIdempotencyKey([item])).toBe("lens-comment:snap-1");
  });
});
