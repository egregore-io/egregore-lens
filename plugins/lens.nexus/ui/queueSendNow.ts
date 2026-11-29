/** Harnesses whose native queue has a send-now key Nexus can press. */
export function sendNowSupported(harness: string | null | undefined): boolean {
  // Claude: Ctrl+X Ctrl+S; agy: Alt+M.
  return harness === "claude" || harness === "agy";
}

/** The hover reason Send queued now is disabled on this lane. */
export function sendNowDisabledReason(lane: {
  connected: boolean;
  bound: boolean;
  harness: string | null | undefined;
  queueAuthorityAvailable: boolean;
  daemonAvailable: boolean;
}): string | undefined {
  if (!lane.queueAuthorityAvailable) return "Queue state unavailable";
  if (!lane.connected) return "Nexus is not connected";
  if (!lane.bound) return "This chat is not bound to one agent session";
  if (!sendNowSupported(lane.harness)) return "This agent has no send-now key";
  if (!lane.daemonAvailable) return "Send queued now is unavailable on this Nexus daemon";
  return undefined;
}
