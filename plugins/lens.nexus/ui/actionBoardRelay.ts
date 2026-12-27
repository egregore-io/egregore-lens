// an Action Board comment the operator made, relayed to an agent as a
// Nexus DM. The DM body is the `message-thread` envelope agents act on; Lens
// reads it here, once, for both the sender's relay mark and every DM view
// that draws it as a comment card. Built on the registered `message-thread`
// command reader, so a body this does not accept stays as it is today.
import {
  discussionExtras,
  isDecisionDiscussion,
  isFileDiscussion,
  parseTaskDiscussion,
  type DiscussionExtras,
  type DiscussionMessage,
  type FileDiscussionMessage,
} from "./messageThread";

export const ACTION_BOARD_RELAY_SOURCE = "action-board";

export type ActionBoardComment = Readonly<DiscussionExtras & {
  subjectKind: "task" | "decision";
  /** `T-<n>` or `D-<n>`. */
  subjectRef: string;
  /** `TH-<m>`. */
  threadRef: string;
  /** `T-<n>/TH-<m>` or `D-<n>/TH-<m>`: the discussion reference. */
  discussionRef: string;
  /** The comment text (markdown). */
  content: string;
}>;

/** A comment someone made in Lens, on a board item or on a file, that reached an agent as a DM. */
export type RelayedComment = ActionBoardComment | FileDiscussionMessage;

/** Any relayed comment, or null when the body is an ordinary message. */
export function readRelayedComment(body: string): RelayedComment | null {
  const message = parseTaskDiscussion(body);
  return message && relayedCommentOf(message);
}

export function relayedCommentOf(message: DiscussionMessage): RelayedComment {
  return isFileDiscussion(message) ? message : actionBoardCommentOf(message)!;
}

/** An Action Board task or decision comment envelope, or null (bad JSON, another source, a file comment). */
export function readActionBoardComment(body: string): ActionBoardComment | null {
  const message = parseTaskDiscussion(body);
  return message ? actionBoardCommentOf(message) : null;
}

/** The same reading of an already parsed discussion message (a chat row's projection). */
export function actionBoardCommentOf(message: DiscussionMessage): ActionBoardComment | null {
  if (isFileDiscussion(message)) return null;
  const decision = isDecisionDiscussion(message);
  const subjectRef = decision ? message.decisionRef : message.taskRef;
  return {
    ...discussionExtras(message),
    subjectKind: decision ? "decision" : "task",
    subjectRef,
    threadRef: message.threadRef,
    discussionRef: `${subjectRef}/${message.threadRef}`,
    content: message.content,
  };
}

/** The other way: a comment's own reading, for what works with any discussion. */
export function discussionOfComment(comment: RelayedComment): DiscussionMessage {
  if ("fileKind" in comment) return comment;
  const { subjectKind, subjectRef, threadRef, content } = comment;
  return { ...(subjectKind === "decision" ? { decisionRef: subjectRef } : { taskRef: subjectRef }), threadRef, content, ...discussionExtras(comment) };
}

/** Nexus message metadata marking a DM as the Action Board relaying the operator's comment. */
export type ActionBoardRelayMetadata = Readonly<{
  relay: Readonly<{ source: typeof ACTION_BOARD_RELAY_SOURCE; thread: string; author: string }>;
}>;

/**
 * The relay mark for a DM body, or null when the body is not an Action Board
 * comment. The body itself is never changed: agents keep the same envelope.
 */
export function actionBoardRelayMetadata(
  body: string,
  author: () => string,
): ActionBoardRelayMetadata | null {
  const comment = readActionBoardComment(body);
  if (!comment) return null;
  // The author is read only for a comment: other DMs never consult it.
  const name = author().trim();
  if (!name) return null;
  return { relay: { source: ACTION_BOARD_RELAY_SOURCE, thread: comment.discussionRef, author: name } };
}
