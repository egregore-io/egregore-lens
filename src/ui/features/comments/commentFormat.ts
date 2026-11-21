import type {
  CommentDeliveryView,
  CommentRange,
  CommentSubjectInput,
} from "@/ports/comments/CommentsPort";

/** The quiet marker for a user comment with no recorded receipt. */
export const NOT_SENT_MARKER = "Saved here. Not sent to an agent yet.";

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
