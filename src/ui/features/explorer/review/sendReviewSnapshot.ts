import type {
  CommentDelivery,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentDeliveryBatchMemberInputView,
  CommentDeliveryBatchView,
  DeliveringCommentsPort,
} from "@/ports/comments/CommentsPort";
import type { CommentEntry } from "@/runtime/types/comments";
import type { ReviewMark } from "@/runtime/types/reviews";
import { receiptFor, sameRecipient, sendThrough } from "@/ui/features/comments/useCommentThreads";
import { readReviewMarkRecipients, reviewMarkAudienceProof } from "./reviewMarkAudience";

export type ReviewSnapshotItem = { mark: ReviewMark; entry: CommentEntry };

export function reviewSnapshotItems(marks: readonly ReviewMark[]): ReviewSnapshotItem[] {
  return marks.flatMap((mark) => {
    if (mark.thread.state !== "open") return [];
    const entry = [...mark.entries].reverse().find(({ author, kind }) =>
      author.type === "user" && (kind === "note" || kind === "ask"));
    return entry && !entry.recipients.some((row) => row.delivery?.state === "accepted_by_bus")
      ? [{ mark, entry }] : [];
  }).sort((a, b) => a.mark.number - b.mark.number);
}

export function canAttachReviewSnapshot(target: CommentDeliveryTarget): boolean {
  const direct = target.direct;
  if (direct ? direct.providerId !== "lens.nexus" || direct.node !== null
    : target.recipient.kind !== "nexus-agent") return false;
  try {
    const url = new URL(direct?.gatewayUrl ?? target.recipient.source);
    return ["http:", "https:"].includes(url.protocol) &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

type BatchResult = { count: number; attached: boolean; warning?: string };

function frozenRecipient(row: CommentEntry["recipients"][number]) {
  return {
    projectId: row.recipient.project_id,
    kind: row.recipient.kind,
    source: row.recipient.source,
    targetId: row.recipient.target_id,
  };
}

function finished(batch: CommentDeliveryBatchView, warning?: string): BatchResult {
  // The server generates the final attachment block, not the comment author.
  const attached = /\nAttachments:\n- Review snapshot: (\/[^\n]+\.png)\n  thumbnail: \1$/.test(batch.messageBody);
  return { count: batch.members.length, attached, warning };
}

/** The host owns dispatch identity and the persisted message. Renderer work
 * (pixels and saved document witness) happens only for a new send, not Retry. */
export async function sendReviewSnapshot({
  path, items, port, delivery, target, prepare, prepareEntry,
}: {
  path: string;
  items: readonly ReviewSnapshotItem[];
  port: DeliveringCommentsPort;
  delivery: CommentDelivery;
  target: CommentDeliveryTarget;
  prepare: (attach: boolean) => Promise<{ sha256: string | null; version: number }>;
  prepareEntry: (item: ReviewSnapshotItem, version: number) => Promise<CommentEntry>;
}): Promise<BatchResult> {
  const prepareBatch = port.prepareDeliveryBatch;
  const recordReceipt = port.recordBatchReceipt;
  if (!prepareBatch || !recordReceipt) throw new Error("Marked-page delivery is unavailable.");
  if (!items.length) throw new Error("No unsent comments are visible on the document.");

  const dispatch = async (batch: CommentDeliveryBatchView, destination: CommentDeliveryTarget) => {
    if (batch.state === "accepted_by_bus") return finished(batch);
    const outcome = await sendThrough(delivery, destination, {
      text: batch.messageBody, key: batch.idempotencyKey,
    });
    let warning: string | undefined;
    try {
      await recordReceipt.call(port, batch.id, receiptFor(outcome));
    } catch {
      warning = "Lens could not store the receipt. Retry uses the original message.";
    }
    if (outcome.status !== "accepted") throw new Error(outcome.reason);
    return finished(batch, warning);
  };

  const frozen = items.filter(({ entry }) => entry.recipients.length);
  if (frozen.length) {
    const members = frozen.map(({ mark, entry }) => {
      if (entry.recipients.length !== 1) throw new Error("Some comments were already sent individually.");
      return { entryRecipientId: entry.recipients[0].id, threadId: mark.thread.id, entryId: entry.id };
    });
    const recipient = frozenRecipient(frozen[0].entry.recipients[0]);
    const destination = sameRecipient(recipient, target.recipient)
      ? target : delivery.resolveFileOwnerRetry?.(recipient) ??
        delivery.targets.find((candidate) => sameRecipient(candidate.recipient, recipient));
    if (!destination || frozen.some(({ entry }) => {
      const saved = entry.recipients[0];
      return !sameRecipient(recipient, frozenRecipient(saved)) ||
        Boolean(saved.link_id && destination.linkId !== saved.link_id);
    })) {
      throw new Error("Choose the original recipient to retry these comments.");
    }
    const response = await prepareBatch.call(port, {
      path, recipient, recipientLabel: destination.label, members, messageBody: "",
      reviewSnapshot: { sha256: null }, replayOnly: true,
    });
    if (response.batch) return dispatch(response.batch, destination);
    // An earlier failure may have left a fresh admission without a dispatch
    // claim. The backend still refuses any entry owned by a different key.
    if (!sameRecipient(target.recipient, recipient)) throw new Error("Choose the original recipient to retry these comments.");
  }

  // Make room for one frozen reference and the per-note history commands.
  if (items.length > 16 || items.reduce((n, { entry }) => n + entry.body.length + 950, 0) + path.length > 19_000) {
    throw new Error("Too many comments to send at once. Show fewer marked pages and try again.");
  }
  const attach = canAttachReviewSnapshot(target);
  const prepared = await prepare(attach);
  if (attach && !prepared.sha256) throw new Error("Could not capture the marked document.");

  const members: CommentDeliveryBatchMemberInputView[] = [];
  const expectedLinks = [{ linkId: target.linkId, recipient: target.recipient }];
  for (const item of items) {
    const entry = item.entry.recipients.length ? item.entry : await prepareEntry(item, prepared.version);
    if (entry.id !== item.entry.id) {
      throw new Error("A selected comment changed before sending. Review the marks and try again.");
    }
    let admitted;
    if (target.direct) {
      admitted = await port.admitForDelivery(entry.id, [], { fileOwner: target.direct, forBatch: true });
    } else {
      const rows = await readReviewMarkRecipients(port, item.mark.thread.id);
      const active = rows.filter((row) => !row.removed);
      if (active.length > 1 || (active.length === 1 && !sameRecipient(active[0], target.recipient))) {
        throw new Error(`Comment ${item.mark.number} belongs to another recipient.`);
      }
      const known = reviewMarkAudienceProof(rows, target);
      const recipientId = known.recipientId ?? (await port.addRecipient(item.mark.thread.id, target.recipient, {
        expectedLinks, expectedMembership: known.membership,
      })).id;
      const expectedMembership = {
        active: [...new Set([...known.membership.active, recipientId])],
        removed: known.membership.removed,
      };
      admitted = await port.admitForDelivery(entry.id, [{ threadRecipientId: recipientId, label: target.label }], {
        forBatch: true, expectedLinks, expectedMembership,
      });
    }
    const recipient = admitted.recipients[0];
    if (admitted.recipients.length !== 1 || !recipient || !sameRecipient(recipient.recipient, target.recipient)) {
      throw new Error("The admitted recipient differs from the selected owner.");
    }
    members.push({ entryRecipientId: recipient.snapshotId, threadId: item.mark.thread.id, entryId: entry.id });
  }
  const response = await prepareBatch.call(port, {
    path, recipient: target.recipient, recipientLabel: target.label, members, messageBody: "",
    reviewSnapshot: { sha256: prepared.sha256 },
  });
  if (!response.batch) throw new Error("Lens could not prepare this marked-page message.");
  return dispatch(response.batch, target);
}
