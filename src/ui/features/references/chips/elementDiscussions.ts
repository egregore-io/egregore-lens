import type { DiscussionOwner } from "../discussionOwners";

/** What a plugin shows: a discussion opens through the link that was stored with it. One that nothing opens stays plain text. */
export const elementDiscussions: DiscussionOwner = {
  async find({ subject }) {
    const { title, link } = subject as { title?: unknown; link?: unknown };
    if (typeof title !== "string" || typeof link !== "string") return null;
    const { opensWrittenTarget } = await import("./openWrittenTarget");
    return opensWrittenTarget(link) ? { ownerRef: link } : null;
  },
  async open({ ownerRef }, _layout, current) {
    const { openWrittenTarget } = await import("./openWrittenTarget");
    return current() && openWrittenTarget(ownerRef);
  },
};
