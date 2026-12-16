/**
 * T-1545: Single shared agent activity rule used by the left rail dot,
 * pane tab dot (both active and inactive tabs), and lane header.
 *
 * Driven solely by Nexus's authoritative liveness/presence channel
 * (`member.presence` from `sys.agent.lifecycle` / `nexus.members`), never by
 * whether a Conversation view is mounted or by renderer timers.
 */

import { emitChatStreamLog } from "./chatStreamLog";
import {
  isLivePresence,
  isUnreachablePresence,
  isWaitingPresence,
  type NexusMember,
} from "./model";

export type AgentActivityTone = "positive" | "warning" | "neutral";

export type AgentActivityStateId =
  | "working"
  | "idle"
  | "waiting"
  | "held"
  | "offline"
  | "unreachable"
  | "unknown";

export type AgentLaneAttention = "waiting" | "held" | null;

export interface AgentActivityLaneState {
  id: AgentActivityStateId;
  label: string;
  tone: AgentActivityTone;
}

export interface ResolvedAgentActivity {
  /** True when the agent cannot be considered live/active. */
  inactiveVeto: boolean;
  /** True when Nexus reports the agent is actively working (`presence === "busy"`). */
  working: boolean;
  /** Rail avatar badge tone: "busy" (pulsing green), "on" (solid green), "off" (hollow muted). */
  presenceTone: "busy" | "on" | "off";
  /** Shared tab / lane-header state (dot tone + accessible label). */
  laneState: AgentActivityLaneState;
}

export function resolveAgentActivity(input: {
  member: Pick<NexusMember, "presence" | "sessionId"> | null | undefined;
  attention?: AgentLaneAttention;
  readOnly?: boolean;
  operatorStopped?: boolean;
  stopped?: boolean;
  gatewayOffline?: boolean;
}): ResolvedAgentActivity {
  const {
    member,
    attention = null,
    readOnly = false,
    operatorStopped = false,
    stopped = false,
    gatewayOffline = false,
  } = input;

  const presence = member?.presence ?? null;
  const unreachable = isUnreachablePresence(presence);
  const inactiveVeto = Boolean(
    gatewayOffline || unreachable || operatorStopped || stopped || !isLivePresence(presence),
  );
  const working = !readOnly && !inactiveVeto && presence === "busy";
  const presenceTone: "busy" | "on" | "off" = inactiveVeto
    ? "off"
    : working
      ? "busy"
      : "on";

  let laneState: AgentActivityLaneState;
  if (gatewayOffline) {
    laneState = { id: "unknown", label: "Gateway offline", tone: "neutral" };
  } else if (unreachable) {
    laneState = { id: "unreachable", label: "unreachable", tone: "warning" };
  } else if (presence === "offline") {
    laneState = { id: "offline", label: "offline", tone: "neutral" };
  } else if (attention === "waiting" || isWaitingPresence(presence)) {
    laneState = { id: "waiting", label: "waiting on you", tone: "warning" };
  } else if (attention === "held" || presence === "held") {
    laneState = { id: "held", label: "held", tone: "warning" };
  } else if (working) {
    laneState = { id: "working", label: "working", tone: "positive" };
  } else if (isLivePresence(presence)) {
    laneState = { id: "idle", label: "idle", tone: "neutral" };
  } else {
    laneState = { id: "unknown", label: "status unknown", tone: "neutral" };
  }

  return { inactiveVeto, working, presenceTone, laneState };
}

const lastLoggedActivityState = new Map<string, string>();
const MAX_LOGGED_ACTIVITY_KEYS = 512;

export function logAgentActivityTransition(input: {
  sessionId: string;
  agent?: string;
  nextState: string;
  source: "presence";
}): void {
  const key = input.sessionId.trim();
  if (!key) return;
  const prev = lastLoggedActivityState.get(key);
  if (prev === input.nextState) return;
  if (lastLoggedActivityState.size >= MAX_LOGGED_ACTIVITY_KEYS) {
    lastLoggedActivityState.clear();
  }
  lastLoggedActivityState.set(key, input.nextState);
  if (prev === undefined) {
    // Seed initial baseline without spamming startup logs.
    return;
  }
  const documentHidden =
    typeof document !== "undefined" ? Boolean(document.hidden) : false;
  emitChatStreamLog({
    event: "chat.activity.state_changed",
    level: "info",
    outcome: "ok",
    agent: input.agent,
    sessionId: key,
    summary: `agent activity ${prev} -> ${input.nextState} (${input.source}${documentHidden ? ", hidden" : ""})`,
    data: {
      from: prev,
      to: input.nextState,
      source: input.source,
      documentHidden,
    },
  });
}

export function resetLoggedActivityStatesForTest(): void {
  lastLoggedActivityState.clear();
}
