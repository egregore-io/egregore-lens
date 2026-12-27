// Composer drafts belong to the user (C40 rule 8, after the C38 detail-editor
// rule). A new comment has no stored value to follow, so nothing but the
// user's typing and the outcome of the user's own Send ever changes a draft:
// refreshes, change events and thread list changes never touch it. Drafts are
// keyed by subject and thread, so text typed in one thread or subject never
// shows in another.

import type { AttachmentRef } from "@/ports/attachments/AttachmentStore";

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

/** The links to files that belong to each draft, kept beside its text under the same key. */
export type CommentDraftFiles = Readonly<Record<string, readonly AttachmentRef[]>>;

export const NO_FILES: CommentDraftFiles = Object.freeze({});
const NONE: readonly AttachmentRef[] = Object.freeze([]);

export function readDraftFiles(files: CommentDraftFiles, key: string): readonly AttachmentRef[] {
  return files[key] ?? NONE;
}

export function writeDraftFiles(files: CommentDraftFiles, key: string, items: readonly AttachmentRef[]): CommentDraftFiles {
  if (items.length) return { ...files, [key]: items };
  if (!(key in files)) return files;
  const { [key]: _gone, ...rest } = files;
  return rest;
}

/** The outcome of a Send for the files of a draft, by the same rules as its text: what was added meanwhile stays. */
export function settleDraftFiles(
  files: CommentDraftFiles, key: string, sent: readonly AttachmentRef[], outcome: "saved" | "failed", movedTo?: string,
): CommentDraftFiles {
  const current = readDraftFiles(files, key);
  if (outcome === "saved") {
    const ids = new Set(sent.map(({ id }) => id));
    return current.some(({ id }) => ids.has(id)) ? writeDraftFiles(files, key, current.filter(({ id }) => !ids.has(id))) : files;
  }
  if (!movedTo || movedTo === key || !current.length) return files;
  return writeDraftFiles(writeDraftFiles(files, key, NONE), movedTo, [...readDraftFiles(files, movedTo), ...current]);
}

/** The same files in the same order: a retry is the same comment only then. */
export const sameFiles = (one: readonly AttachmentRef[] | undefined, other: readonly AttachmentRef[] | undefined) =>
  (one ?? NONE).length === (other ?? NONE).length && (one ?? NONE).every(({ id }, index) => id === other![index]!.id);

/** A comment or a draft in words where only words fit: its text, else the names of its files. */
export function inWords(text: string, files: readonly { name: string }[] | undefined): string {
  return text.trim() ? text : (files ?? []).map(({ name }) => name).join(", ");
}

function withoutKey(drafts: CommentDrafts, key: string): CommentDrafts {
  if (!(key in drafts)) return drafts;
  const next = { ...drafts };
  delete next[key];
  return next;
}
