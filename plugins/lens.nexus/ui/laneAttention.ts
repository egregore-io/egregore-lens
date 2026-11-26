// Live UI evidence, keyed by the exact terminal endpoint. Each mounted question
// or terminal connection owns its observation and releases it on retirement.
import { useSyncExternalStore } from "react";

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

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useLaneAttention(endpointId?: string): LaneAttention | null {
  return useSyncExternalStore(subscribe, () => {
    const current = endpointId ? observations.get(endpointId) : undefined;
    if (!current?.size) return null;
    for (const state of current.values()) if (state === "waiting") return state;
    return "held";
  }, () => null);
}
