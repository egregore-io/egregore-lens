// Control-request store: decision cards raised by egregore's system_control
// scaffold, forwarded by the bridge on the `control-request` /
// `control-resolved` channels (see lens/protocol.py + src/lib/protocol.ts).
//
// The reducers are pure so dedupe/resolution semantics are unit-testable;
// the module-level store is thin glue. Dedupe is by (purpose, target_id):
// tool_task_wait re-raises on a cadence with a NEW request_id for the same
// task, and the newest request must replace the stale card.

import { useEffect, useSyncExternalStore } from "react";
import { useLensRuntime, type LensRuntimeContract } from "@/runtime";
import {
  CONTROL_REQUEST_CHANNEL,
  CONTROL_RESOLVED_CHANNEL,
} from "@/lib/protocol";

export const RESOLVED_CARD_TTL_MS = 6_000;

export interface ControlRequestResolution {
  action: string | null;
  source: string | null;
  success: boolean;
  note: string | null;
  resolvedAt: number;
}

export interface ControlRequestEntry {
  key: string;
  requestId: string;
  purpose: string;
  targetId: string | null;
  audience: string;
  instructions: string;
  allowedActions: string[];
  metadata: Record<string, unknown>;
  sessionId: string | null;
  receivedAt: number;
  answering: boolean;
  resolution: ControlRequestResolution | null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export function upsertControlRequest(
  entries: readonly ControlRequestEntry[],
  payload: Record<string, unknown>,
  now: number,
): ControlRequestEntry[] {
  const requestId = stringOrNull(payload.request_id);
  if (!requestId) return [...entries];
  // audience "model" renders into the LLM context only; Lens shows nothing.
  const audience = stringOrNull(payload.audience) ?? "user";
  if (audience === "model") return [...entries];

  const purpose = stringOrNull(payload.purpose) ?? "control";
  const targetId = stringOrNull(payload.target_id);
  const entry: ControlRequestEntry = {
    key: `${purpose}:${targetId ?? requestId}`,
    requestId,
    purpose,
    targetId,
    audience,
    instructions: stringOrNull(payload.instructions) ?? "",
    allowedActions: Array.isArray(payload.allowed_actions)
      ? payload.allowed_actions.filter(
          (action): action is string => typeof action === "string" && !!action,
        )
      : [],
    metadata:
      payload.metadata && typeof payload.metadata === "object"
        ? (payload.metadata as Record<string, unknown>)
        : {},
    sessionId: stringOrNull(payload.session_id),
    receivedAt: now,
    answering: false,
    resolution: null,
  };
  const next = entries.filter((existing) => existing.key !== entry.key);
  next.push(entry);
  return next;
}

export function applyControlResolution(
  entries: readonly ControlRequestEntry[],
  payload: Record<string, unknown>,
  now: number,
): ControlRequestEntry[] {
  const requestId = stringOrNull(payload.request_id);
  if (!requestId) return [...entries];
  return entries.map((entry) => {
    if (entry.requestId !== requestId || entry.resolution) return entry;
    return {
      ...entry,
      answering: false,
      resolution: {
        action: stringOrNull(payload.action),
        source: stringOrNull(payload.source),
        success: payload.success !== false,
        note: stringOrNull(payload.note) ?? stringOrNull(payload.message),
        resolvedAt: now,
      },
    };
  });
}

export function markAnswering(
  entries: readonly ControlRequestEntry[],
  requestId: string,
  answering: boolean,
): ControlRequestEntry[] {
  return entries.map((entry) =>
    entry.requestId === requestId && !entry.resolution
      ? { ...entry, answering }
      : entry,
  );
}

export function pruneResolvedEntries(
  entries: readonly ControlRequestEntry[],
  now: number,
  ttlMs: number = RESOLVED_CARD_TTL_MS,
): ControlRequestEntry[] {
  return entries.filter(
    (entry) => !entry.resolution || now - entry.resolution.resolvedAt < ttlMs,
  );
}

// --- Module store glue ------------------------------------------------------

let currentEntries: ControlRequestEntry[] = [];
const storeListeners = new Set<() => void>();
let pruneTimer: number | null = null;

function setEntries(next: ControlRequestEntry[]) {
  currentEntries = next;
  storeListeners.forEach((listener) => listener());
}

function schedulePrune() {
  if (pruneTimer !== null || typeof window === "undefined") return;
  pruneTimer = window.setTimeout(() => {
    pruneTimer = null;
    const pruned = pruneResolvedEntries(currentEntries, Date.now());
    if (pruned.length !== currentEntries.length) setEntries(pruned);
    if (pruned.some((entry) => entry.resolution)) schedulePrune();
  }, RESOLVED_CARD_TTL_MS + 250);
}

export function ingestControlRequest(payload: Record<string, unknown>) {
  setEntries(upsertControlRequest(currentEntries, payload, Date.now()));
}

export function ingestControlResolved(payload: Record<string, unknown>) {
  setEntries(applyControlResolution(currentEntries, payload, Date.now()));
  schedulePrune();
}

export function getControlRequestsSnapshot(): ControlRequestEntry[] {
  return currentEntries;
}

export function subscribeControlRequests(listener: () => void): () => void {
  storeListeners.add(listener);
  return () => storeListeners.delete(listener);
}

export async function respondToControlRequest(
  runtime: LensRuntimeContract,
  entry: ControlRequestEntry,
  action: string,
) {
  setEntries(markAnswering(currentEntries, entry.requestId, true));
  try {
    const result = await runtime.chat.respondControl(entry.requestId, action, {
      session_id: entry.sessionId,
    });
    // The control.resolved bus fact resolves the card too, but resolve
    // locally as well: control facts currently carry no session meta
    // upstream, so the echo is best-effort.
    setEntries(
      applyControlResolution(
        currentEntries,
        {
          request_id: entry.requestId,
          action,
          source: result.success ? "user" : null,
          success: result.success,
          message: result.message ?? result.error ?? null,
        },
        Date.now(),
      ),
    );
    schedulePrune();
    return result;
  } catch (error) {
    setEntries(markAnswering(currentEntries, entry.requestId, false));
    throw error;
  }
}

export function useControlRequests(): ControlRequestEntry[] {
  return useSyncExternalStore(
    subscribeControlRequests,
    getControlRequestsSnapshot,
    getControlRequestsSnapshot,
  );
}

/** Install the channel subscriptions once, at app level. */
export function useControlRequestChannels() {
  const runtime = useLensRuntime();
  useEffect(() => {
    let disposed = false;
    const disposers: Array<() => void> = [];
    const listen = async () => {
      const onRequest = await runtime.events.listen<Record<string, unknown>>(
        CONTROL_REQUEST_CHANNEL,
        ingestControlRequest,
      );
      const onResolved = await runtime.events.listen<Record<string, unknown>>(
        CONTROL_RESOLVED_CHANNEL,
        ingestControlResolved,
      );
      if (disposed) {
        onRequest();
        onResolved();
        return;
      }
      disposers.push(onRequest, onResolved);
    };
    void listen();
    return () => {
      disposed = true;
      disposers.forEach((dispose) => dispose());
    };
  }, [runtime]);
}
