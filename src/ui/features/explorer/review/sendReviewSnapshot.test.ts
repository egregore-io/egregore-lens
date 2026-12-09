import { describe, expect, it, vi } from "vitest";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { CommentDeliveryBatchView, DeliveringCommentsPort } from "@/ports/comments/CommentsPort";
import type { CommentEntry } from "@/runtime/types/comments";
import type { ReviewMark } from "@/runtime/types/reviews";
import {
  canAttachReviewSnapshot, retryReviewSnapshot, reviewSnapshotItems, reviewSnapshotRetryItems, sendReviewSnapshot,
} from "./sendReviewSnapshot";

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
const linked: CommentDeliveryTarget = {
  linkId: "project-link-a", label: "linked owner", state: "online",
  recipient: { projectId: "project", kind: "nexus-agent", source: "http://127.0.0.1:44", targetId: "agent" },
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
  it("admits local comments in visual order and sends one frozen batch with the image when asked", async () => {
    const body = `1. Change 1\n2. Change 2\n\nAttachments:\n- Review snapshot: ${image}\n  thumbnail: ${image}`;
    const { args, admit, prepareBatch, record, send } = setup(local, body);
    args.items = reviewSnapshotItems([mark(2), mark(1)]);
    expect((await sendReviewSnapshot({ ...args, includeScreenshot: true })).attached).toBe(true);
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

  it("a local send takes no screenshot by default and one only when asked", async () => {
    const plain = setup(local, "1. Change 1\nHistory (TH-1): lens-thread history TH-1");
    const result = await sendReviewSnapshot(plain.args);
    expect(plain.args.prepare).toHaveBeenCalledWith(false);
    expect(plain.prepareBatch).toHaveBeenCalledWith(expect.objectContaining({ reviewSnapshot: { sha256: null } }));
    expect(result).toMatchObject({ attached: false, screenshotWithheld: false });

    const body = `1. Change 1\n\nAttachments:\n- Review snapshot: ${image}\n  thumbnail: ${image}`;
    const opted = setup(local, body);
    expect(await sendReviewSnapshot({ ...opted.args, includeScreenshot: true })).toMatchObject({
      attached: true, screenshotWithheld: false,
    });
    expect(opted.args.prepare).toHaveBeenCalledWith(true);
    expect(opted.prepareBatch).toHaveBeenCalledWith(expect.objectContaining({ reviewSnapshot: { sha256 } }));

    // Asked for, but the owner cannot open a file from this machine.
    const remote = setup(peer, "1. Change 1\n\nImage not delivered. The owner cannot open a file from this machine.");
    expect(await sendReviewSnapshot({ ...remote.args, includeScreenshot: true })).toMatchObject({
      attached: false, screenshotWithheld: true,
    });
    expect(remote.args.prepare).toHaveBeenCalledWith(false);
  });

  it("regression P2: tells the host a screenshot was asked for only when it was", async () => {
    const plain = setup(peer, "1. Change 1");
    await sendReviewSnapshot(plain.args);
    expect(plain.prepareBatch).toHaveBeenCalledWith(expect.objectContaining({ reviewSnapshot: { sha256: null } }));
    const asked = setup(peer, "1. Change 1\n\nImage not delivered. The owner cannot open a file from this machine.");
    await sendReviewSnapshot({ ...asked.args, includeScreenshot: true });
    expect(asked.prepareBatch).toHaveBeenCalledWith(expect.objectContaining({
      reviewSnapshot: { sha256: null, requested: true },
    }));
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

  it("replays a frozen batch without a selected owner and identifies fresh comments left unsent", async () => {
    const body = "Original frozen body";
    const { args, admit, send, prepareBatch } = setup(peer, body, true);
    const items = reviewSnapshotItems([mark(2), mark(1, local)]);
    const { path, port } = args;
    const resolveFileOwnerRetry = vi.fn(() => local);
    const delivery = { ...args.delivery, targets: [], resolveFileOwnerRetry };
    expect(await retryReviewSnapshot({ path, port, delivery, items })).toMatchObject({
      count: 1, replayed: true, freshNotesUnsent: 1,
    });
    expect(resolveFileOwnerRetry).toHaveBeenCalledWith(local.recipient);
    expect(prepareBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      recipient: local.recipient, replayOnly: true,
      members: [{ entryId: "entry1", threadId: "thread1", entryRecipientId: "snap1" }],
    }));
    expect(admit).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith(local, { text: body, key: "lens-comment-review-batch:exact" });
  });

  it("keeps an older frozen entry available when a new unsent note arrives on its mark", () => {
    const first = mark(1, local);
    first.entries.push(mark(2).entries[0]);
    expect(reviewSnapshotItems([first]).map(i => i.entry.id)).toEqual(["entry2"]);
    expect(reviewSnapshotRetryItems([first]).map(i => i.entry.id)).toEqual(["entry1"]);
  });

  it("does not turn an individual send into a new marked send when replay finds no batch", async () => {
    const { args, admit, send } = setup(local, "not sent", true);
    const prepareDeliveryBatch = vi.fn(async () => ({ batch: null, replayed: false }));
    await expect(retryReviewSnapshot({
      ...args, port: { ...args.port, prepareDeliveryBatch },
    })).rejects.toThrow("Use the note’s own send controls");
    expect(prepareDeliveryBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ replayOnly: true }));
    expect(args.prepare).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("retains the historical project audience proof when the original recipient is removed during capture", async () => {
    const { args, send, prepareBatch } = setup(linked, "not sent");
    const addRecipient = vi.fn();
    const listRecipients = vi.fn();
    let liveActive = ["recipient-a"];
    const admitForDelivery = vi.fn<DeliveringCommentsPort["admitForDelivery"]>(async (entryId, _recipients, checks) => {
      if (JSON.stringify(checks?.expectedMembership?.active) !== JSON.stringify(liveActive)) {
        throw new Error("thread recipient membership changed");
      }
      return {
        entryId,
        entryAlias: "TH-1#1",
        replayed: false,
        recipients: [{
          snapshotId: "snap1",
          recipient: linked.recipient,
          label: linked.label,
          deliveryState: null,
          message: "",
        }],
      };
    });
    const prepare = vi.fn(async () => {
      liveActive = [];
      return { sha256, version: 5 };
    });
    const port = { ...args.port, listRecipients, addRecipient, admitForDelivery } as DeliveringCommentsPort;
    const proof = { recipientId: "recipient-a", membership: { active: ["recipient-a"], removed: [] } };
    await expect(sendReviewSnapshot({
      ...args, prepare, port, audienceProof: new Map([["thread1", proof]]),
    })).rejects.toThrow("thread recipient membership changed");
    expect(admitForDelivery).toHaveBeenCalledWith(
      "entry1", [{ threadRecipientId: "recipient-a", label: linked.label }],
      expect.objectContaining({ expectedMembership: proof.membership }),
    );
    expect(listRecipients).not.toHaveBeenCalled();
    expect(addRecipient).not.toHaveBeenCalled();
    expect(prepareBatch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("never dispatches a new or replayed envelope prepared after the host visit retired", async () => {
    for (const replayed of [false, true]) {
      const f = setup(local, "saved bytes", replayed);
      let current = true;
      const prepareDeliveryBatch = vi.fn(async () => {
        current = false;
        return f.prepareBatch();
      });
      const attempt = {
        ...f.args, port: { ...f.args.port, prepareDeliveryBatch },
        requireCurrent: () => { if (!current) throw new Error("Document changed"); },
      };
      await expect(replayed ? retryReviewSnapshot(attempt) : sendReviewSnapshot(attempt)).rejects.toThrow("Document changed");
      expect(prepareDeliveryBatch).toHaveBeenCalledOnce();
      expect(f.send).not.toHaveBeenCalled();
      expect(f.record).not.toHaveBeenCalled();
    }
  });

  it("admits standalone @mention snapshot sends via directRecipient without requiring a stored file owner", async () => {
    const f = setup(local, `PDF review comments\n\nAttachments:\n- Review snapshot: ${image}\n  thumbnail: ${image}`);
    const result = await sendReviewSnapshot({ ...f.args, directWithoutOwner: true, mentionTriggered: true });
    expect(result.attached).toBe(true);
    expect(f.admit).toHaveBeenCalledWith("entry1", [], {
      directRecipient: { endpoint: local.direct, label: local.label },
      forBatch: true,
    });
    expect(f.send).toHaveBeenCalledOnce();
  });

  it("resumes an admitted-but-unbatched marked send via Retry for the exact frozen entry and recipient without re-admitting", async () => {
    // T-1128: Retry never asks for a screenshot, so the resumed batch is text only.
    const body = "1. @box make this blue\nHistory (TH-1): lens-thread history TH-1";
    const f = setup(local, body, true);
    const prepareDeliveryBatch = vi.fn()
      .mockResolvedValueOnce({ batch: null, replayed: false, resumable: true })
      .mockResolvedValueOnce({
        batch: {
          id: "batch-resumed", state: "pending", idempotencyKey: "lens-comment-review-batch:exact",
          members: [{ threadId: "thread1", entryId: "entry1", entryRecipientId: "snap1" }],
          messageBody: body,
        },
        replayed: false,
      });
    const resumePrepare = vi.fn(async (attach: boolean) => ({ sha256: attach ? sha256 : null, version: 5 }));
    const result = await retryReviewSnapshot({
      path: f.args.path,
      items: f.args.items,
      port: { ...f.args.port, prepareDeliveryBatch },
      delivery: f.args.delivery,
      resumePrepare,
    });
    expect(result).toMatchObject({ count: 1, attached: false, screenshotWithheld: false, replayed: false });
    expect(resumePrepare).toHaveBeenCalledExactlyOnceWith(false);
    expect(f.admit).not.toHaveBeenCalled();
    expect(prepareDeliveryBatch).toHaveBeenNthCalledWith(1, expect.objectContaining({
      recipient: local.recipient, replayOnly: true, reviewSnapshot: { sha256: null },
      members: [{ entryId: "entry1", threadId: "thread1", entryRecipientId: "snap1" }],
    }));
    expect(prepareDeliveryBatch).toHaveBeenNthCalledWith(2, expect.objectContaining({
      recipient: local.recipient, reviewSnapshot: { sha256: null },
      members: [{ entryId: "entry1", threadId: "thread1", entryRecipientId: "snap1" }],
    }));
    expect(f.send).toHaveBeenCalledExactlyOnceWith(local, { text: body, key: "lens-comment-review-batch:exact" });
    expect(f.record).toHaveBeenCalledOnce();
  });
});
