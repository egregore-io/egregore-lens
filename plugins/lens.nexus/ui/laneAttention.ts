// Live UI evidence, keyed by the exact terminal endpoint. Each mounted question
// or terminal connection owns its observation and releases it on retirement.
import { useSyncExternalStore } from "react";
import { agentTerminalEndpoint } from "./terminalEndpoint";

export type LaneAttention = "held" | "waiting";
const observations = new Map<string, Map<symbol, LaneAttention>>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function reportLaneAttention(endpointId: string, state: LaneAttention): () => void {
  const owner = Symbol();
  const current = observations.get(endpointId) ?? new Map<symbol, LaneAttention>();
  observations.set(endpointId, current);
  current.set(owner, state);
  notify();
  return () => {
    if (!current.delete(owner)) return;
    if (!current.size) observations.delete(endpointId);
    notify();
  };
}

export function subscribeLaneAttention(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function laneAttentionOf(endpointId?: string): LaneAttention | null {
  const current = endpointId ? observations.get(endpointId) : undefined;
  if (!current?.size) return null;
  for (const state of current.values()) if (state === "waiting") return state;
  return "held";
}

export function useLaneAttention(endpointId?: string): LaneAttention | null {
  return useSyncExternalStore(subscribeLaneAttention, () => laneAttentionOf(endpointId), () => null);
}

type AgentLane = { agentId?: string | null; sessionId?: string | null };

export function agentAttentionEndpoint(gatewayUrl?: string | null, member?: AgentLane | null): string | undefined {
  if (!gatewayUrl || !member?.agentId || !member.sessionId) return undefined;
  const { agentId, sessionId } = member;
  return agentTerminalEndpoint("", { gatewayUrl, agentId, sessionId }).endpointId;
}
