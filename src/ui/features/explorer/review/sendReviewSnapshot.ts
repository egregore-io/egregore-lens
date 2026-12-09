import type {
  CommentDelivery,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentDeliveryBatchMemberInputView,
  CommentDeliveryBatchView,
  DeliveringCommentsPort,
} from "@/ports/comments/CommentsPort";
import { fileOwnerRecipient, isFileOwnerRecipient } from "@/ports/comments/CommentsPort";
import type { CommentEntry } from "@/runtime/types/comments";
import type { ReviewMark } from "@/runtime/types/reviews";
import { receiptFor, sameRecipient, sendThrough } from "@/ui/features/comments/useCommentThreads";
import { readReviewMarkRecipients, reviewMarkAudienceProof, type ReviewMarkAudienceProof } from "./reviewMarkAudience";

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

export function reviewSnapshotRetryItems(marks: readonly ReviewMark[]): ReviewSnapshotItem[] {
  return marks.filter((mark) => mark.thread.state === "open").flatMap((mark) => mark.entries.flatMap((entry) =>
    entry.author.type === "user" && (entry.kind === "note" || entry.kind === "ask") &&
    entry.recipients.length === 1 && entry.recipients[0].delivery?.state !== "accepted_by_bus"
      ? [{ mark, entry }] : []))
    .sort((a, b) => a.mark.number - b.mark.number);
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

type BatchResult = {
  count: number;
  attached: boolean;
  /** T-1128: a screenshot was asked for but this owner cannot open one from this machine. */
  screenshotWithheld: boolean;
  replayed: boolean;
  freshNotesUnsent: number;
  warning?: string;
};

function frozenRecipient(row: CommentEntry["recipients"][number]) {
  return {
    projectId: row.recipient.project_id,
    kind: row.recipient.kind,
    source: row.recipient.source,
    targetId: row.recipient.target_id,
  };
}

export function resolveReviewSnapshotRetryTarget(
  delivery: CommentDelivery | null | undefined, { entry }: ReviewSnapshotItem,
): CommentDeliveryTarget | null {
  if (!delivery || entry.recipients.length !== 1) return null;
  const saved = entry.recipients[0];
  const recipient = frozenRecipient(saved);
  const direct = isFileOwnerRecipient(recipient);
  const matches = (target: CommentDeliveryTarget) => sameRecipient(target.recipient, recipient) &&
    (!saved.link_id || target.linkId === saved.link_id) && (direct
      ? !!target.direct && sameRecipient(fileOwnerRecipient(target.direct), recipient)
      : !target.direct);
  if (direct && delivery.resolveFileOwnerRetry) {
    const original = delivery.resolveFileOwnerRetry(recipient);
    return original && matches(original) ? original : null;
  }
  const candidates = [...new Set(delivery.targets.filter(matches))];
  return candidates.length === 1 ? candidates[0] : null;
}

function finished(
  batch: CommentDeliveryBatchView, replayed: boolean, items: readonly ReviewSnapshotItem[], asked: boolean, warning?: string,
): BatchResult {
  // The server generates the final attachment block, not the comment author.
  const attached = /\nAttachments:\n- Review snapshot: (\/[^\n]+\.png)\n  thumbnail: \1$/.test(batch.messageBody);
  const frozen = new Set(batch.members.map((member) => member.entryId));
  const freshNotesUnsent = replayed ? items.filter(({ entry }) => !entry.recipients.length && !frozen.has(entry.id)).length : 0;
  return { count: batch.members.length, attached, screenshotWithheld: asked && !replayed && !attached, replayed, freshNotesUnsent, warning };
}

type DeliveryAttempt = {
  path: string;
  items: readonly ReviewSnapshotItem[];
  port: DeliveringCommentsPort;
  delivery: CommentDelivery;
  /** The caller's visit and operation guard. It must throw if retired. */
  requireCurrent?: () => void;
  /** T-1128: capture and attach the visible page only when the operator asks. Off by default. */
  includeScreenshot?: boolean;
};

async function dispatchReviewSnapshot(
  attempt: DeliveryAttempt, batch: CommentDeliveryBatchView, destination: CommentDeliveryTarget, replayed: boolean,
): Promise<BatchResult> {
  const { port, delivery, items, requireCurrent } = attempt;
  if (!port.recordBatchReceipt) throw new Error("Marked-page delivery is unavailable.");
  requireCurrent?.();
  const asked = Boolean(attempt.includeScreenshot);
  if (batch.state === "accepted_by_bus") return finished(batch, replayed, items, asked);
  const outcome = await sendThrough(delivery, destination, { text: batch.messageBody, key: batch.idempotencyKey });
  let warning: string | undefined;
  // Even if the view retired while the provider was responding, the receipt
  // belongs to the already-dispatched batch, not to the current viewer.
  try {
    await port.recordBatchReceipt(batch.id, receiptFor(outcome));
  } catch {
    warning = "Lens could not store the receipt. Retry uses the original message.";
  }
  if (outcome.status !== "accepted") throw new Error(outcome.reason);
  return finished(batch, replayed, items, asked, warning);
}

async function findSavedReviewSnapshot(attempt: DeliveryAttempt, frozen: readonly ReviewSnapshotItem[]) {
  const { path, port, delivery, requireCurrent } = attempt;
  if (!port.prepareDeliveryBatch || !port.recordBatchReceipt) throw new Error("Marked-page delivery is unavailable.");
  const destination = frozen[0] && resolveReviewSnapshotRetryTarget(delivery, frozen[0]);
  if (!destination || frozen.some((item) => {
    const original = resolveReviewSnapshotRetryTarget(delivery, item);
    return !original || !sameRecipient(destination.recipient, original.recipient) || destination.linkId !== original.linkId;
  })) throw new Error("The original recipient is no longer available for retry.");
  requireCurrent?.();
  const response = await port.prepareDeliveryBatch({
    path, recipient: destination.recipient, recipientLabel: destination.label,
    members: frozen.map(({ mark, entry }) => ({
      entryRecipientId: entry.recipients[0].id, threadId: mark.thread.id, entryId: entry.id,
    })),
    messageBody: "", reviewSnapshot: { sha256: null }, replayOnly: true,
  });
  requireCurrent?.();
  const current = resolveReviewSnapshotRetryTarget(delivery, frozen[0]);
  if (!current || current.linkId !== destination.linkId || !sameRecipient(current.recipient, destination.recipient)) {
    throw new Error("The original recipient is no longer available for retry.");
  }
  return { batch: response.batch, resumable: Boolean(response.resumable), destination: current };
}

/** A frozen member is a lookup key for the original whole batch. No current
 * owner, screenshot, rendition, or new comment is needed to replay it. When a
 * prior attempt froze the audience for a marked batch and failed before batch
 * preparation persisted, an explicit ``resumePrepare`` callback may finish
 * preparing that exact frozen entry/recipient without duplicating the note. */
export async function retryReviewSnapshot(attempt: DeliveryAttempt & {
  resumePrepare?: (attach: boolean) => Promise<{ sha256: string | null; version: number }>;
}): Promise<BatchResult> {
  const frozen = attempt.items.filter(({ entry }) => entry.recipients.length > 0);
  if (!frozen.length) throw new Error("There is no saved marked send to retry.");
  const { batch, resumable, destination } = await findSavedReviewSnapshot(attempt, frozen);
  if (batch) return dispatchReviewSnapshot(attempt, batch, destination, true);
  if (!resumable || !attempt.resumePrepare) {
    throw new Error("There is no saved marked send for this note. Use the note’s own send controls.");
  }
  const attach = Boolean(attempt.includeScreenshot) && canAttachReviewSnapshot(destination);
  const prepared = await attempt.resumePrepare(attach);
  attempt.requireCurrent?.();
  if (attach && !prepared.sha256) throw new Error("Could not capture the marked document.");
  const current = resolveReviewSnapshotRetryTarget(attempt.delivery, frozen[0]);
  if (
    !current ||
    current.linkId !== destination.linkId ||
    !sameRecipient(current.recipient, destination.recipient) ||
    frozen.some((item) => {
      const original = resolveReviewSnapshotRetryTarget(attempt.delivery, item);
      return !original || !sameRecipient(current.recipient, original.recipient) || current.linkId !== original.linkId;
    })
  ) {
    throw new Error("The original recipient is no longer available for retry.");
  }
  const response = await attempt.port.prepareDeliveryBatch!({
    path: attempt.path,
    recipient: current.recipient,
    recipientLabel: current.label,
    members: frozen.map(({ mark, entry }) => ({
      entryRecipientId: entry.recipients[0].id,
      threadId: mark.thread.id,
      entryId: entry.id,
    })),
    messageBody: "",
    reviewSnapshot: { sha256: prepared.sha256 },
  });
  attempt.requireCurrent?.();
  if (!response.batch) throw new Error("Lens could not prepare this marked-page message.");
  return dispatchReviewSnapshot(attempt, response.batch, current, response.replayed);
}

/** The host owns dispatch identity and the persisted message. Renderer work
 * (pixels and saved document witness) happens only for a new send, not Retry. */
export async function sendReviewSnapshot(attempt: DeliveryAttempt & {
  target: CommentDeliveryTarget;
  prepare: (attach: boolean) => Promise<{ sha256: string | null; version: number }>;
  prepareEntry: (item: ReviewSnapshotItem, version: number) => Promise<CommentEntry>;
  /** An existing stored note must keep the caller's pre-capture audience. */
  audienceProof?: ReadonlyMap<string, ReviewMarkAudienceProof>;
  /** Explicit @mention on a standalone PDF/HTML review (no stored file owner needed). */
  directWithoutOwner?: boolean;
  /** Explicit @mention on a single comment (allows mentioning another linked agent on an existing thread). */
  mentionTriggered?: boolean;
}): Promise<BatchResult> {
  const {
    path, items, port, target, prepare, prepareEntry, audienceProof,
    requireCurrent, directWithoutOwner, mentionTriggered,
  } = attempt;
  const prepareBatch = port.prepareDeliveryBatch;
  if (!prepareBatch || !port.recordBatchReceipt) throw new Error("Marked-page delivery is unavailable.");
  if (!items.length) throw new Error("No unsent comments are visible on the document.");
  requireCurrent?.();

  const frozen = items.filter(({ entry }) => entry.recipients.length);
  if (frozen.length) {
    const { batch, destination } = await findSavedReviewSnapshot(attempt, frozen);
    if (batch) return dispatchReviewSnapshot(attempt, batch, destination, true);
    // An earlier failure may have left a fresh admission without a dispatch
    // claim. The backend still refuses any entry owned by a different key.
    if (!sameRecipient(target.recipient, destination.recipient) || target.linkId !== destination.linkId) {
      throw new Error("Choose the original recipient to retry these comments.");
    }
  }

  // Make room for one frozen reference and the per-note history commands.
  if (items.length > 16 || items.reduce((n, { entry }) => n + entry.body.length + 950, 0) + path.length > 19_000) {
    throw new Error("Too many comments to send at once. Show fewer marked pages and try again.");
  }
  const attach = Boolean(attempt.includeScreenshot) && canAttachReviewSnapshot(target);
  // Seal project membership before the first compositor await. Never sample a
  // post-capture tombstone as permission to register a removed audience again.
  const proofs = new Map<string, ReviewMarkAudienceProof>();
  if (!target.direct) {
    for (const { mark } of items) {
      const id = mark.thread.id;
      if (proofs.has(id)) continue;
      const supplied = audienceProof?.get(id);
      const known = supplied ?? reviewMarkAudienceProof(await readReviewMarkRecipients(port, id), target);
      requireCurrent?.();
      if (!mentionTriggered && (known.membership.active.length > 1 || (known.membership.active.length === 1 && !known.recipientId))) {
        throw new Error(`Comment ${mark.number} belongs to another recipient.`);
      }
      proofs.set(id, known);
    }
  }
  const prepared = await prepare(attach);
  requireCurrent?.();
  if (attach && !prepared.sha256) throw new Error("Could not capture the marked document.");

  const members: CommentDeliveryBatchMemberInputView[] = [];
  const expectedLinks = [{ linkId: target.linkId, recipient: target.recipient }];
  const admittedMembership = new Map<string, ReviewMarkAudienceProof["membership"]>();
  for (const item of items) {
    const entry = item.entry.recipients.length ? item.entry : await prepareEntry(item, prepared.version);
    requireCurrent?.();
    if (entry.id !== item.entry.id) {
      throw new Error("A selected comment changed before sending. Review the marks and try again.");
    }
    let admitted;
    if (target.direct) {
      admitted = await port.admitForDelivery(
        entry.id,
        [],
        directWithoutOwner
          ? { directRecipient: { endpoint: target.direct, label: target.label }, forBatch: true }
          : { fileOwner: target.direct, forBatch: true },
      );
    } else {
      const known = proofs.get(item.mark.thread.id)!;
      const recipientId = known.recipientId ?? (await port.addRecipient(item.mark.thread.id, target.recipient, {
        expectedLinks, expectedMembership: known.membership,
      })).id;
      requireCurrent?.();
      const expectedMembership = {
        active: [...new Set([...known.membership.active, recipientId])],
        removed: known.membership.removed,
      };
      admitted = await port.admitForDelivery(entry.id, [{ threadRecipientId: recipientId, label: target.label }], {
        forBatch: true, expectedLinks, expectedMembership,
      });
      admittedMembership.set(item.mark.thread.id, expectedMembership);
    }
    requireCurrent?.();
    const recipient = admitted.recipients[0];
    if (admitted.recipients.length !== 1 || !recipient || !sameRecipient(recipient.recipient, target.recipient)) {
      throw new Error("The admitted recipient differs from the selected owner.");
    }
    members.push({ entryRecipientId: recipient.snapshotId, threadId: item.mark.thread.id, entryId: entry.id });
  }
  const response = await prepareBatch.call(port, {
    path, recipient: target.recipient, recipientLabel: target.label, members, messageBody: "",
    // Asked for but not attached (an owner off this machine): the host says so.
    reviewSnapshot: { sha256: prepared.sha256, ...(attempt.includeScreenshot && !prepared.sha256 ? { requested: true } : {}) },
  });
  requireCurrent?.();
  if (!response.batch) throw new Error("Lens could not prepare this marked-page message.");
  const sameIds = (seen: readonly string[] | null, expected: readonly string[] | null) =>
    seen === null || expected === null ? seen === expected :
      seen.length === expected.length && expected.every((id) => seen.includes(id));
  if (!response.replayed) {
    for (const [id, expected] of admittedMembership) {
      const current = reviewMarkAudienceProof(await readReviewMarkRecipients(port, id), target).membership;
      requireCurrent?.();
      if (!sameIds(current.active, expected.active) || !sameIds(current.removed, expected.removed)) {
        throw new Error("This note’s recipient changed before sending. Nothing was sent.");
      }
    }
  }
  return dispatchReviewSnapshot(attempt, response.batch, target, response.replayed);
}
