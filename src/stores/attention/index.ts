import { useSyncExternalStore } from "react";
import type { WaitingAgentRequest, WaitingAgentSource } from "@/ports/attention";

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
        openLane: openLane && ((linkedProjectId) => { if (hasOffer(request.key)) openLane(linkedProjectId); }),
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
