import type { LayoutPort } from "@/ports/layout/LayoutPort";
import type { LensRuntimeContract } from "@/runtime";
import { focusMessage } from "@/ui/features/comments/messageFocus";
import {
  discussionRuntime,
  isCurrentDiscussion,
  loadDiscussionReference,
  type DiscussionTarget,
} from "./chips/discussionReference";
import { discussionOwner } from "./discussionOwners";

// Each workbench has stable layout commands even as its rendered layout changes.
const latestOpen = new WeakMap<LayoutPort["openSurface"], symbol>();

/** A chip can outlive its owner. Resolve again before opening the addressed thread. */
export async function openDiscussionReference(
  written: string,
  layout: LayoutPort,
  expected?: DiscussionTarget,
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
  if (!isCurrentDiscussion(target)) return false;
  const owner = discussionOwner(target.ownerKind);
  if (!owner || !await owner.open(target, layout, () => isLatest() && isCurrentDiscussion(target))) return false;
  if (target.entryId !== undefined) focusMessage(target.threadId, target.entryId);
  return true;
}
