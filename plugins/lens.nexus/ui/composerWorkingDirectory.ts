import type { ChatPlaneContract } from "./plugin-api";
import type { RuntimeSnapshotState } from "./runtimeSnapshotState";

export type NexusComposerWorkingDirectory = NonNullable<
  Parameters<ChatPlaneContract["buildConversation"]>[0]["composer"]["workingDirectory"]
>;

export function buildComposerWorkingDirectory(
  snapshot: RuntimeSnapshotState | undefined,
  connected: boolean,
): NexusComposerWorkingDirectory {
  // The owner-fenced runtime snapshot reports this path; it does not prove
  // that a later shell `cd` has changed the runtime's working directory.
  const path = snapshot?.runtime?.cwd;
  if (connected && snapshot?.phase === "ready" && !snapshot.closed && path?.trim()) {
    return { path, status: "reported" };
  }
  return { path: null, status: "unavailable" };
}
