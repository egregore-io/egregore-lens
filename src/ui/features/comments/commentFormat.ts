import type {
  CommentDeliveryView,
  CommentRange,
  CommentSubjectInput,
} from "@/ports/comments/CommentsPort";

/** The quiet marker for a user comment with no recorded receipt. */
export const NOT_SENT_MARKER = "Saved here. Not sent to an agent yet.";

/**
 * PROVISIONAL copy (the product owner may reword it; this is the one place).
 * The provenance note of a reply accepted by the local reply command: honest
 * about possession of the reply key and local-user access, never claiming
 * which process or agent wrote it.
 */
export const REPLY_DOOR_PROVENANCE_NOTE =
  "Accepted from a local reply command that held this comment's reply key, run under your user account in this Lens profile. Lens cannot verify which process or agent wrote it.";

/**
 * PROVISIONAL copy (the product owner may reword it; this is the one place).
 * The panel while this profile's comment store is refused. It does not say
 * "nothing was changed": a write already out may have committed.
 */
export const STORE_UNAVAILABLE_TEXT =
  "Comments are unavailable in this Lens profile right now. The comment store could not be opened safely, so comments are read-only. Other features keep working.";

/** A comment whose stored provenance is not one Lens recognises. */
export const UNRECOGNISED_SOURCE_TEXT = "Unrecognised source";

/** Label of a draft kept, not sendable, while the comment store is refused. */
export const KEPT_DRAFT_LABEL = "Unsent text, kept while comments are unavailable";

/** The author line of a reply accepted by the local reply command. */
export function replyDoorAuthorText(label: string): string {
  return `Reply for ${label} via Lens reply command`;
}

/** Lines only: 1-based and inclusive, as the editor shows them. */
export function lineRangeLabel(range: CommentRange): string {
  const start = Math.max(1, Math.floor(range.startLine));
  const end = Math.max(start, Math.floor(range.endLine));
  return start === end ? `Line ${start}` : `Lines ${start}-${end}`;
}

/**
 * Words for one recorded receipt. Only `accepted_by_bus` is evidence that
 * anything left Lens, and it says exactly that; an unknown or unrecognised
 * state is never worded as sent.
 */
export function deliveryWords(state: CommentDeliveryView["state"]): string {
  switch (state) {
    case "accepted_by_bus":
      return "Accepted by the bus";
    case "failed":
      return "Not sent: failed";
    case "not_sent":
      return "Not sent";
    case "unknown":
      return "Delivery unknown";
    default:
      return "No receipt yet";
  }
}

export function hasRecordedReceipt(delivery: readonly CommentDeliveryView[]): boolean {
  return delivery.some((recipient) => recipient.state !== null);
}

export function fullTime(ms: number): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

export function isoTime(ms: number): string | undefined {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function subjectNoun(subject: CommentSubjectInput): string {
  return subject.kind === "task" ? "task" : "file range";
}

export function unavailableText(subject: CommentSubjectInput): string {
  return subject.kind === "task"
    ? "This task is no longer available. Its comments are read-only."
    : "This file range is not available. Its comments are read-only.";
}
