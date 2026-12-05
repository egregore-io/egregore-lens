import { expect, it, vi } from "vitest";
import { fileOwnerRecipient, type DeliveringCommentsPort } from "@/ports/comments/CommentsPort";
import type {
  CommentDelivery,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import { sendReviewNote } from "./sendReviewNote";

const recipient = {
  projectId: "p",
  kind: "agent",
  source: "provider",
  targetId: "a",
};
const target: CommentDeliveryTarget = {
  linkId: "link",
  label: "A",
  recipient,
  state: "online",
};
function fixture() {
  const admitted = {
    snapshotId: "snapshot",
    recipient,
    label: "A",
    message: "agent pointer",
    deliveryState: null,
  };
  const port = {
    listRecipients: vi.fn(async () => []),
    addRecipient: vi.fn(async () => ({ id: "row" })),
    admitForDelivery: vi.fn(async () => ({ recipients: [admitted] })),
    recordReceipt: vi.fn(async () => {}),
  };
  const send = vi.fn(async () => ({
    status: "accepted",
    providerId: "provider",
    messageId: "msg",
  }));
  const run = (frozen: Parameters<typeof sendReviewNote>[4] = [], storedAudience?: Parameters<typeof sendReviewNote>[5]) =>
    sendReviewNote(
      port as unknown as DeliveringCommentsPort,
      { send } as unknown as CommentDelivery,
      target,
      { threadId: "th", entryId: "entry" },
      frozen,
      storedAudience,
    );
  return { port, send, run };
}
it("binds the selected project link at admission and records the provider receipt", async () => {
  const { run, port, send } = fixture();
  await run();
  expect(port.admitForDelivery).toHaveBeenCalledWith(
    "entry",
    [{ threadRecipientId: "row", label: "A" }],
    {
      expectedLinks: [{ linkId: "link", recipient }],
      expectedMembership: { active: ["row"], removed: [] },
    },
  );
  expect(send).toHaveBeenCalledWith(target, {
    key: "lens-comment:snapshot",
    text: "agent pointer",
  });
  expect(port.recordReceipt).toHaveBeenCalledWith("snapshot", {
    state: "accepted_by_bus",
    providerId: "provider",
    messageId: "msg",
  });
});
it("refuses to retarget an already admitted note", async () => {
  const { run, port, send } = fixture();
  await expect(
    run([
      {
        id: "s",
        thread_recipient_id: "old",
        label: "Other",
        recipient: {
          project_id: "p",
          kind: "agent",
          source: "provider",
          target_id: "different",
        },
      },
    ] as never),
  ).rejects.toThrow();
  expect(port.addRecipient).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
it("never re-registers a historical recipient removed after the note preflight", async () => {
  const { run, port, send } = fixture();
  const membership = { active: ["historical-row"], removed: ["older-removed-row"] };
  port.admitForDelivery.mockRejectedValueOnce(new Error("membership_changed"));
  await expect(run([], { recipientId: "historical-row", membership })).rejects.toThrow("membership_changed");
  expect(port.admitForDelivery).toHaveBeenCalledWith("entry", [{ threadRecipientId: "historical-row", label: "A" }], {
    expectedLinks: [{ linkId: "link", recipient }], expectedMembership: membership,
  });
  expect(port.addRecipient).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
it("reports a failed delivery and keeps its receipt", async () => {
  const { run, port, send } = fixture();
  send.mockResolvedValueOnce({ status: "refused", reason: "offline" } as never);
  await expect(run()).rejects.toThrow("offline");
  expect(port.recordReceipt).toHaveBeenCalledWith("snapshot", {
    state: "failed",
    detail: "offline",
  });
});

it("sends a standalone PDF note through the exact saved owner, without adding project membership", async () => {
  const { port, send } = fixture();
  const direct = { providerId: "lens.nexus", gatewayUrl: "https://gateway.invalid", agentId: "a_peer", node: "peer" };
  const directTarget: CommentDeliveryTarget = {
    ...target, direct, label: "box@peer", recipient: fileOwnerRecipient(direct),
  };
  port.admitForDelivery.mockResolvedValueOnce({ recipients: [{
    snapshotId: "owner-snapshot", recipient: directTarget.recipient, label: directTarget.label,
    message: "review envelope", deliveryState: null,
  }] });
  send.mockResolvedValueOnce({ status: "accepted", providerId: "lens.nexus", messageId: "m_peer" });
  await sendReviewNote(port as unknown as DeliveringCommentsPort,
    { send } as unknown as CommentDelivery, directTarget, { threadId: "th", entryId: "entry" }, []);
  expect(port.listRecipients).not.toHaveBeenCalled();
  expect(port.addRecipient).not.toHaveBeenCalled();
  expect(port.admitForDelivery).toHaveBeenCalledWith("entry", [], { fileOwner: direct });
  expect(send).toHaveBeenCalledWith(directTarget, { key: "lens-comment:owner-snapshot", text: "review envelope" });
  expect(port.recordReceipt).toHaveBeenCalledWith("owner-snapshot", {
    state: "accepted_by_bus", providerId: "lens.nexus", messageId: "m_peer",
  });
});
