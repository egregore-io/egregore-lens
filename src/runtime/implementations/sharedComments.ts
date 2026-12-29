import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import type { reviewCommands } from "@/reviews/commands";
import { REVIEW_OPERATIONS, reviewOperation } from "@/reviews/operations";
import { commentFiles } from "@/stores/threads/commentFiles";
import { getPathForFile } from "../transports/nativeDesktop";
import { sharedReviews } from "@/stores/threads/sharedReviews";
import { LensStoreError } from "@/threads/storage/transport";
import type { LensCommentsRuntime } from "../LensRuntimeContract";

export type DiscussionsBridge = NonNullable<NonNullable<Window["lensElectron"]>["discussions"]>;

/** The runtime's own comment commands, answered by the main process. Without its bridge they stay as they are. */
export function sharedComments(former: LensCommentsRuntime, bridge: DiscussionsBridge | undefined = globalThis.window?.lensElectron?.discussions): LensCommentsRuntime {
  if (!bridge) return former;
  window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, event =>
    bridge.boardChanged((event as CustomEvent<{ id?: string } | null>).detail?.id ?? null));
  const command = (operation: string) => async (...args: unknown[]) => {
    const answer = await bridge.call(operation, args);
    if (answer.ok) return answer.value;
    throw answer.kind === null ? new Error(answer.message) : new LensStoreError(answer.kind, answer.message);
  };
  const reviews = Object.fromEntries(REVIEW_OPERATIONS.filter(name => bridge.operations.includes(reviewOperation(name)))
    .map(name => [name, command(reviewOperation(name))]));
  const shared = Object.fromEntries(bridge.operations.filter(name => !name.startsWith("review.")).map(name => [name, command(name)]));
  const { review } = former;
  const files = window.lensElectron?.commentFiles;
  let deliveryStates = bridge.deliveryStates === true;
  const capabilityListeners = new Set<(caps: { readonly deliveryStates: boolean }) => void>();
  let stopBridgeCaps: (() => void) | null = null;
  const ensureBridgeCaps = () => {
    if (stopBridgeCaps || !bridge.onCapabilities) return;
    stopBridgeCaps = bridge.onCapabilities((caps) => {
      const next = caps.deliveryStates === true;
      if (next === deliveryStates) return;
      deliveryStates = next;
      const snapshot = { deliveryStates };
      for (const listener of capabilityListeners) listener(snapshot);
    });
  };
  return {
    ...shared as unknown as LensCommentsRuntime,
    get capabilities() {
      return { deliveryStates };
    },
    subscribeCapabilities(listener) {
      ensureBridgeCaps();
      capabilityListeners.add(listener);
      return () => {
        capabilityListeners.delete(listener);
        if (capabilityListeners.size === 0 && stopBridgeCaps) {
          stopBridgeCaps();
          stopBridgeCaps = null;
        }
      };
    },
    ...(files ? { files: commentFiles(files, getPathForFile) } : {}),
    review: "open" in reviews ? {
      ...sharedReviews(() => reviews as unknown as ReturnType<typeof reviewCommands>),
      // A design run is a folder of files. What it reads and writes is there, not in a store of comments.
      run: review.run, runScope: review.runScope, branchRun: review.branchRun,
    } : review,
    subscribeSubject: (subject, invalidate) => bridge.watch(subject, invalidate),
    subscribeChanges: invalidate => bridge.watch(null, invalidate),
  };
}
