import {
  isLivePresence,
  isSignInRequiredPresence,
  isUnreachablePresence,
  SIGN_IN_REQUIRED_LABEL,
} from "../../model";
import type { StatusPillTone } from "./NexusKit";

export type StatusLabel = { label: string; tone: StatusPillTone };

/** Agent presence as the v5 pills read it: Working, Idle, Sign-in required, Offline. */
export function agentStatus(
  presence: string | null | undefined,
  gatewayOffline = false,
): StatusLabel {
  if (gatewayOffline) return { label: "Offline", tone: "default" };
  if (isUnreachablePresence(presence)) return { label: "Unreachable", tone: "warning" };
  if (isSignInRequiredPresence(presence)) return { label: SIGN_IN_REQUIRED_LABEL, tone: "warning" };
  if (presence === "busy") return { label: "Working", tone: "good" };
  if (isLivePresence(presence)) return { label: "Idle", tone: "default" };
  return { label: "Offline", tone: "default" };
}

/** A session row: Running, Idle, Ended (retained), or Saved while offline. */
export function sessionStatus(input: {
  presence: string | null | undefined;
  ended: boolean;
  gatewayOffline: boolean;
}): StatusLabel {
  if (input.ended) return { label: "Ended", tone: "default" };
  if (input.gatewayOffline) return { label: "Saved", tone: "default" };
  if (input.presence === "busy") return { label: "Running", tone: "good" };
  if (isLivePresence(input.presence)) return { label: "Idle", tone: "default" };
  return { label: "Offline", tone: "default" };
}
