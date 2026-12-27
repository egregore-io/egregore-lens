import type { LayoutPort } from "@/ports/layout/LayoutPort";
import type { LensRuntimeContract } from "@/runtime";
import type { CommentThread } from "@/runtime/types/comments";
import { boardDiscussions } from "./chips/boardDiscussions";
import type { DiscussionReference, DiscussionTarget } from "./chips/discussionReference";
import { elementDiscussions } from "./chips/elementDiscussions";
import { fileDiscussions } from "./chips/fileDiscussions";

/** Whoever has discussions says what one is about, and opens it. */
export type DiscussionOwner = {
  /** Its owner as it is now, or null when that is gone or not what the discussion says. */
  find(thread: CommentThread, context: {
    runtime: LensRuntimeContract; visit: number; fresh: boolean; current(): boolean;
  }): Promise<Pick<DiscussionTarget, "ownerRef"> | null>;
  open(target: DiscussionTarget, layout: LayoutPort, current: () => boolean): Promise<boolean>;
  /** What the preview of a marker shows. Without it a marker only opens. */
  peek?(target: DiscussionTarget): DiscussionReference;
};

// A marker of a kind that is not here stays plain text.
const owners = new Map<string, DiscussionOwner>([
  ["task", boardDiscussions], ["decision", boardDiscussions],
  ["file", fileDiscussions], ["file_mark", fileDiscussions],
  ["element", elementDiscussions],
]);

export const discussionOwner = (kind: string) => owners.get(kind);
