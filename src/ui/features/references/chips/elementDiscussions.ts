import type { DiscussionOwner } from "../discussionOwners";
import type { DiscussionTarget } from "./discussionReference";

type OfAnElement = DiscussionTarget & Readonly<{ title?: string; projectId?: string | null }>;

/** What a plugin shows: a discussion opens through the link that was stored with it. One that nothing opens stays plain text. */
export const elementDiscussions: DiscussionOwner = {
  async find({ subject }) {
    const { title, link, projectId } = subject as { title?: unknown; link?: unknown; projectId?: unknown };
    if (typeof title !== "string" || typeof link !== "string") return null;
    const { opensWrittenTarget } = await import("./openWrittenTarget");
    return opensWrittenTarget(link) ? { ownerRef: link, title, projectId: typeof projectId === "string" ? projectId : null } : null;
  },
  peek: (target: OfAnElement) => ({ ...target, ownerTitle: target.title || "Discussion", projectId: target.projectId ?? null, threadTitle: null }),
  async open({ ownerRef }, _layout, current) {
    const { openWrittenTarget } = await import("./openWrittenTarget");
    return current() && openWrittenTarget(ownerRef);
  },
};
