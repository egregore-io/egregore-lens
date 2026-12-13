// Composer drafts belong to the user (C40 rule 8, after the C38 detail-editor
// rule). A new comment has no stored value to follow, so nothing but the
// user's typing and the outcome of the user's own Send ever changes a draft:
// refreshes, change events and thread list changes never touch it. Drafts are
// keyed by subject and thread, so text typed in one thread or subject never
// shows in another.

export type CommentVoiceContext = NonNullable<import("@/ports/chat/ChatPort").ChatInput["voiceContext"]>;
export type CommentDrafts = Readonly<Record<string, string | { text: string; voiceContext: CommentVoiceContext }>>;

export const NO_DRAFTS: CommentDrafts = Object.freeze({});

/** The draft of one thread of one subject, or of a new thread (`threadId` null). */
export function commentDraftKey(subjectIdentity: string, threadId: string | null): string {
  return `${subjectIdentity}\u0000${threadId ?? "new"}`;
}

export function readCommentDraft(drafts: CommentDrafts, key: string): string {
  const draft = drafts[key];
  return typeof draft === "string" ? draft : draft?.text ?? "";
}

export function editCommentDraft(
  drafts: CommentDrafts,
  key: string,
  text: string,
  voiceContext?: CommentVoiceContext,
): CommentDrafts {
  if (!voiceContext && drafts[key] === text) return drafts;
  if (!text) return withoutKey(drafts, key);
  return { ...drafts, [key]: voiceContext ? { text, voiceContext } : text };
}

/**
 * The outcome of a Send of `sentBody` from the draft at `key`.
 *
 * - Saved: the draft is cleared only if it still holds exactly the text that
 *   was sent. Text typed while the append was in flight is a new edit and is
 *   kept.
 * - Failed: the draft is kept as it is.
 * - `movedTo`: a new thread was opened but its first comment was not saved;
 *   the text moves to that thread's draft (unless it already has one) so the
 *   user can send it there.
 */
export function settleCommentDraft(
  drafts: CommentDrafts,
  key: string,
  sentBody: string,
  outcome: "saved" | "failed",
  movedTo?: string,
): CommentDrafts {
  const current = readCommentDraft(drafts, key);
  if (outcome === "saved") {
    return current === sentBody ? withoutKey(drafts, key) : drafts;
  }
  if (!movedTo || movedTo === key || !current) return drafts;
  if (readCommentDraft(drafts, movedTo)) return drafts;
  return { ...withoutKey(drafts, key), [movedTo]: drafts[key]! };
}

function withoutKey(drafts: CommentDrafts, key: string): CommentDrafts {
  if (!(key in drafts)) return drafts;
  const next = { ...drafts };
  delete next[key];
  return next;
}
