import type { BaseEvent } from "@ag-ui/client";
import { decodeRuntimeEvent, type RuntimeEvent } from "@/runtime/agui/runtimeEvents";
import { toast } from "@/stores/toasts/toasts";
import { setTurnStalled } from "./turnStallStore";

// Consume the turn-lifecycle telemetry the Python turn-stall monitor emits on the
// per-session `agui:<id>` channel. These are NOT chat rows, so they're handled
// here (status-bar pill + toast) rather than in the AG-UI row reader. The raw
// CUSTOM shape is decoded once by `decodeRuntimeEvent`; we match on `kind`.
// Cheap + side-effect-only; returns early for every non-turn event.

export const RUNTIME_TURN_REFRESH_EVENT = "lens:runtime-turn-refresh";
export const RUNTIME_AGENT_TURN_REFRESH_EVENT = "lens:runtime-agent-turn-refresh";

type RuntimeTurnFact = Extract<RuntimeEvent, { payload: Record<string, unknown> }> & {
  kind:
    | "session.turn.queued"
    | "session.turn.started"
    | "session.turn.completed"
    | "session.turn.errored"
    | "session.turn.cancelled";
};

const TERMINAL_RUNTIME_TURN_FACTS = new Set<string>([
  "session.turn.completed",
  "session.turn.errored",
  "session.turn.cancelled",
]);

const RUNTIME_TURN_ORIGINS = new Set([
  "impose",
  "dispatch",
  "notification_batch",
  "wake",
  "runtime:impose",
  "runtime:dispatch",
  "runtime:notification_batch",
  "runtime:wake",
]);

const HUMAN_TURN_ORIGINS = new Set([
  "human",
  "user",
  "composer",
  "chat",
  "send",
  "human_send",
  "manual_send",
]);

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringField(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizedField(payload: Record<string, unknown>, key: string): string | null {
  return stringField(payload, key)?.toLowerCase() ?? null;
}

function normalizedRuntimeField(payload: Record<string, unknown>, key: string): string | null {
  return (
    normalizedField(payload, key) ??
    normalizedField(asRecord(payload.metadata), key) ??
    normalizedField(asRecord(payload.meta), key)
  );
}

function runtimeAgentField(payload: Record<string, unknown>, key: string): string | null {
  return (
    stringField(payload, key) ??
    stringField(asRecord(payload.metadata), key) ??
    stringField(asRecord(payload.meta), key)
  );
}

function runtimeTurnTargetsMainAgent(
  payload: Record<string, unknown>,
  mainAgentId: string | null | undefined,
): boolean {
  const normalizedMain =
    typeof mainAgentId === "string" && mainAgentId.trim()
      ? mainAgentId.trim()
      : null;
  if (!normalizedMain) return true;
  const laneId = runtimeAgentField(payload, "lane_id");
  const agentId = runtimeAgentField(payload, "agent_id");
  for (const candidate of [laneId, agentId]) {
    if (!candidate || candidate === "main") continue;
    if (candidate !== normalizedMain) return false;
  }
  return true;
}

export function getRuntimeTurnFactSessionId(runtime: RuntimeTurnFact): string | null {
  return (
    stringField(runtime.payload, "session_id") ??
    stringField(asRecord(runtime.payload.meta), "session_id") ??
    stringField(asRecord(runtime.payload.metadata), "session_id")
  );
}

export function getRuntimeTurnFactAgentId(runtime: RuntimeTurnFact): string | null {
  return (
    runtimeAgentField(runtime.payload, "agent_id") ??
    runtimeAgentField(runtime.payload, "lane_id")
  );
}

export function runtimeTurnFactTargetsNonMainAgent(
  runtime: RuntimeTurnFact,
): boolean {
  const payload = runtime.payload;
  if (payload.is_main === true) return false;
  if (payload.is_main === false) return true;
  const role =
    normalizedRuntimeField(payload, "lane_role") ??
    normalizedRuntimeField(payload, "role");
  if (role === "main") return false;
  if (role === "auxiliary" || role === "subagent") return true;
  // The runner stamps lane_id=null on worker-lane facts; any non-null lane_id
  // is a non-main seat. Seat == identity (lane_id == agent_id) is the norm
  // for auxiliaries and subagents, so id equality must not demote a lane.
  const laneId = runtimeAgentField(payload, "lane_id");
  return Boolean(laneId && laneId !== "main");
}

export function shouldRefreshFromRuntimeTurnFact(
  runtime: RuntimeTurnFact,
  mainAgentId?: string | null,
): boolean {
  if (!TERMINAL_RUNTIME_TURN_FACTS.has(runtime.kind)) return false;
  if (!runtimeTurnTargetsMainAgent(runtime.payload, mainAgentId)) return false;
  const origin = normalizedRuntimeField(runtime.payload, "origin");
  const source = normalizedRuntimeField(runtime.payload, "source");
  const queueSource =
    normalizedRuntimeField(runtime.payload, "queue_source") ??
    normalizedRuntimeField(runtime.payload, "queueSource");
  const queueKind =
    normalizedRuntimeField(runtime.payload, "queue_kind") ??
    normalizedRuntimeField(runtime.payload, "queueKind");
  if (
    (origin && RUNTIME_TURN_ORIGINS.has(origin)) ||
    (source && RUNTIME_TURN_ORIGINS.has(source)) ||
    (queueSource && RUNTIME_TURN_ORIGINS.has(queueSource)) ||
    (queueKind && RUNTIME_TURN_ORIGINS.has(queueKind))
  ) {
    return true;
  }
  if (
    (origin && HUMAN_TURN_ORIGINS.has(origin)) ||
    (source && HUMAN_TURN_ORIGINS.has(source)) ||
    (queueSource && HUMAN_TURN_ORIGINS.has(queueSource)) ||
    (queueKind && HUMAN_TURN_ORIGINS.has(queueKind))
  ) {
    return false;
  }
  return true;
}

export function isRuntimeTurnFact(runtime: RuntimeEvent): runtime is RuntimeTurnFact {
  return runtime.kind.startsWith("session.turn.") && "payload" in runtime;
}

export function applyTurnStatusEvent(
  event: BaseEvent,
  sessionId: string | null,
): void {
  const runtime = decodeRuntimeEvent(event);
  if (runtime === null || !sessionId) return;

  switch (runtime.kind) {
    case "session.turn.stalled":
      setTurnStalled(sessionId, true);
      toast({
        kind: "error",
        message: "Turn stalled — no response for a while.",
        durationMs: 8000,
      });
      break;
    case "session.turn.killed":
      setTurnStalled(sessionId, false);
      toast({
        kind: "success",
        message: "Recovered a stuck turn.",
        durationMs: 6000,
      });
      break;
    case "session.turn.resumed":
      setTurnStalled(sessionId, false);
      break;
    default:
      // control.*, sessions.changed arrive on the global channel, not here.
      break;
  }
}
