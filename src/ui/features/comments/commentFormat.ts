import type {
  CommentDeliveryView,
  CommentRange,
  CommentSubjectInput,
} from "@/ports/comments/CommentsPort";

// Every visible, accessible or tooltip string of the panel's provenance and
// read-only states, one constant each, so wording is a one-line change.

/** The quiet marker for a user comment with no recorded receipt. */
export const NOT_SENT_MARKER = "not sent";
export const NOT_SENT_TOOLTIP = "Saved here. Not sent to an agent yet.";

/** Accessible name and tooltip of the verified relay icon. */
export const RELAY_PROVENANCE_LABEL = "Sent by the agent over Nexus";
export const SCRIPT_PROVENANCE_LABEL = "Posted with the comment thread reply script";

/** Tooltip and popover title of the local reply command icon. */
export const REPLY_DOOR_TOOLTIP = "Answered with the Lens reply command";

/**
 * The popover note of a reply accepted by the local reply command: honest
 * about possession of the reply key and local-user access, never claiming
 * which process or agent wrote it. Shown only when its icon is activated.
 */
export const REPLY_DOOR_PROVENANCE_NOTE =
  "Accepted from a local reply command that held this comment's reply key, run under your user account in this Lens profile. Lens cannot verify which process or agent wrote it.";

/** Accessible name, tooltip and popover title of the unrecognised-source icon. */
export const UNRECOGNISED_SOURCE_TEXT = "Unrecognised source";

/** The name shown for an unrecognised row (its stored label never is). */
export const UNKNOWN_AUTHOR_NAME = "Unknown";

/** The compact banner while this profile's comment store is refused. */
export const STORE_READ_ONLY_TEXT = "Comments are read-only";

/**
 * PROVISIONAL copy (a new short string; the product owner may reword it).
 * Accessible name and tooltip of the banner's info button.
 */
export const STORE_DETAILS_LABEL = "Why comments are read-only";

/**
 * The full explanation of a refused comment store, announced with the
 * banner and shown in its info popover with the backend's reason. It does
 * not say "nothing was changed": a write already out may have committed.
 */
export const STORE_UNAVAILABLE_TEXT =
  "Comments are unavailable in this Lens profile right now. The comment store could not be opened safely, so comments are read-only. Other features keep working.";

/** Accessible name and tooltip of the lock on a draft kept, not sendable, while the store is refused. */
export const KEPT_DRAFT_LABEL = "Unsent text, kept while comments are unavailable";

/** The composer's action that saves without sending. */
export const SAVE_ONLY_OPTION = "Save only";

/** While the provider has the message and has not answered. */
export function sendingWords(label: string): string {
  return `Sending to ${label}…`;
}

/** It was kept to be sent, and Nexus has not confirmed it yet. Lens finds out by itself. */
export function waitingWords(label: string): string {
  return `On its way to ${label}. Lens is asking Nexus.`;
}

export type DeliveryFormatOptions = {
  deliveryStates?: boolean;
  recipientBusy?: boolean;
};

/**
 * One delivery record, in words: the recipient, the receipt's own words, then
 * the bus message id for an accepted or delivered receipt. Diagnostics live in Details.
 */
export function deliveryLine(
  recipient: CommentDeliveryView,
  displayLabel: string,
  options?: DeliveryFormatOptions,
): string {
  const words = `${displayLabel}: ${deliveryWords(recipient.state, options)}`;
  if (recipient.state === "accepted_by_bus" || recipient.state === "delivered") {
    return recipient.messageId ? `${words} · ${recipient.messageId}` : words;
  }
  return words;
}

/** Accessible name of the local reply command icon: the full phrase. */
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
 * Words for one recorded receipt. When `deliveryStates` is off (default), both
 * `accepted_by_bus` and `delivered` render as "Sent". When `deliveryStates` is
 * on, they distinguish "Taken by Nexus", "Waiting because the agent is busy",
 * and "With agent". An unknown or unrecognised state is never worded as sent.
 */
export function deliveryWords(
  state: CommentDeliveryView["state"],
  options?: DeliveryFormatOptions,
): string {
  const deliveryStates = options?.deliveryStates === true;
  switch (state) {
    case "accepted_by_bus":
      if (!deliveryStates) return "Sent";
      return options?.recipientBusy ? "Waiting because the agent is busy" : "Taken by Nexus";
    case "delivered":
      return deliveryStates ? "With agent" : "Sent";
    case "failed":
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

import { formatRelativeTime } from "@/ui/design/utils/relativeTime";

const MIN_VALID_COMMENT_TIME_MS = Date.UTC(2000, 0, 1);

export function formatCommentRelativeTime(ms: number, now?: number): string {
  if (!Number.isFinite(ms) || ms < MIN_VALID_COMMENT_TIME_MS) return "";
  return formatRelativeTime(ms, { now, treatZeroAsMissing: true });
}

export function fullTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < MIN_VALID_COMMENT_TIME_MS) return "";
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

export function isoTime(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms < MIN_VALID_COMMENT_TIME_MS) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function subjectNoun(subject: CommentSubjectInput): string {
  return subject.kind === "task" ? "task" : subject.kind === "decision" ? "decision" : subject.kind === "element" ? "page" : "file range";
}

export function unavailableText(subject: CommentSubjectInput): string {
  if (subject.kind === "task") return "This task is no longer available. Its comments are read-only.";
  if (subject.kind === "decision") return "This decision is no longer available. Its comments are read-only.";
  if (subject.kind === "element") return "This is no longer available. Its comments are read-only.";
  return subject.kind === "file"
    ? "This file's comments are read-only right now."
    : "This file range is not available. Its comments are read-only.";
}
