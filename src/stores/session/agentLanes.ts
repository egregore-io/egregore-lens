// Agent-lane store: live lane presence + status per session, fed by the
// `session.agent.lane.upserted / status.changed / removed` bus facts the
// python bus relay forwards on the GLOBAL agui channel. `useGlobalAguiBridge`
// decodes them via `decodeRuntimeEvent` and calls `ingestAgentLaneFact` here.
// This module owns the store + pure reducers, not the transport.
//
// The rail's Design-C lane rows read `useSessionAgentLanes(sessionId)`:
// every session that has emitted lane facts this app run shows its lanes
// (main + auxiliaries) with live status — no polling, no per-row queries.

import { useCallback, useSyncExternalStore } from "react";
import {
  SESSION_AGENT_LANE_REMOVED_FACT,
  SESSION_AGENT_LANE_STATUS_CHANGED_FACT,
  SESSION_AGENT_LANE_UPSERTED_FACT,
} from "@/lib/protocol";

export interface AgentLaneEntry {
  agentId: string;
  taskId: string | null;
  role: string;
  lifecycle: string;
  status: string;
  isMain: boolean;
  parentAgentId: string | null;
  /** Set when a wake/status flip lands so rows can flash; monotonic. */
  updatedAt: number;
}

export type SessionLaneMap = Record<string, AgentLaneEntry>;

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export function upsertLane(
  lanes: SessionLaneMap,
  payload: Record<string, unknown>,
  now: number,
): SessionLaneMap {
  const agentId = stringOrNull(payload.agent_id);
  if (!agentId) return lanes;
  const previous = lanes[agentId];
  return {
    ...lanes,
    [agentId]: {
      agentId,
      taskId: stringOrNull(payload.task_id) ?? previous?.taskId ?? null,
      role: stringOrNull(payload.role) ?? previous?.role ?? "main",
      lifecycle:
        stringOrNull(payload.lifecycle) ?? previous?.lifecycle ?? "resident",
      status: stringOrNull(payload.status) ?? previous?.status ?? "created",
      isMain:
        typeof payload.is_main === "boolean"
          ? payload.is_main
          : (previous?.isMain ?? false),
      parentAgentId:
        stringOrNull(payload.parent_agent_id) ?? previous?.parentAgentId ?? null,
      updatedAt: now,
    },
  };
}

export function removeLane(
  lanes: SessionLaneMap,
  payload: Record<string, unknown>,
): SessionLaneMap {
  const agentId = stringOrNull(payload.agent_id);
  if (!agentId || !(agentId in lanes)) return lanes;
  const next = { ...lanes };
  delete next[agentId];
  return next;
}

// ---- module store (thin glue over the pure reducers) ----------------------

export const MAX_AGENT_LANE_SESSIONS = 32;

type LanesBySession = Record<string, SessionLaneMap>;

let lanesBySession: LanesBySession = {};
const laneSessionOrder: string[] = [];
const mountedLaneSessions = new Map<string, number>();
const pendingLaneSessionDeletes = new Set<string>();
const listeners = new Set<() => void>();

function isLaneSessionMounted(sessionId: string): boolean {
  return (mountedLaneSessions.get(sessionId) ?? 0) > 0;
}

function notify(): void {
  for (const listener of listeners) listener();
}

function touchLaneSession(sessionId: string): void {
  const idx = laneSessionOrder.indexOf(sessionId);
  if (idx !== -1) laneSessionOrder.splice(idx, 1);
  laneSessionOrder.push(sessionId);
}

function dropLaneSessionFromOrder(sessionId: string): void {
  const idx = laneSessionOrder.indexOf(sessionId);
  if (idx !== -1) laneSessionOrder.splice(idx, 1);
}

function pruneLaneSessions(
  map: LanesBySession,
  protectedSessionId: string,
): LanesBySession {
  const keys = Object.keys(map);
  if (keys.length <= MAX_AGENT_LANE_SESSIONS) return map;
  const next = { ...map };
  let count = keys.length;
  for (let i = 0; i < laneSessionOrder.length && count > MAX_AGENT_LANE_SESSIONS; ) {
    const candidate = laneSessionOrder[i]!;
    if (candidate === protectedSessionId || isLaneSessionMounted(candidate)) {
      i += 1;
      continue;
    }
    const lanes = next[candidate];
    const hasRunning =
      lanes !== undefined &&
      Object.values(lanes).some((lane) => lane.status === "running");
    if (hasRunning) {
      i += 1;
      continue;
    }
    delete next[candidate];
    laneSessionOrder.splice(i, 1);
    count -= 1;
  }
  return next;
}

export function ingestAgentLaneFact(
  kind: string,
  payload: Record<string, unknown>,
): void {
  const sessionId = stringOrNull(payload.session_id);
  if (!sessionId) return;
  const current = lanesBySession[sessionId] ?? {};
  let next: SessionLaneMap;
  if (kind === SESSION_AGENT_LANE_REMOVED_FACT) {
    next = removeLane(current, payload);
  } else if (
    kind === SESSION_AGENT_LANE_UPSERTED_FACT ||
    kind === SESSION_AGENT_LANE_STATUS_CHANGED_FACT
  ) {
    // Confirmed session deletion is already pending unmount; ignore late
    // unversioned bus facts so they cannot cancel the deferred cleanup.
    if (pendingLaneSessionDeletes.has(sessionId)) return;
    next = upsertLane(current, payload, Date.now());
  } else {
    return;
  }
  if (next === current) return;
  if (Object.keys(next).length === 0) {
    if (!(sessionId in lanesBySession)) return;
    const updated = { ...lanesBySession };
    delete updated[sessionId];
    dropLaneSessionFromOrder(sessionId);
    pendingLaneSessionDeletes.delete(sessionId);
    lanesBySession = updated;
    notify();
    return;
  }
  touchLaneSession(sessionId);
  lanesBySession = pruneLaneSessions(
    { ...lanesBySession, [sessionId]: next },
    sessionId,
  );
  notify();
}

export function removeAgentLanesForSession(sessionId: string): void {
  if (!sessionId || !(sessionId in lanesBySession)) return;
  if (isLaneSessionMounted(sessionId)) {
    // Confirmed deletion while mounted: complete removal on last release
    // regardless of cache size.
    pendingLaneSessionDeletes.add(sessionId);
    return;
  }
  pendingLaneSessionDeletes.delete(sessionId);
  const next = { ...lanesBySession };
  delete next[sessionId];
  dropLaneSessionFromOrder(sessionId);
  lanesBySession = next;
  notify();
}

function getSnapshot(): LanesBySession {
  return lanesBySession;
}

const EMPTY_LANES: SessionLaneMap = {};

export function useSessionAgentLanes(sessionId: string): SessionLaneMap {
  const subscribeForSession = useCallback(
    (listener: () => void) => {
      listeners.add(listener);
      if (sessionId) {
        mountedLaneSessions.set(sessionId, (mountedLaneSessions.get(sessionId) ?? 0) + 1);
      }
      return () => {
        listeners.delete(listener);
        if (sessionId) {
          const next = (mountedLaneSessions.get(sessionId) ?? 0) - 1;
          if (next <= 0) {
            mountedLaneSessions.delete(sessionId);
            if (pendingLaneSessionDeletes.delete(sessionId)) {
              if (sessionId in lanesBySession) {
                const updated = { ...lanesBySession };
                delete updated[sessionId];
                dropLaneSessionFromOrder(sessionId);
                lanesBySession = updated;
                notify();
              }
            } else {
              const pruned = pruneLaneSessions(lanesBySession, "");
              if (pruned !== lanesBySession) {
                lanesBySession = pruned;
                notify();
              }
            }
          } else {
            mountedLaneSessions.set(sessionId, next);
          }
        }
      };
    },
    [sessionId],
  );
  const all = useSyncExternalStore(subscribeForSession, getSnapshot, getSnapshot);
  return all[sessionId] ?? EMPTY_LANES;
}

export function resetAgentLanesForTests(): void {
  lanesBySession = {};
  laneSessionOrder.length = 0;
  mountedLaneSessions.clear();
  pendingLaneSessionDeletes.clear();
  notify();
}
