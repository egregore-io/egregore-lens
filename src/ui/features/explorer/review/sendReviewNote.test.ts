import { expect, it, vi } from "vitest";
import type { DeliveringCommentsPort } from "@/ports/comments/CommentsPort";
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
  const run = (frozen: Parameters<typeof sendReviewNote>[4] = []) =>
    sendReviewNote(
      port as unknown as DeliveringCommentsPort,
      { send } as unknown as CommentDelivery,
      target,
      { threadId: "th", entryId: "entry" },
      frozen,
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
it("reports a failed delivery and keeps its receipt", async () => {
  const { run, port, send } = fixture();
  send.mockResolvedValueOnce({ status: "refused", reason: "offline" } as never);
  await expect(run()).rejects.toThrow("offline");
  expect(port.recordReceipt).toHaveBeenCalledWith("snapshot", {
    state: "failed",
    detail: "offline",
  });
});
