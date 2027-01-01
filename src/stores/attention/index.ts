import { useSyncExternalStore } from "react";
import type { AgentHealthAlert, AgentHealthSource, WaitingAgentRequest, WaitingAgentSource } from "@/ports/attention";

const EMPTY: readonly WaitingAgentRequest[] = [];
const registrations = new Set<{ rows: readonly WaitingAgentRequest[] }>();
const listeners = new Set<() => void>();
let snapshot = EMPTY;

function refresh() {
  const pending = new Map<string, WaitingAgentRequest>();
  for (const { rows } of registrations) {
    for (const request of rows) pending.set(request.key, request);
  }
  const next = [...pending.values()].sort((a, b) => a.openedAtMs - b.openedAtMs);
  if (next.length === snapshot.length && next.every((request, i) => request === snapshot[i])) return;
  snapshot = next.length ? next : EMPTY;
  for (const listener of listeners) listener();
}

/** Bind the live projection for the lifetime of its provider. */
export function registerWaitingAgentSource(
  source: WaitingAgentSource,
  onReadError?: (error: unknown) => void,
): () => void {
  const registration: { rows: readonly WaitingAgentRequest[] } = { rows: EMPTY };
  const admitted = new WeakMap<WaitingAgentRequest, WaitingAgentRequest>();
  const canUse = () => registrations.has(registration);
  const hasOffer = (key: string) => canUse() && registration.rows.some((request) => request.key === key);
  const guard = (key: string) => {
    if (!hasOffer(key)) throw new Error("This request is no longer answerable.");
  };
  const read = () => {
    if (!canUse()) return;
    registration.rows = source.getSnapshot().map((request) => {
      const existing = admitted.get(request);
      if (existing) return existing;
      const { control, openLane, ruleOffer } = request;
      const projection: WaitingAgentRequest = {
        ...request,
        control: {
          ...control,
          async respond(action, payload) {
            guard(request.key);
            return control.respond(action, payload);
          },
        },
        openLane: openLane && ((linkedProjectId, inRail) => {
          if (!hasOffer(request.key)) return;
          if (inRail) openLane(linkedProjectId, inRail);
          else if (linkedProjectId === undefined) openLane();
          else openLane(linkedProjectId);
        }),
        ruleOffer: ruleOffer && {
          ...ruleOffer,
          async confirm() {
            guard(request.key);
            return ruleOffer.confirm();
          },
        },
      };
      admitted.set(request, projection);
      return projection;
    });
    refresh();
  };
  registrations.add(registration);
  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = source.subscribe(() => {
      try {
        read();
      } catch (error) {
        registration.rows = EMPTY;
        refresh();
        onReadError?.(error);
      }
    });
    read();
  } catch (error) {
    registrations.delete(registration);
    unsubscribe?.();
    refresh();
    throw error;
  }
  return () => {
    if (!registrations.delete(registration)) return;
    try {
      unsubscribe();
    } finally {
      refresh();
    }
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useWaitingAgentRequests(): readonly WaitingAgentRequest[] {
  return useSyncExternalStore(subscribe, () => snapshot, () => EMPTY);
}

// ---- Agent health alerts (item 4): a second, read-only attention lane.
const NO_ALERTS: readonly AgentHealthAlert[] = [];
const healthRegistrations = new Set<{ rows: readonly AgentHealthAlert[] }>();
const healthListeners = new Set<() => void>();
let healthSnapshot = NO_ALERTS;

function refreshHealth() {
  const byKey = new Map<string, AgentHealthAlert>();
  for (const { rows } of healthRegistrations) for (const alert of rows) byKey.set(alert.key, alert);
  const next = [...byKey.values()].sort((a, b) => a.sinceMs - b.sinceMs || a.key.localeCompare(b.key));
  if (next.length === healthSnapshot.length && next.every((alert, i) => alert === healthSnapshot[i])) return;
  healthSnapshot = next.length ? next : NO_ALERTS;
  for (const listener of healthListeners) listener();
}

/** Bind a plugin's health alerts for the lifetime of its activation. */
export function registerAgentHealthSource(source: AgentHealthSource, onReadError?: (error: unknown) => void): () => void {
  const registration: { rows: readonly AgentHealthAlert[] } = { rows: NO_ALERTS };
  const read = () => {
    if (!healthRegistrations.has(registration)) return;
    registration.rows = source.getSnapshot();
    refreshHealth();
  };
  healthRegistrations.add(registration);
  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = source.subscribe(() => {
      try {
        read();
      } catch (error) {
        registration.rows = NO_ALERTS;
        refreshHealth();
        onReadError?.(error);
      }
    });
    read();
  } catch (error) {
    healthRegistrations.delete(registration);
    unsubscribe?.();
    refreshHealth();
    throw error;
  }
  return () => {
    if (!healthRegistrations.delete(registration)) return;
    try {
      unsubscribe?.();
    } finally {
      refreshHealth();
    }
  };
}

function subscribeHealth(listener: () => void) {
  healthListeners.add(listener);
  return () => { healthListeners.delete(listener); };
}

export function useAgentHealthAlerts(): readonly AgentHealthAlert[] {
  return useSyncExternalStore(subscribeHealth, () => healthSnapshot, () => NO_ALERTS);
}
