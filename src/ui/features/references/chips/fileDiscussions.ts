import type { DiscussionOwner } from "../discussionOwners";

/** Files: a discussion opens beside its file, at the place it is about. */
export const fileDiscussions: DiscussionOwner = {
  async find({ subject }) {
    const { path } = subject as { path?: unknown };
    return typeof path === "string" && path ? { ownerRef: path } : null;
  },
  peek: (target) => ({ ...target, ownerTitle: target.ownerRef.split(/[\\/]/).pop() || target.ownerRef, projectId: null, threadTitle: null }),
  async open({ ownerRef, threadRef }, _layout, current) {
    const { openChatFileInRail } = await import("@/ui/workbench/routing/openChatFile");
    return current() && openChatFileInRail(ownerRef, { commentThreadRef: threadRef });
  },
};
