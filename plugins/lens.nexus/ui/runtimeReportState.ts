import { parseRuntimeModelReport, type RuntimeModelReport } from "./runtimeTelemetry";

export type RuntimeReportBinding = { gatewayUrl: string; agentId: string; runtimeId: string };
export type RuntimeReportState = {
  binding: RuntimeReportBinding;
  generation: number;
  phase: "awaitingSnapshot" | "ready" | "disconnected";
  revision: number;
  report?: RuntimeModelReport;
  invalid: boolean;
};
type RuntimeRow = { agentId: string; runtimeId: string; modelReport?: unknown };
export type RuntimeReportAction =
  | { type: "connect"; binding: RuntimeReportBinding }
  | { type: "disconnect" }
  | { type: "snapshot"; generation: number; runtime: RuntimeRow | null }
  | { type: "update"; generation: number; runtime: RuntimeRow };
export function createRuntimeReportState(binding: RuntimeReportBinding): RuntimeReportState {
  return { binding, generation: 0, phase: "awaitingSnapshot", revision: 0, invalid: false };
}
const sameBinding = (a: RuntimeReportBinding, b: RuntimeReportBinding) =>
  a.gatewayUrl === b.gatewayUrl && a.agentId === b.agentId && a.runtimeId === b.runtimeId;

/** Pure adapter reducer. A connection owner maps the actual canonical transport into these
 * actions; names here are NOT WebSocket event names. No tab has execution authority.
 */
export function reduceRuntimeReport(state: RuntimeReportState, action: RuntimeReportAction): RuntimeReportState {
  if (action.type === "connect") {
    const next = sameBinding(state.binding, action.binding) ? state : createRuntimeReportState(action.binding);
    return { ...next, generation: state.generation + 1, phase: "awaitingSnapshot" };
  }
  if (action.type === "disconnect") return { ...state, generation: state.generation + 1, phase: "disconnected" };
  if (action.generation !== state.generation || state.phase === "disconnected"
      || (action.type === "update" && state.phase !== "ready")) return state;
  const runtime = action.runtime;
  if (!runtime) return { ...state, phase: "ready", report: undefined, invalid: false };
  if (runtime.runtimeId !== state.binding.runtimeId || runtime.agentId !== state.binding.agentId) return state;
  const wire = runtime.modelReport;
  if (wire == null) {
    if (action.type === "update" && state.revision > 0) return state;
    return { ...state, phase: "ready", report: undefined, invalid: state.revision > 0 };
  }
  const rawRevision = typeof wire === "object" ? (wire as Record<string, unknown>).reportRevision : undefined;
  const revision = typeof rawRevision === "number" && Number.isSafeInteger(rawRevision) && rawRevision > 0 ? rawRevision : undefined;
  if (revision !== undefined && (revision < state.revision || (revision === state.revision && action.type === "update"))) return state;
  try {
    const report = parseRuntimeModelReport(wire);
    if (report.reportRevision === state.revision) {
      // Reconnect can re-establish the same immutable snapshot, never replace its contents.
      if (!state.report || JSON.stringify(report) !== JSON.stringify(state.report)) return state;
      return { ...state, phase: "ready" };
    }
    return { ...state, phase: "ready", revision: report.reportRevision, report, invalid: false };
  } catch {
    // Keep the high-water mark; invalid evidence must not revive an older valid snapshot.
    return { ...state, phase: "ready", revision: Math.max(state.revision, revision ?? 0), report: undefined, invalid: true };
  }
}
