import { useSyncExternalStore } from "react";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import type { ReplyPlacement } from "@/threads/storage/replies";

type Reasons = Readonly<Record<string, NonNullable<ReplyPlacement["reason"]>>>;
type Comments = LensRuntimeContract["comments"];
const NONE: Reasons = {};

const WORDS: Record<NonNullable<ReplyPlacement["reason"]>, string> = {
  sender_unknown: "Lens could not tell which agent wrote this, so it is only shown here.",
  discussion_unavailable: "The discussion it answers is not there any more, so it is only shown here.",
  receipt_unmatched: "It does not fit a comment that this agent was sent, so it is only shown here.",
  write_failed: "Lens could not add it to the discussion yet, and tries again by itself.",
};

const watched = new WeakMap<Comments, { reasons: () => Reasons; subscribe(listener: () => void): () => void }>();

/** One reading for all rows, renewed whenever a discussion changed or an answer was placed. */
function watch(comments: Comments) {
  const known = watched.get(comments);
  if (known) return known;
  let reasons = NONE;
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;
  const read = async () => {
    const next = await comments.unplacedAnswers?.().catch(() => null);
    if (!next || JSON.stringify(next) === JSON.stringify(reasons)) return;
    reasons = next;
    for (const listener of [...listeners]) listener();
  };
  const made = {
    reasons: () => reasons,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        stop = comments.subscribeChanges?.(() => void read());
        void read();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          stop?.();
          stop = undefined;
        }
      };
    },
  };
  watched.set(comments, made);
  return made;
}

const nothing = () => () => undefined;

/** Why an agent's answer is not in its discussion, or null when it is or nothing is known. */
export function useUnplacedAnswer(messageId: string | null | undefined): { text: string; discussionGone: boolean } | null {
  const comments = useLensRuntimeOptional()?.comments;
  const source = messageId && typeof comments?.unplacedAnswers === "function" ? watch(comments) : null;
  const reasons = useSyncExternalStore(source?.subscribe ?? nothing, source?.reasons ?? (() => NONE), () => NONE);
  const reason = messageId ? reasons[messageId] : undefined;
  return reason && WORDS[reason] ? { text: WORDS[reason], discussionGone: reason === "discussion_unavailable" } : null;
}
