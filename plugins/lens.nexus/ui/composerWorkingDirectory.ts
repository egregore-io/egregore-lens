import type { ChatPlaneContract } from "./plugin-api";
import type { RuntimeSnapshotState } from "./runtimeSnapshotState";

export type NexusComposerWorkingDirectory = NonNullable<
  Parameters<ChatPlaneContract["buildConversation"]>[0]["composer"]["workingDirectory"]
>;

export function buildComposerWorkingDirectory(
  snapshot: RuntimeSnapshotState | undefined,
  connected: boolean,
): NexusComposerWorkingDirectory | undefined {
  // The owner-fenced runtime snapshot reports this path; it does not prove
  // that a later shell `cd` has changed the runtime's working directory.
  const path = snapshot?.runtime?.cwd;
  if (connected && snapshot?.phase === "ready" && !snapshot.closed && path?.trim()) {
    return { path, status: "reported" };
  }
  // The launch can hand off to a session before its first working folder
  // arrives. Reserve the row without announcing an outage or a default project.
  if (connected && !snapshot?.closed && !snapshot?.awaitingRecovery &&
      (!snapshot || snapshot.phase === "awaitingSnapshot" && !snapshot.runtime || snapshot.phase === "ready")) {
    return undefined;
  }
  return { path: null, status: "unavailable" };
}
