import { parseRuntimeModelReport, type RuntimeModelReport } from "./runtimeTelemetry";

export type RuntimeReportBinding = { gatewayUrl: string; agentId: string; runtimeId: string };
export type RuntimeReportState = {
  binding: RuntimeReportBinding;
  generation: number;
  phase: "awaitingSnapshot" | "ready" | "disconnected";
  revision: number;
  report?: RuntimeModelReport;
  /**
   * T-562: Last accepted immutable model report for the current present runtime,
   * retained separately from `report` across omitted-report frames so an exact
   * replay at the same revision can recover without allowing conflicting content.
   * Cleared when the runtime is absent/retired or the high-water mark advances on error.
   */
  lastAcceptedReport?: RuntimeModelReport;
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
  if (!runtime) return { ...state, phase: "ready", report: undefined, lastAcceptedReport: undefined, invalid: false };
  if (runtime.runtimeId !== state.binding.runtimeId || runtime.agentId !== state.binding.agentId) return state;
  const wire = runtime.modelReport;
  if (wire == null) {
    if (action.type === "update" && state.revision > 0) return state;
    return {
      ...state,
      phase: "ready",
      report: undefined,
      lastAcceptedReport: state.lastAcceptedReport ?? state.report,
      invalid: state.revision > 0,
    };
  }
  const rawRevision = typeof wire === "object" ? (wire as Record<string, unknown>).reportRevision : undefined;
  const revision = typeof rawRevision === "number" && Number.isSafeInteger(rawRevision) && rawRevision > 0 ? rawRevision : undefined;
  if (revision !== undefined && (revision < state.revision || (revision === state.revision && action.type === "update"))) return state;
  try {
    const report = parseRuntimeModelReport(wire);
    if (report.reportRevision === state.revision) {
      // Reconnect or post-omission snapshot can re-establish the exact same immutable
      // report for the current present runtime, never replace its contents or resurrect
      // a runtime after absence.
      const accepted = state.report ?? state.lastAcceptedReport;
      if (
        !accepted ||
        accepted.reportRevision !== report.reportRevision ||
        JSON.stringify(report) !== JSON.stringify(accepted)
      ) {
        return state;
      }
      return { ...state, phase: "ready", report, lastAcceptedReport: report, invalid: false };
    }
    return { ...state, phase: "ready", revision: report.reportRevision, report, lastAcceptedReport: report, invalid: false };
  } catch {
    // Keep the high-water mark; invalid evidence must not revive an older valid snapshot.
    const nextRevision = Math.max(state.revision, revision ?? 0);
    return {
      ...state,
      phase: "ready",
      revision: nextRevision,
      report: undefined,
      lastAcceptedReport: nextRevision > state.revision ? undefined : (state.lastAcceptedReport ?? state.report),
      invalid: true,
    };
  }
}
