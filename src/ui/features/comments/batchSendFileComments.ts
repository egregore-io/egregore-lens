// Batch delivery for unsent file-reader comments (T-660).
//
// Pre-validates message bounds before admitting, prepares exact membership
// using full recipient context (including removed tombstones), admits each
// unsent user comment under C39/C40 preconditions, ratifies ONE immutable
// durable batch attempt (bounded C35/Nexus idempotency key <= 128 chars),
// delivers ONE combined Nexus notification to the file owner, and atomically
// records the receipt across every batch member via comments.batch_record_receipt.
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

export const COMMENT_BATCH_MESSAGE_MAX = 20_000;
const C35_IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
// Safe upper-bound per-item envelope overhead accounting for absolute file
// location (`at`), long install/data paths in `python3 -I .../lens_thread.py
// --home ...` reply and history commands, and JSON envelope framing
// (lens_thread.py:68-103) so near-limit batches refuse before freezing any C39
// recipient or admission.
const SINGLE_ENVELOPE_SAFE_OVERHEAD = 1050;
const BATCH_ITEM_SAFE_OVERHEAD = 950;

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

export type PartitionedFileComments = {
  /** Fresh drafts with no prior admission/claim: eligible for a new batch send. */
  freshItems: UnsentFileComment[];
  /** Already-frozen 1-recipient entries for this exact owner (either an existing batch or an individual claim). */
  frozenSameOwner: UnsentFileComment[];
  /** Already-frozen entries targeting another agent or multi-recipient set. */
  mismatchedItems: UnsentFileComment[];
  /** Subset of `mismatchedItems` confirmed `failed` (never accepted or unknown): safe to clear/retarget. */
  retargetableMismatched: UnsentFileComment[];
};

/**
 * Partition unsent file comments by dispatch ownership before any admission or
 * batch send so individually-claimed retries never mix with fresh drafts under
 * a new combined key and the file bar displays exact action counts.
 */
export function partitionUnsentFileComments(
  items: readonly UnsentFileComment[],
  target: CommentDeliveryTarget | null,
): PartitionedFileComments {
  const freshItems: UnsentFileComment[] = [];
  const frozenSameOwner: UnsentFileComment[] = [];
  const mismatchedItems: UnsentFileComment[] = [];
  const retargetableMismatched: UnsentFileComment[] = [];
  for (const item of items) {
    const { entry } = item;
    if (entry.delivery.length === 0) {
      freshItems.push(item);
      continue;
    }
    const frozen = entry.delivery[0];
    if (frozen.state === "accepted_by_bus") continue;
    const matchesTarget =
      Boolean(target) &&
      entry.delivery.length === 1 &&
      Boolean(frozen.threadRecipientId) &&
      Boolean(frozen.recipient) &&
      sameRecipient(frozen.recipient!, target!.recipient);
    if (matchesTarget) {
      frozenSameOwner.push(item);
    } else {
      mismatchedItems.push(item);
      if (
        entry.delivery.length > 0 &&
        entry.delivery.every((row) => row.state === "failed")
      ) {
        retargetableMismatched.push(item);
      }
    }
  }
  return { freshItems, frozenSameOwner, mismatchedItems, retargetableMismatched };
}

/** Fallback unsent projection from margin marks when `port.listFileUnsent` is unavailable. */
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

/**
 * Pure synchronous SHA-256 hex digest (UTF-8) matching Python `hashlib.sha256`
 * so client and backend derive the exact same bounded batch idempotency key.
 */
function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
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

/**
 * Deterministic C35/Nexus-compliant idempotency key (`^[A-Za-z0-9._:-]{1,128}$`).
 * Single-item batches reuse `lens-comment:<snapshotId>` when valid; multi-item
 * batches hash sorted snapshot IDs with SHA-256 (`lens-comment-batch:<64hex>`).
 */
export function batchIdempotencyKey(items: readonly Pick<AdmittedBatchItem, "snapshotId">[]): string {
  const ids = items.map((item) => item.snapshotId).sort();
  if (ids.length === 1) {
    const candidate = `lens-comment:${ids[0]}`;
    if (C35_IDEMPOTENCY_KEY.test(candidate)) return candidate;
  }
  return `lens-comment-batch:${sha256Hex(ids.join("\n"))}`;
}

/** Pre-admission size upper bound so near-limit batches refuse before freezing any C39 admission. */
export function estimateBatchMessageLength(
  path: string,
  items: readonly UnsentFileComment[],
): number {
  if (items.length === 0) return 0;
  if (items.length === 1) {
    return JSON.stringify(items[0].entry.body).length + path.length + SINGLE_ENVELOPE_SAFE_OVERHEAD;
  }
  let total = `${items.length} file comments on ${path} (reply per thread):\n\n`.length;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    total += `${i + 1}. ${item.thread.alias} (${path})\n`.length + item.entry.body.length + BATCH_ITEM_SAFE_OVERHEAD;
  }
  return total;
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
  if (
    typeof port.prepareDeliveryBatch !== "function" ||
    typeof port.recordBatchReceipt !== "function"
  ) {
    return {
      status: "refused",
      sentCount: 0,
      admittedCount: 0,
      error: "Batch comment delivery is not available on this runtime.",
      skippedMismatchedAliases: [],
    };
  }

  const dispatchBatch = async (
    batch: NonNullable<Awaited<ReturnType<NonNullable<DeliveringCommentsPort["prepareDeliveryBatch"]>>>["batch"]>,
    skippedMismatchedAliases: string[],
  ): Promise<FileBatchSendResult> => {
    // If this durable batch was already accepted by the bus, never issue a second send.
    if (batch.state === "accepted_by_bus") {
      return {
        status: "accepted",
        sentCount: batch.members.length,
        admittedCount: batch.members.length,
        error: null,
        skippedMismatchedAliases,
      };
    }

    const outcome = await sendThrough(delivery, target, {
      text: batch.messageBody,
      key: batch.idempotencyKey,
    });
    const receipt = receiptFor(outcome);
    let receiptError: string | null = null;

    try {
      await port.recordBatchReceipt!(batch.id, receipt);
    } catch (error) {
      receiptError = error instanceof Error ? error.message : String(error);
    }

    if (outcome.status !== "accepted") {
      return {
        status: outcome.status,
        sentCount: 0,
        admittedCount: batch.members.length,
        error: outcome.reason,
        skippedMismatchedAliases,
      };
    }
    return {
      status: "accepted",
      sentCount: batch.members.length,
      admittedCount: batch.members.length,
      error: receiptError ? `Sent, but receipt recording failed: ${receiptError}` : null,
      skippedMismatchedAliases,
    };
  };

  // 1) Partition by dispatch ownership BEFORE any admission or batch call.
  // Replay any existing durable batch for already-frozen members FIRST,
  // bypassing standalone `entry_admit` (which rightly refuses batch-owned
  // snapshots). If no existing batch owns those frozen members, they are
  // individually claimed — never bundle them with fresh drafts under a new
  // combined key; let independent fresh drafts send cleanly while keeping the
  // standalone-claim fence intact.
  const { freshItems, frozenSameOwner, mismatchedItems } = partitionUnsentFileComments(
    items,
    target,
  );
  const skippedMismatchedAliases: string[] = mismatchedItems.map((item) => item.thread.alias);
  const frozenMembers = frozenSameOwner.flatMap(({ thread, entry }) => {
    const snapshotId = entry.delivery[0]?.snapshotId;
    return snapshotId ? [{ entryRecipientId: snapshotId, threadId: thread.id, entryId: entry.id }] : [];
  });

  if (frozenMembers.length > 0) {
    const existing = await port.prepareDeliveryBatch({
      path,
      recipient: target.recipient,
      recipientLabel: target.label,
      messageBody: "",
      members: frozenMembers,
      replayOnly: true,
    });
    if (existing.replayed && existing.batch) {
      return dispatchBatch(existing.batch, skippedMismatchedAliases);
    }
  }

  let eligibleItems: UnsentFileComment[];
  if (freshItems.length > 0) {
    // Preserve the standalone-claim fence: keep individually claimed items out
    // of the new batch so unrelated fresh drafts can still send cleanly.
    for (const item of frozenSameOwner) {
      skippedMismatchedAliases.push(item.thread.alias);
    }
    eligibleItems = freshItems;
  } else if (frozenSameOwner.length === 1) {
    // One standalone-claimed item alone reuses its exact standalone key.
    eligibleItems = frozenSameOwner;
  } else if (frozenSameOwner.length > 1) {
    return {
      status: "refused",
      sentCount: 0,
      admittedCount: 0,
      error: `${frozenSameOwner.map((item) => item.thread.alias).join(", ")} already started sending individually. Retry each from its thread.`,
      skippedMismatchedAliases: [
        ...skippedMismatchedAliases,
        ...frozenSameOwner.map((item) => item.thread.alias),
      ],
    };
  } else {
    eligibleItems = [];
  }

  if (!eligibleItems.length) {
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

  // 2) Validate bounds BEFORE calling addRecipient or admitForDelivery so an
  // oversized batch never freezes orphaned C39 admissions.
  if (estimateBatchMessageLength(path, eligibleItems) > COMMENT_BATCH_MESSAGE_MAX) {
    return {
      status: "refused",
      sentCount: 0,
      admittedCount: 0,
      error: `Batch exceeds the ${COMMENT_BATCH_MESSAGE_MAX.toLocaleString()}-character send limit. Send fewer comments at a time or send individually.`,
      skippedMismatchedAliases,
    };
  }

  const expectedLinks = [{ linkId: target.linkId, recipient: target.recipient }];
  const admitted: AdmittedBatchItem[] = [];

  for (const { thread, entry } of eligibleItems) {
    let admission;
    if (target.direct) {
      const expectedCas = delivery.expectedFileOwner;
      admission = await port.admitForDelivery(entry.id, [], {
        forBatch: true,
        fileOwner: target.direct,
        ...(expectedCas
          ? {
              expectedFileOwner: expectedCas.endpoint,
              expectedFileOwnerLabel: expectedCas.label,
            }
          : {}),
      });
    } else {
      let rowId: string;
      let label = target.label;
      let expectedMembership: CommentExpectedMembershipView | undefined;

      if (entry.delivery.length > 0) {
        const frozen = entry.delivery[0];
        rowId = frozen.threadRecipientId!;
        label = frozen.recipientLabel || target.label;
      } else {
        // Use full recipient context (active + removed tombstones) matching C40 individual Send.
        const rows =
          typeof port.listRecipientContext === "function"
            ? (await port.listRecipientContext(thread.id)).recipients
            : await port.listRecipients(thread.id);
        const active = rows.filter((row) => !row.removed);
        const removed =
          typeof port.listRecipientContext === "function"
            ? rows.filter((row) => row.removed).map((row) => row.id)
            : null;
        const existing = active.find((row) => sameRecipient(row, target.recipient));
        const beforeMembership: CommentExpectedMembershipView = {
          active: active.map((row) => row.id),
          removed,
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
          removed,
        };
      }

      admission = await port.admitForDelivery(
        entry.id,
        [{ threadRecipientId: rowId, label }],
        {
          expectedLinks,
          ...(expectedMembership ? { expectedMembership } : {}),
          forBatch: true,
        },
      );
    }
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
  if (text.length > COMMENT_BATCH_MESSAGE_MAX) {
    return {
      status: "refused",
      sentCount: 0,
      admittedCount: admitted.length,
      error: `Batch exceeds the ${COMMENT_BATCH_MESSAGE_MAX.toLocaleString()}-character send limit. Send fewer comments at a time or send individually.`,
      skippedMismatchedAliases,
    };
  }

  // Ratify or replay ONE immutable durable batch attempt in the comment store.
  const prepared = await port.prepareDeliveryBatch({
    path,
    recipient: target.recipient,
    recipientLabel: target.label,
    messageBody: text,
    members: admitted.map((item) => ({
      entryRecipientId: item.snapshotId,
      threadId: item.threadId,
      entryId: item.entryId,
    })),
  });
  if (!prepared.batch) {
    return {
      status: "refused",
      sentCount: 0,
      admittedCount: admitted.length,
      error: "Batch delivery could not be prepared.",
      skippedMismatchedAliases,
    };
  }
  return dispatchBatch(prepared.batch, skippedMismatchedAliases);
}
