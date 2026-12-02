import type { LayoutPort } from "@/ports/layout/LayoutPort";
import type { LensRuntimeContract } from "@/runtime";
import {
  discussionRuntime,
  isCurrentDiscussion,
  loadDiscussionReference,
  type DiscussionReference,
} from "./chips/discussionReference";

// Each workbench has stable layout commands even as its rendered layout changes.
const latestOpen = new WeakMap<LayoutPort["openSurface"], symbol>();

/** A chip can outlive its owner. Resolve again before opening the addressed thread. */
export async function openDiscussionReference(
  written: string,
  layout: LayoutPort,
  expected?: DiscussionReference,
  runtime?: LensRuntimeContract | null,
): Promise<boolean> {
  const click = Symbol();
  latestOpen.set(layout.openSurface, click);
  const isLatest = () => latestOpen.get(layout.openSurface) === click;
  if (expected && !isCurrentDiscussion(expected)) return false;
  const activeRuntime = runtime ?? (expected ? discussionRuntime(expected) : null);
  const target = await loadDiscussionReference(written, activeRuntime, undefined, { fresh: true });
  if (!isLatest() || !target || (expected && (target.ownerId !== expected.ownerId || target.threadId !== expected.threadId ||
      target.ownerKind !== expected.ownerKind || target.ownerRef !== expected.ownerRef))) return false;
  const { ownerRef, threadRef } = target;
  const { openTaskDiscussionSide, requestDiscussionReselection } = await import("@/plugin/taskDiscussionSideOpen");
  if (!isLatest() || !isCurrentDiscussion(target)) return false;
  if (target.ownerKind === "task") {
    try {
      openTaskDiscussionSide(layout, "lens.action-board", "action-board-task", { taskRef: ownerRef, threadRef });
      return true;
    } catch {
      // The Action Board can be unregistered between rendering and this click.
      return false;
    }
  }
  const { buildExtensionSurfaceOpenInputs } = await import("@/stores/extensions/extensionStore");
  if (!isLatest() || !isCurrentDiscussion(target)) return false;
  const [input] = buildExtensionSurfaceOpenInputs({
    extensionId: "lens.action-board",
    surfaceId: "action-board-decision",
    params: { decisionRef: ownerRef, threadRef },
  });
  if (!input?.surfaceId) return false;
  const { floating, maximized, surfaces } = layout.state;
  const previous = surfaces[input.surfaceId]?.params;
  const sameAddress = previous?.decisionRef === ownerRef && previous?.threadRef === threadRef;
  const overlay = floating.find(candidate => candidate.ref.surfaceId === input.surfaceId);
  if (overlay) {
    if (sameAddress) requestDiscussionReselection(layout, input.surfaceId);
    else layout.updateSurfaceParams(input.surfaceId, { decisionRef: ownerRef, threadRef });
    layout.focusFloatingSurface(overlay.id);
    return true;
  }
  const id = layout.openSurface(input);
  if (!id) return false;
  if (sameAddress) requestDiscussionReselection(layout, id);
  if (maximized && maximized.surfaceId !== id) {
    // Opening another tab in the same region restores that region. Keep the
    // source maximized and use the floating decision for its discussion.
    if (maximized.regionId === input.regionAffinity) layout.maximizeSurface(maximized.surfaceId);
    layout.floatSurface(id);
  }
  return true;
}
