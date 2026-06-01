import type { OverseerEvent } from "@/ports";
import { hasNonEmptyValue, objectValue } from "./values";

export function isOverseerWakeEvent(event: OverseerEvent): boolean {
  const text = overseerEventSearchText(event);
  return (
    event.phase === "start" ||
    event.phase === "end" ||
    text.includes("wake") ||
    text.includes("cadence") ||
    text.includes("complete")
  );
}

export function isOverseerInterventionEvent(event: OverseerEvent): boolean {
  const text = overseerEventSearchText(event);
  if (text.includes("intervention") || text.includes("steer")) return true;
  const result = objectValue(event.result);
  if (!result) return false;
  return Boolean(
    hasNonEmptyValue(result.applied_interventions) ||
    hasNonEmptyValue(result.interventions) ||
    hasNonEmptyValue(result.applied_notes) ||
    hasNonEmptyValue(result.applied_goals) ||
    hasNonEmptyValue(result.cleared_tool_calls) ||
    hasNonEmptyValue(result.cleared_notifications),
  );
}

export function isOverseerBreakpointEvent(event: OverseerEvent): boolean {
  const text = overseerEventSearchText(event);
  const result = objectValue(event.result);
  return (
    text.includes("break") ||
    text.includes("pause") ||
    text.includes("block") ||
    text.includes("boundary") ||
    Boolean(result?.blocked)
  );
}

export function overseerEventSearchText(event: OverseerEvent): string {
  return [
    event.phase,
    event.kind,
    event.reason,
    event.error,
    event.trigger_id,
    event.run_id,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}
