import type { OverseerEvent } from "@/transport/bridge/sessionRuntimeBridge";
import type { AuxiliaryChatBubble } from "@/lib/types";
import type { OverseerRuntimeStatus } from "./types";
import { isRecord, numberFromUnknown, stringFromUnknown } from "./trace";

const RUNNING_PHASES = new Set([
  "start",
  "started",
  "context_built",
  "internal_agent_initialized",
  "model_request_started",
  "model_request_completed",
  "tool_completed",
  "decision_ready",
  "apply_started",
  "apply_boundary_started",
  "apply_boundary_completed",
]);

const DONE_PHASES = new Set(["end", "completed"]);
const SKIPPED_PHASES = new Set(["skip"]);
const ERROR_PHASES = new Set(["error", "failed", "model_request_failed"]);

export function overseerStatusFromEvent(ev: OverseerEvent): OverseerRuntimeStatus {
  const phase = ev.phase || "event";
  const result = isRecord(ev.result) ? ev.result : null;
  const durationMs = numberFromUnknown(ev.duration_ms);
  const kind = stringFromUnknown(ev.kind) ?? "wake";
  const reason = stringFromUnknown(ev.reason);
  const interventions = numberFromUnknown(result?.applied_interventions) ?? 0;
  const clearedTools = numberFromUnknown(result?.cleared_tool_calls) ?? 0;
  const clearedNotifications =
    numberFromUnknown(result?.cleared_notifications) ?? 0;
  const blocked = Boolean(result?.blocked);
  let label = "Overseer";
  let detail: string | null = reason;
  let active = false;
  let error: string | null = null;

  if (RUNNING_PHASES.has(phase)) {
    label = "Overseer awake";
    active = true;
    if (phase === "context_built") label = "Overseer reading";
    if (phase === "internal_agent_initialized") label = "Overseer initialized";
    if (phase === "model_request_started") label = "Overseer thinking";
    if (phase === "model_request_completed") label = "Overseer parsing";
    if (phase === "tool_completed") label = "Overseer used tool";
    if (phase === "decision_ready") label = "Overseer decided";
    if (phase === "apply_started") label = "Overseer applying";
    detail = overseerAuxiliaryDetail(ev, result) ?? detail;
  } else if (DONE_PHASES.has(phase)) {
    label =
      interventions > 0 || clearedTools > 0 || clearedNotifications > 0 || blocked
        ? "Overseer intervened"
        : "Overseer checked";
    detail = durationMs != null ? `${kind} · ${durationMs}ms` : kind;
  } else if (SKIPPED_PHASES.has(phase)) {
    label = "Overseer skipped";
    detail = reason ?? "not mounted";
  } else if (ERROR_PHASES.has(phase)) {
    label = "Overseer error";
    error = stringFromUnknown(ev.error) ?? "overseer wake failed";
    detail = error;
  } else {
    label = `Overseer ${phase}`;
  }

  return {
    phase,
    label,
    detail,
    active,
    error,
    timestamp: numberFromUnknown(ev.timestamp_ms) ?? Date.now(),
    durationMs,
    taskId: stringFromUnknown(ev.task_id),
    result,
  };
}

export function auxiliaryBubbleFromOverseerEvent(
  ev: OverseerEvent,
): AuxiliaryChatBubble {
  const status = overseerAuxiliaryStatus(ev.phase);
  const result = isRecord(ev.result) ? ev.result : null;
  const timestamp = numberFromUnknown(ev.timestamp_ms) ?? Date.now();
  const runId = stringFromUnknown(ev.run_id);
  const triggerId = stringFromUnknown(ev.trigger_id);
  return {
    id: `aux-overseer-${runId ?? triggerId ?? timestamp}`,
    kind: "auxiliary",
    auxKind: "overseer",
    name: "Overseer",
    phase: ev.phase || "event",
    status,
    summary: overseerAuxiliarySummary(ev, result),
    reason: stringFromUnknown(ev.reason),
    detail: overseerAuxiliaryDetail(ev, result),
    result,
    error: stringFromUnknown(ev.error),
    timestamp,
    runId,
    triggerId,
    branchSessionId: auxiliaryBranchSessionIdFromEvent(ev, result),
    targetBranchId:
      stringFromUnknown(ev.target_branch_id) ??
      stringFromUnknown(ev.branch_id) ??
      stringFromUnknown(result?.target_branch_id) ??
      stringFromUnknown(result?.targetBranchId),
    eventCount: ev.event_ids?.length,
  };
}

export function auxiliaryBranchSessionIdFromEvent(
  ev: OverseerEvent,
  result: Record<string, unknown> | null,
): string | null {
  return (
    stringFromUnknown(ev.auxiliary_session_id) ??
    stringFromUnknown(ev.auxiliary_branch_id) ??
    stringFromUnknown(ev.branch_session_id) ??
    stringFromUnknown(result?.auxiliary_session_id) ??
    stringFromUnknown(result?.auxiliary_branch_id) ??
    stringFromUnknown(result?.branch_session_id) ??
    stringFromUnknown(result?.session_id) ??
    stringFromUnknown(ev.branch_id) ??
    null
  );
}

export function overseerAuxiliaryStatus(
  phase: OverseerEvent["phase"],
): AuxiliaryChatBubble["status"] {
  if (RUNNING_PHASES.has(phase)) return "running";
  if (SKIPPED_PHASES.has(phase)) return "skipped";
  if (ERROR_PHASES.has(phase)) return "error";
  return "done";
}

export function overseerAuxiliarySummary(
  ev: OverseerEvent,
  result: Record<string, unknown> | null,
): string {
  if (ev.phase === "start" || ev.phase === "started") {
    return "Loaded the worker context and started watching this turn.";
  }
  if (ev.phase === "context_built") {
    return "Built the wake context from the worker state.";
  }
  if (ev.phase === "internal_agent_initialized") {
    return "Started the Overseer's private runtime.";
  }
  if (ev.phase === "model_request_started") {
    return "Sent the wake context to the Overseer model.";
  }
  if (ev.phase === "model_request_completed") {
    return "Received the Overseer model response.";
  }
  if (ev.phase === "tool_completed") {
    const toolName = stringFromUnknown(ev.tool_name) ?? "tool";
    return `Overseer used ${toolName}.`;
  }
  if (ev.phase === "decision_ready") {
    const interventions = numberFromUnknown(ev.interventions) ?? 0;
    const mutations = numberFromUnknown(ev.scaffold_mutations) ?? 0;
    if (interventions > 0 || mutations > 0) {
      return `Prepared ${interventions} intervention${interventions === 1 ? "" : "s"} and ${mutations} scaffold mutation${mutations === 1 ? "" : "s"}.`;
    }
    return "Finished deciding; no intervention needed yet.";
  }
  if (ev.phase === "apply_started") {
    return "Applying the Overseer decision to the worker context.";
  }
  if (ev.phase === "skip") {
    return stringFromUnknown(ev.reason) ?? "Checked the worker context and stayed quiet.";
  }
  if (ERROR_PHASES.has(ev.phase)) {
    return stringFromUnknown(ev.error) ?? "Overseer failed while inspecting the turn.";
  }
  const interventions = numberFromUnknown(result?.applied_interventions) ?? 0;
  const blocked = Boolean(result?.blocked);
  if (blocked) return "Blocked the worker after inspecting its context.";
  if (interventions > 0) {
    return `Applied ${interventions} intervention${interventions === 1 ? "" : "s"} to the worker context.`;
  }
  return "Reviewed the worker context and let the turn continue.";
}

export function overseerAuxiliaryDetail(
  ev: OverseerEvent,
  result: Record<string, unknown> | null,
): string | null {
  const kind = stringFromUnknown(ev.kind) ?? "wake";
  const durationMs = numberFromUnknown(ev.duration_ms);
  const pieces = [kind];
  const hop = numberFromUnknown(ev.hop);
  const toolCount = numberFromUnknown(ev.tool_count);
  const toolName = stringFromUnknown(ev.tool_name);
  const model = stringFromUnknown(ev.model);
  const provider = stringFromUnknown(ev.provider);
  const promptChars = numberFromUnknown(ev.prompt_chars);
  const responseType = stringFromUnknown(ev.response_type);
  if (hop != null) pieces.push(`hop ${hop}`);
  if (toolCount != null) pieces.push(`${toolCount} tools`);
  if (toolName != null) pieces.push(toolName);
  if (provider != null || model != null) {
    pieces.push([provider, model].filter(Boolean).join(":"));
  }
  if (promptChars != null) pieces.push(`${promptChars.toLocaleString()} chars`);
  if (responseType != null) pieces.push(responseType);
  const clearedTools = numberFromUnknown(result?.cleared_tool_calls) ?? 0;
  const clearedNotifications =
    numberFromUnknown(result?.cleared_notifications) ?? 0;
  if (clearedTools > 0) pieces.push(`${clearedTools} tools cleared`);
  if (clearedNotifications > 0) {
    pieces.push(`${clearedNotifications} notes cleared`);
  }
  if (durationMs != null) pieces.push(`${durationMs}ms`);
  return pieces.join(" · ");
}

export function upsertAuxiliaryBubble(
  prev: AuxiliaryChatBubble[],
  bubble: AuxiliaryChatBubble,
): AuxiliaryChatBubble[] {
  const index = prev.findIndex((item) => item.id === bubble.id);
  if (index < 0) return [...prev, bubble];
  const next = prev.slice();
  next[index] = {
    ...next[index],
    ...bubble,
    timestamp: Math.min(next[index]!.timestamp, bubble.timestamp),
  };
  return next;
}
