import type { BaseEvent } from "@ag-ui/client";
import { SESSION_AGENT_LANE_FACTS } from "@/lib/protocol";

type AgentLaneRuntimeEventKind = (typeof SESSION_AGENT_LANE_FACTS)[number];
const AGENT_LANE_FACT_SET = new Set<string>(SESSION_AGENT_LANE_FACTS);
export type RuntimeTurnFactKind =
  | "session.turn.queued"
  | "session.turn.started"
  | "session.turn.completed"
  | "session.turn.errored"
  | "session.turn.cancelled";

// The ONE boundary between AG-UI's transport and our domain.
//
// The python bus relay forwards every non-chat bus fact (control.*,
// session.turn.*, sessions_changed, …) over AG-UI as an out-of-band `CUSTOM`
// event. `CUSTOM` is a wire detail — `decodeRuntimeEvent` is the SOLE place that
// reads `type === "CUSTOM"` and the raw `name`, wrapping each into a typed
// `RuntimeEvent`. Every consumer matches on `RuntimeEvent.kind`; nothing else in
// the app should ever look at a raw `CUSTOM` frame.
//
// Chat-stream events (RUN/TEXT/TOOL/REASONING and the `lens.component` row
// carrier) are NOT runtime events — they build chat rows and belong to
// `applyAguiEvent`, which owns the chat vocabulary.

export type RuntimeEvent =
  | { kind: "control.request"; payload: Record<string, unknown> }
  | { kind: "control.resolved"; payload: Record<string, unknown> }
  | { kind: "session.turn.stalled" }
  | { kind: "session.turn.killed" }
  | { kind: "session.turn.resumed" }
  | { kind: RuntimeTurnFactKind; payload: Record<string, unknown> }
  | { kind: AgentLaneRuntimeEventKind; payload: Record<string, unknown> }
  | { kind: "sessions.changed"; payload: Record<string, unknown> }
  | { kind: "projects.changed"; payload: Record<string, unknown> }
  | { kind: "action_items.changed"; payload: Record<string, unknown> }
  | { kind: "comment_threads.changed"; payload: Record<string, unknown> }
  | { kind: "plugin_tool.permission_requested"; payload: Record<string, unknown> }
  | { kind: "plugin_tool.permission_resolved"; payload: Record<string, unknown> };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Wrap one decoded AG-UI event into a typed `RuntimeEvent`, or `null` for chat-
 * stream events and unrecognized `CUSTOM` names. This is the only reader of the
 * raw `CUSTOM` transport shape in the app.
 */
export function decodeRuntimeEvent(event: BaseEvent): RuntimeEvent | null {
  const e = event as { type?: string; name?: string; value?: unknown };
  if (e.type !== "CUSTOM" || typeof e.name !== "string") return null;
  if (AGENT_LANE_FACT_SET.has(e.name)) {
    return {
      kind: e.name as AgentLaneRuntimeEventKind,
      payload: asRecord(e.value),
    };
  }

  switch (e.name) {
    case "control.request":
      return { kind: "control.request", payload: asRecord(e.value) };
    case "control.resolved":
      return { kind: "control.resolved", payload: asRecord(e.value) };
    case "session.turn.stalled":
      return { kind: "session.turn.stalled" };
    case "session.turn.killed":
      return { kind: "session.turn.killed" };
    case "session.turn.resumed":
      return { kind: "session.turn.resumed" };
    case "session.turn.queued":
    case "session.turn.started":
    case "session.turn.completed":
    case "session.turn.errored":
    case "session.turn.cancelled":
      return { kind: e.name, payload: asRecord(e.value) };
    case "sessions_changed":
      return { kind: "sessions.changed", payload: asRecord(e.value) };
    case "projects_changed":
      return { kind: "projects.changed", payload: asRecord(e.value) };
    case "action_items_changed":
      return { kind: "action_items.changed", payload: asRecord(e.value) };
    case "comment_threads_changed":
      return { kind: "comment_threads.changed", payload: asRecord(e.value) };
    case "plugin_tool_permission_requested":
      return { kind: "plugin_tool.permission_requested", payload: asRecord(e.value) };
    case "plugin_tool_permission_resolved":
      return { kind: "plugin_tool.permission_resolved", payload: asRecord(e.value) };
    default:
      return null;
  }
}
