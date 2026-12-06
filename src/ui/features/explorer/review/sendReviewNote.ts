import type {
  CommentDelivery,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentExpectedMembershipView,
  DeliveringCommentsPort,
} from "@/ports/comments/CommentsPort";
import type { CommentEntryRecipient } from "@/runtime/types/comments";
import {
  receiptFor,
  sameRecipient,
  sendThrough,
} from "@/ui/features/comments/useCommentThreads";
import type { ReviewMarkAudienceProof } from "./reviewMarkAudience";

/** A review send applies the visible recipient to each saved note individually.
 * Once admitted, the entry's persisted audience and retry identity are immutable. */
export async function sendReviewNote(
  port: DeliveringCommentsPort,
  delivery: CommentDelivery,
  target: CommentDeliveryTarget,
  entry: { threadId: string; entryId: string },
  frozen: readonly CommentEntryRecipient[],
  storedAudience?: ReviewMarkAudienceProof,
) {
  if (target.direct) {
    const admission = await port.admitForDelivery(entry.entryId, [], { fileOwner: target.direct });
    const result = admission.recipients[0];
    if (admission.recipients.length !== 1 || !sameRecipient(result.recipient, target.recipient)) {
      throw new Error("The note’s admitted recipient differs from the file owner.");
    }
    if (result.deliveryState === "accepted_by_bus") return;
    const outcome = await sendThrough(delivery, target, {
      text: result.message,
      key: `lens-comment:${result.snapshotId}`,
    });
    await port.recordReceipt(result.snapshotId, receiptFor(outcome));
    if (outcome.status !== "accepted") throw new Error(outcome.reason);
    return;
  }
  const links = [{ linkId: target.linkId, recipient: target.recipient }];
  let rowId: string;
  let membership: CommentExpectedMembershipView | undefined;
  let label = target.label;
  if (frozen.length) {
    const row = frozen[0];
    const identity = row.recipient;
    if (
      frozen.length !== 1 ||
      !row.thread_recipient_id ||
      (storedAudience !== undefined && row.link_id != null && row.link_id !== target.linkId) ||
      !sameRecipient(target.recipient, {
        projectId: identity.project_id,
        targetId: identity.target_id,
        source: identity.source,
        kind: identity.kind,
      })
    )
      throw new Error(
        "Retry with the recipient originally selected for this note.",
      );
    rowId = row.thread_recipient_id;
    label = row.label || target.label;
  } else {
    // If the captured note already had this recipient, never re-add it on a
    // later read. Admission must still see the membership verified at click.
    const rows = storedAudience ? [] : await port.listRecipients(entry.threadId);
    const active = rows.filter((row) => !row.removed);
    const existingId = storedAudience?.recipientId ?? active.find((row) => sameRecipient(row, target.recipient))?.id;
    const expectedMembership = storedAudience?.membership ?? {
      active: active.map((row) => row.id),
      removed: rows.filter((row) => row.removed).map((row) => row.id),
    };
    rowId =
      existingId ??
      (
        await port.addRecipient(entry.threadId, target.recipient, {
          expectedLinks: links,
          expectedMembership,
        })
      ).id;
    membership = {
      active: [...new Set([...expectedMembership.active, rowId])],
      removed: expectedMembership.removed,
    };
  }
  const admission = await port.admitForDelivery(
    entry.entryId,
    [{ threadRecipientId: rowId, label }],
    {
      expectedLinks: links,
      ...(membership && { expectedMembership: membership }),
    },
  );
  const result = admission.recipients[0];
  if (
    admission.recipients.length !== 1 ||
    !sameRecipient(result.recipient, target.recipient)
  ) {
    throw new Error(
      "The note’s admitted recipient differs from the selected agent.",
    );
  }
  if (result.deliveryState === "accepted_by_bus") return;
  const outcome = await sendThrough(delivery, target, {
    text: result.message,
    key: `lens-comment:${result.snapshotId}`,
  });
  await port.recordReceipt(result.snapshotId, receiptFor(outcome));
  if (outcome.status !== "accepted") throw new Error(outcome.reason);
}
