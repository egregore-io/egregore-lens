import { describe, expect, it, vi } from "vitest";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { CommentDeliveryBatchView, DeliveringCommentsPort } from "@/ports/comments/CommentsPort";
import type { CommentEntry } from "@/runtime/types/comments";
import type { ReviewMark } from "@/runtime/types/reviews";
import { canAttachReviewSnapshot, reviewSnapshotItems, sendReviewSnapshot } from "./sendReviewSnapshot";

const sha256 = "a".repeat(64);
const path = "/tmp/note.pdf";
const image = `/lens/review-snapshots/${sha256}.png`;
const local: CommentDeliveryTarget = {
  linkId: "owner", label: "box", state: "online",
  recipient: { projectId: "", kind: "file-owner:lens.nexus", source: "http://127.0.0.1:44", targetId: '["agent",null]' },
  direct: { providerId: "lens.nexus", gatewayUrl: "http://127.0.0.1:44", agentId: "agent", node: null },
};
const peer: CommentDeliveryTarget = {
  ...local, linkId: "peer", label: "box@peer",
  direct: { ...local.direct!, node: "peer" },
  recipient: { ...local.recipient, targetId: '["agent","peer"]' },
};

function mark(number: number, target?: CommentDeliveryTarget): ReviewMark {
  return {
    number, thread: { id: `thread${number}`, state: "open", project_id: null },
    entries: [{
      id: `entry${number}`, kind: "note", author: { type: "user" }, body: `Change ${number}`,
      recipients: target ? [{
        id: `snap${number}`,
        recipient: {
          project_id: target.recipient.projectId, kind: target.recipient.kind,
          source: target.recipient.source, target_id: target.recipient.targetId,
        },
      }] : [],
    }],
  } as ReviewMark;
}

function setup(target: CommentDeliveryTarget, body: string, frozen = false) {
  const batch = {
    id: "batch", state: "pending", idempotencyKey: "lens-comment-review-batch:exact",
    members: [{ threadId: "thread1", entryId: "entry1", entryRecipientId: "snap1" }],
    messageBody: body,
  } as CommentDeliveryBatchView;
  const send = vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m-1" }));
  const delivery = { targets: [target, local], send } as unknown as CommentDelivery;
  const prepareBatch = vi.fn(async () => ({ batch, replayed: frozen }));
  const admit = vi.fn(async (entryId: string) => ({
    recipients: [{ snapshotId: entryId.replace("entry", "snap"), recipient: target.recipient }],
  }));
  const record = vi.fn();
  const port = {
    prepareDeliveryBatch: prepareBatch, admitForDelivery: admit, recordBatchReceipt: record,
  } as unknown as DeliveringCommentsPort;
  const prepare = vi.fn(async (attach: boolean) => ({ sha256: attach ? sha256 : null, version: 5 }));
  const prepareEntry = vi.fn(async (item: { entry: CommentEntry }) => item.entry);
  return { admit, prepareBatch, record, send, args: { path, items: reviewSnapshotItems([mark(1, frozen ? local : undefined)]),
    port, delivery, target, prepare, prepareEntry } };
}

describe("send marked document review", () => {
  it("admits local comments in visual order and sends one frozen batch with the image", async () => {
    const body = `1. Change 1\n2. Change 2\n\nAttachments:\n- Review snapshot: ${image}\n  thumbnail: ${image}`;
    const { args, admit, prepareBatch, record, send } = setup(local, body);
    args.items = reviewSnapshotItems([mark(2), mark(1)]);
    expect((await sendReviewSnapshot(args)).attached).toBe(true);
    expect(args.prepare).toHaveBeenCalledWith(true);
    expect(admit.mock.calls).toEqual([
      ["entry1", [], { fileOwner: local.direct, forBatch: true }],
      ["entry2", [], { fileOwner: local.direct, forBatch: true }],
    ]);
    expect(prepareBatch).toHaveBeenCalledWith(expect.objectContaining({
      messageBody: "", reviewSnapshot: { sha256 },
      members: [expect.objectContaining({ entryId: "entry1" }), expect.objectContaining({ entryId: "entry2" })],
    }));
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(local, { text: body, key: "lens-comment-review-batch:exact" });
    expect(record).toHaveBeenCalledOnce();
  });

  it("sends text without taking a screenshot for a peer or an off-machine Gateway", async () => {
    const { args, prepareBatch, send } = setup(peer, "1. Change 1\nImage not delivered.");
    expect(canAttachReviewSnapshot(peer)).toBe(false);
    expect(canAttachReviewSnapshot({
      ...local, direct: { ...local.direct!, gatewayUrl: "https://other.example" },
    })).toBe(false);
    expect((await sendReviewSnapshot(args)).attached).toBe(false);
    expect(args.prepare).toHaveBeenCalledWith(false);
    expect(prepareBatch).toHaveBeenCalledWith(expect.objectContaining({ reviewSnapshot: { sha256: null } }));
    expect(send).toHaveBeenCalledOnce();
  });

  it("retries the original recipient, image and bytes without recapturing after reassignment", async () => {
    const body = `1. Change 1\n\nAttachments:\n- Review snapshot: ${image}\n  thumbnail: ${image}`;
    const { args, admit, send, prepareBatch } = setup(peer, body, true);
    expect((await sendReviewSnapshot(args)).attached).toBe(true);
    expect(args.prepare).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
    expect(prepareBatch).toHaveBeenCalledWith(expect.objectContaining({
      recipient: local.recipient, replayOnly: true, reviewSnapshot: { sha256: null },
    }));
    expect(send).toHaveBeenCalledWith(local, { text: body, key: "lens-comment-review-batch:exact" });
  });
});
