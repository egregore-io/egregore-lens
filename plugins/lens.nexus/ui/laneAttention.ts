// Live UI evidence, keyed by the exact terminal endpoint. Each mounted question
// or terminal connection owns its observation and releases it on retirement.
import { useSyncExternalStore } from "react";
import { agentTerminalEndpoint } from "./terminalEndpoint";

export type LaneAttention = "held" | "waiting";
type AttentionObservation = { state: LaneAttention; count: number };
const observations = new Map<string, Map<symbol, AttentionObservation>>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function reportLaneAttention(endpointId: string, state: LaneAttention, count = 1) {
  const owner = Symbol();
  const current = observations.get(endpointId) ?? new Map<symbol, AttentionObservation>();
  const observation = { state, count };
  observations.set(endpointId, current);
  current.set(owner, observation);
  notify();
  const release = () => {
    if (!current.delete(owner)) return;
    if (!current.size) observations.delete(endpointId);
    notify();
  };
  return Object.assign(release, {
    updateCount(count: number) {
      if (!current.has(owner) || observation.count === count) return;
      observation.count = count;
      notify();
    },
  });
}

export function subscribeLaneAttention(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function laneAttentionOf(endpointId?: string): LaneAttention | null {
  const current = endpointId ? observations.get(endpointId) : undefined;
  if (!current?.size) return null;
  for (const { state } of current.values()) if (state === "waiting") return state;
  return "held";
}

export function useLaneAttention(endpointId?: string): LaneAttention | null {
  return useSyncExternalStore(subscribeLaneAttention, () => laneAttentionOf(endpointId), () => null);
}

export function laneWaitingCount(endpointId?: string): number {
  const current = endpointId ? observations.get(endpointId) : undefined;
  let largest = 0;
  // A lane's question UI can observe the same wait as its hook-request watch.
  for (const { state, count } of current?.values() ?? []) {
    if (state === "waiting") largest = Math.max(largest, count);
  }
  return largest;
}

export function useLaneWaitingCount(endpointId?: string): number {
  return useSyncExternalStore(subscribeLaneAttention, () => laneWaitingCount(endpointId), () => 0);
}

type AgentLane = { agentId?: string | null; sessionId?: string | null; node?: string | null };

export function agentAttentionEndpoint(gatewayUrl?: string | null, member?: AgentLane | null): string | undefined {
  if (!gatewayUrl || !member?.agentId || !member.sessionId) return undefined;
  const { agentId, sessionId } = member;
  const base = agentTerminalEndpoint("", { gatewayUrl, agentId, sessionId }).endpointId;
  const node = member.node?.trim().toLowerCase() || undefined;
  return node ? `${base}@${node}` : base;
}
