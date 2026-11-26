import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { isCurrentDiscussion, loadDiscussionReference, type DiscussionReference } from "./chips/discussionReference";

/** A chip can outlive its owner. Resolve again before opening the addressed thread. */
export async function openDiscussionReference(
  written: string, layout: LayoutPort, expected?: DiscussionReference,
): Promise<boolean> {
  if (expected && !isCurrentDiscussion(expected)) return false;
  const target = await loadDiscussionReference(written);
  if (!target || (expected && (target.ownerId !== expected.ownerId || target.threadId !== expected.threadId ||
      target.ownerKind !== expected.ownerKind || target.ownerRef !== expected.ownerRef))) return false;
  const { ownerRef, threadRef } = target;
  if (target.ownerKind === "task") {
    const { openTaskDiscussionSide } = await import("@/plugin/taskDiscussionSideOpen");
    if (!isCurrentDiscussion(target)) return false;
    try {
      openTaskDiscussionSide(layout, "lens.action-board", "action-board-task", { taskRef: ownerRef, threadRef });
      return true;
    } catch {
      // The Action Board can be unregistered between rendering and this click.
      return false;
    }
  }
  const { buildExtensionSurfaceOpenInputs } = await import("@/stores/extensions/extensionStore");
  if (!isCurrentDiscussion(target)) return false;
  const [input] = buildExtensionSurfaceOpenInputs({
    extensionId: "lens.action-board",
    surfaceId: "action-board-decision",
    params: { decisionRef: ownerRef, threadRef },
  });
  return Boolean(input && layout.openSurface(input));
}
