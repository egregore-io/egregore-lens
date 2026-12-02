// Batch delivery for unsent file-reader comments (T-660).
//
// Admits each unsent user comment individually under C39/C40 preconditions
// (freezing its per-thread recipient snapshot), delivers ONE combined Nexus
// notification to the file owner, and records the returned receipt evidence on
// every admitted snapshot so replies land back on each comment's own thread.
import type {
  CommentDelivery,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentEntryView,
  CommentExpectedMembershipView,
  CommentThreadView,
  DeliveringCommentsPort,
} from "@/ports/comments/CommentsPort";
import type { FileCommentMark } from "./useFileComments";
import { receiptFor, sameRecipient, sendThrough } from "./useCommentThreads";

export type UnsentFileComment = {
  thread: CommentThreadView;
  entry: CommentEntryView;
};

export type AdmittedBatchItem = {
  threadId: string;
  threadAlias: string;
  entryId: string;
  snapshotId: string;
  message: string;
  body: string;
  at: string | null;
  replyCommand: string | null;
  historyCommand: string | null;
};

export type FileBatchSendResult = {
  status: "accepted" | "refused" | "unknown" | "empty";
  sentCount: number;
  admittedCount: number;
  error: string | null;
  skippedMismatchedAliases: string[];
};

/** Open file threads whose latest comment is a local user comment not yet accepted by the bus. */
export function unsentFileComments(marks: readonly FileCommentMark[]): UnsentFileComment[] {
  const pending: UnsentFileComment[] = [];
  for (const mark of marks) {
    if (mark.thread.state !== "open" || !mark.latest) continue;
    if (mark.latest.provenance !== "local") continue;
    const accepted = mark.latest.delivery.some((row) => row.state === "accepted_by_bus");
    if (accepted) continue;
    pending.push({ thread: mark.thread, entry: mark.latest });
  }
  return pending.sort(
    (left, right) =>
      left.entry.createdAt - right.entry.createdAt ||
      left.thread.alias.localeCompare(right.thread.alias),
  );
}

function parseEnvelopeFields(message: string): {
  at: string | null;
  replyCommand: string | null;
  historyCommand: string | null;
} {
  try {
    const parsed = JSON.parse(message) as {
      payload?: { at?: unknown; reply?: unknown; history?: unknown };
    };
    const payload = parsed?.payload;
    return {
      at: typeof payload?.at === "string" ? payload.at : null,
      replyCommand: typeof payload?.reply === "string" ? payload.reply : null,
      historyCommand: typeof payload?.history === "string" ? payload.history : null,
    };
  } catch {
    return { at: null, replyCommand: null, historyCommand: null };
  }
}

/**
 * Formats one Nexus batch notification carrying all admitted comments for one
 * file. Replies still address each comment's own thread via its `reply` command.
 */
export function formatBatchCommentMessage(
  path: string,
  items: readonly AdmittedBatchItem[],
): string {
  if (items.length === 1) return items[0].message;
  const lines: string[] = [
    `${items.length} file comments on ${path} (reply per thread):`,
    "",
  ];
  items.forEach((item, index) => {
    const location = item.at ? ` (${item.at})` : "";
    lines.push(`${index + 1}. ${item.threadAlias}${location}`);
    lines.push(item.body);
    if (item.replyCommand) lines.push(`Reply: ${item.replyCommand}`);
    if (item.historyCommand) lines.push(`History: ${item.historyCommand}`);
    lines.push("");
  });
  return lines.join("\n").trimEnd();
}

export function batchIdempotencyKey(items: readonly AdmittedBatchItem[]): string {
  if (items.length === 1) return `lens-comment:${items[0].snapshotId}`;
  const ids = items.map((item) => item.snapshotId).sort();
  return `lens-comment-batch:${ids.join(",")}`;
}

export async function sendFileCommentsBatch({
  path,
  items,
  port,
  delivery,
  target,
}: {
  path: string;
  items: readonly UnsentFileComment[];
  port: DeliveringCommentsPort;
  delivery: CommentDelivery;
  target: CommentDeliveryTarget;
}): Promise<FileBatchSendResult> {
  if (!items.length) {
    return {
      status: "empty",
      sentCount: 0,
      admittedCount: 0,
      error: null,
      skippedMismatchedAliases: [],
    };
  }
  const expectedLinks = [{ linkId: target.linkId, recipient: target.recipient }];
  const admitted: AdmittedBatchItem[] = [];
  const skippedMismatchedAliases: string[] = [];

  for (const { thread, entry } of items) {
    let rowId: string;
    let label = target.label;
    let expectedMembership: CommentExpectedMembershipView | undefined;

    if (entry.delivery.length > 0) {
      const frozen = entry.delivery[0];
      const matchesTarget =
        entry.delivery.length === 1 &&
        Boolean(frozen.threadRecipientId) &&
        Boolean(frozen.recipient) &&
        sameRecipient(frozen.recipient!, target.recipient);
      if (!matchesTarget) {
        skippedMismatchedAliases.push(thread.alias);
        continue;
      }
      rowId = frozen.threadRecipientId!;
      label = frozen.recipientLabel || target.label;
    } else {
      const rows = await port.listRecipients(thread.id);
      const active = rows.filter((row) => !row.removed);
      const existing = active.find((row) => sameRecipient(row, target.recipient));
      const beforeMembership: CommentExpectedMembershipView = {
        active: active.map((row) => row.id),
        removed: rows.filter((row) => row.removed).map((row) => row.id),
      };
      rowId =
        existing?.id ??
        (
          await port.addRecipient(thread.id, target.recipient, {
            expectedLinks,
            expectedMembership: beforeMembership,
          })
        ).id;
      expectedMembership = {
        active: [...new Set([...beforeMembership.active, rowId])],
        removed: beforeMembership.removed,
      };
    }

    const admission = await port.admitForDelivery(
      entry.id,
      [{ threadRecipientId: rowId, label }],
      {
        expectedLinks,
        ...(expectedMembership ? { expectedMembership } : {}),
      },
    );
    const recipient = admission.recipients[0];
    if (
      admission.recipients.length !== 1 ||
      !sameRecipient(recipient.recipient, target.recipient)
    ) {
      skippedMismatchedAliases.push(thread.alias);
      continue;
    }
    if (recipient.deliveryState === "accepted_by_bus") continue;

    const envelope = parseEnvelopeFields(recipient.message);
    admitted.push({
      threadId: thread.id,
      threadAlias: thread.alias,
      entryId: entry.id,
      snapshotId: recipient.snapshotId,
      message: recipient.message,
      body: entry.body,
      at: envelope.at,
      replyCommand: envelope.replyCommand,
      historyCommand: envelope.historyCommand,
    });
  }

  if (!admitted.length) {
    const error = skippedMismatchedAliases.length
      ? `${skippedMismatchedAliases.join(", ")} already started sending to another agent. Retry from that thread.`
      : null;
    return {
      status: error ? "refused" : "empty",
      sentCount: 0,
      admittedCount: 0,
      error,
      skippedMismatchedAliases,
    };
  }

  const text = formatBatchCommentMessage(path, admitted);
  const key = batchIdempotencyKey(admitted);
  const outcome = await sendThrough(delivery, target, { text, key });
  const receipt = receiptFor(outcome);
  const receiptErrors: string[] = [];

  for (const item of admitted) {
    try {
      await port.recordReceipt(item.snapshotId, receipt);
    } catch (error) {
      receiptErrors.push(error instanceof Error ? error.message : String(error));
    }
  }

  if (outcome.status !== "accepted") {
    return {
      status: outcome.status,
      sentCount: 0,
      admittedCount: admitted.length,
      error: outcome.reason,
      skippedMismatchedAliases,
    };
  }
  return {
    status: "accepted",
    sentCount: admitted.length,
    admittedCount: admitted.length,
    error: receiptErrors.length ? `Sent, but receipt recording failed: ${receiptErrors[0]}` : null,
    skippedMismatchedAliases,
  };
}
