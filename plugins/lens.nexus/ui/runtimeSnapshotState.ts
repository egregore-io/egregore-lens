import { createRuntimeReportState, reduceRuntimeReport, type RuntimeReportBinding, type RuntimeReportState } from "./runtimeReportState";
import { parseRuntimeSnapshotFrame, type RuntimeSnapshotRow } from "./runtimeSnapshot";
import { isLivePresence } from "./model";

export type RuntimeSnapshotState = {
  phase: "awaitingSnapshot" | "ready" | "unavailable" | "disconnected";
  generation: number; sequence: number; subscriptionId: string;
  runtime?: RuntimeSnapshotRow; runtimes?: RuntimeSnapshotRow[]; report: RuntimeReportState; closed: boolean;
};

export function catalogRuntimeCurrent(
  runtimeId: string,
  snapshot: RuntimeSnapshotState | null | undefined,
): boolean {
  if (snapshot?.closed || snapshot?.phase === "disconnected") return false;
  // The runtime report stream and exact-session catalog are independent reads.
  // Only a complete live roster can establish that this runtime has retired.
  if (snapshot?.phase !== "ready") return true;
  const runtime = snapshot.runtimes
    ? snapshot.runtimes.find(row => row.runtimeId === runtimeId)
    : snapshot.runtime;
  return runtime?.runtimeId === runtimeId && runtime.active && isLivePresence(runtime.presence) && runtime.stoppedAt == null;
}

export function runtimeUnhealthyReason(
  runtimeId: string | undefined,
  snapshot: RuntimeSnapshotState | null | undefined,
): string | undefined {
  if (!runtimeId || snapshot?.phase !== "ready" || snapshot.closed) return undefined;
  const runtime = snapshot.runtimes
    ? snapshot.runtimes.find(row => row.runtimeId === runtimeId)
    : snapshot.runtime;
  if (!runtime || runtime.runtimeId !== runtimeId) return undefined;
  if (runtime.presence === "needs_setup") return "Agent needs setup before changing models.";
  if (runtime.presence === "not_responding") return "Agent is not responding.";
  return undefined;
}
export function createRuntimeSnapshotState(binding: RuntimeReportBinding): RuntimeSnapshotState {
  return { phase: "awaitingSnapshot", generation: 0, sequence: 0, subscriptionId: "", report: createRuntimeReportState({ ...binding }), closed: false };
}

/** The integration watch ID is checked by the hook. Socket generation is Lens transport
 * provenance, not a public native observer token. Snapshot sequence never replaces reportRevision.
 */
export function reduceRuntimeSnapshotState(state: RuntimeSnapshotState, value: unknown): RuntimeSnapshotState {
  if (!value || typeof value !== "object" || state.closed) return state;
  const event = value as Record<string, unknown>;
  const binding = state.report.binding;
  if (event.gatewayUrl !== binding.gatewayUrl || event.agentId !== binding.agentId) return state;
  if (event.kind === "closed") return { ...state, phase: "disconnected", closed: true };
  const generation = event.connectionGeneration;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) return state;
  if (event.kind === "connecting") {
    if (generation <= state.generation || typeof event.subscriptionId !== "string" || !event.subscriptionId) return state;
    return { ...state, generation, sequence: 0, subscriptionId: event.subscriptionId,
      phase: "awaitingSnapshot", report: reduceRuntimeReport(state.report, { type: "connect", binding }) };
  }
  if (generation !== state.generation || event.subscriptionId !== state.subscriptionId || !state.subscriptionId) return state;
  if (event.kind === "disconnected") return { ...state, phase: "disconnected" };
  if (event.kind !== "frame" || state.phase === "disconnected") return state;
  try {
    const frame = parseRuntimeSnapshotFrame(event.frame);
    if (frame.subscriptionId !== state.subscriptionId || frame.agentId !== binding.agentId || frame.sequence <= state.sequence) return state;
    if (frame.t === "runtime.unavailable") return { ...state, sequence: frame.sequence, phase: "unavailable" };
    const runtime = frame.runtimes.find(row => row.runtimeId === binding.runtimeId);
    const report = reduceRuntimeReport(state.report, { type: "snapshot", generation: state.report.generation, runtime: runtime ?? null });
    // A reconnect snapshot cannot make a regressed/conflicting report current.
    const phase = runtime?.modelReport && report.phase !== "ready" ? "unavailable" : "ready";
    return { ...state, phase, sequence: frame.sequence, report,
      runtimes: frame.runtimes.map(row => row.runtimeId === binding.runtimeId ? { ...row, modelReport: report.report } : row),
      runtime: runtime ? { ...runtime, modelReport: report.report } : undefined };
  } catch {
    return { ...state, phase: "unavailable" };
  }
}
