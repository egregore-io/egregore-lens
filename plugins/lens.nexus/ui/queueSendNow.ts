/**
 * T-539: "Send now" on a prompt the agent holds in its own native queue. These helpers carry
 * no UI: they say whether a lane can send its queued input now and, if not, why.
 */

/** Harnesses whose native queue has a send-now key Nexus can press. */
export function sendNowSupported(harness: string | null | undefined): boolean {
  // Claude: Ctrl+Enter on its queued input; agy: Alt+M.
  return harness === "claude" || harness === "agy";
}

/** The short hover reason Send now is disabled on this lane, or undefined when it can send. */
export function sendNowDisabledReason(lane: {
  connected: boolean;
  bound: boolean;
  harness: string | null | undefined;
}): string | undefined {
  if (!lane.connected) return "Nexus is not connected";
  if (!lane.bound) return "This chat is not bound to one agent session";
  if (!sendNowSupported(lane.harness)) return "This agent has no send-now key";
  return undefined;
}
