import { createRuntimeReportState, reduceRuntimeReport, type RuntimeReportBinding, type RuntimeReportState } from "./runtimeReportState";
import { parseRuntimeSnapshotFrame, type RuntimeSnapshotRow } from "./runtimeSnapshot";
import { isLivePresence } from "./model";

export type RuntimeSnapshotState = {
  phase: "awaitingSnapshot" | "ready" | "unavailable" | "disconnected";
  generation: number; sequence: number; subscriptionId: string;
  runtime?: RuntimeSnapshotRow; runtimes?: RuntimeSnapshotRow[]; report: RuntimeReportState; closed: boolean;
  retainedUnhealthy?: Readonly<Record<string, RuntimeSnapshotRow["presence"]>>;
};

function isSnapshotRuntimeLive(runtime: RuntimeSnapshotRow): boolean {
  return runtime.active && isLivePresence(runtime.presence) && runtime.stoppedAt == null;
}

function snapshotRuntimeRow(
  runtimeId: string,
  snapshot: RuntimeSnapshotState | null | undefined,
): { observed: boolean; runtime?: RuntimeSnapshotRow } {
  if (!snapshot) return { observed: false };
  if (snapshot.runtimes !== undefined) {
    return { observed: true, runtime: snapshot.runtimes.find(row => row.runtimeId === runtimeId) };
  }
  if (snapshot.runtime !== undefined) {
    return { observed: true, runtime: snapshot.runtime.runtimeId === runtimeId ? snapshot.runtime : undefined };
  }
  return { observed: false };
}

function unhealthyReasonForPresence(presence: RuntimeSnapshotRow["presence"] | undefined): string | undefined {
  if (presence === "needs_setup") return "Agent needs setup before changing models.";
  if (presence === "not_responding") return "Agent is not responding.";
  return undefined;
}

export function catalogRuntimeCurrent(
  runtimeId: string,
  snapshot: RuntimeSnapshotState | null | undefined,
): boolean {
  if (!snapshot) return true;
  if (snapshot.closed || snapshot.phase === "disconnected") return false;
  const { observed, runtime } = snapshotRuntimeRow(runtimeId, snapshot);
  if (snapshot.phase === "ready") {
    return Boolean(runtime && isSnapshotRuntimeLive(runtime));
  }
  // The runtime report stream and exact-session catalog are independent reads:
  // allow pending/unavailable streams when no negative health or retirement
  // observation exists for this runtime, but retain known blocks across
  // reconnects and regressed snapshots until fresh live evidence supersedes them.
  if (snapshot.retainedUnhealthy && Object.prototype.hasOwnProperty.call(snapshot.retainedUnhealthy, runtimeId)) {
    return false;
  }
  if (!observed) return true;
  return Boolean(runtime && isSnapshotRuntimeLive(runtime));
}

export function runtimeUnhealthyReason(
  runtimeId: string | undefined,
  snapshot: RuntimeSnapshotState | null | undefined,
): string | undefined {
  if (!runtimeId || !snapshot || snapshot.closed || snapshot.phase === "disconnected") return undefined;
  const { runtime } = snapshotRuntimeRow(runtimeId, snapshot);
  const direct = runtime ? unhealthyReasonForPresence(runtime.presence) : undefined;
  if (direct) return direct;
  if (snapshot.phase !== "ready" && snapshot.retainedUnhealthy
    && Object.prototype.hasOwnProperty.call(snapshot.retainedUnhealthy, runtimeId)) {
    return unhealthyReasonForPresence(snapshot.retainedUnhealthy[runtimeId]);
  }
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
    const runtimes = frame.runtimes.map(row => row.runtimeId === binding.runtimeId ? { ...row, modelReport: report.report } : row);
    const { retainedUnhealthy: prevUnhealthy, ...base } = state;
    const retainedUnhealthy: Record<string, RuntimeSnapshotRow["presence"]> = {};
    if (phase !== "ready" && prevUnhealthy) {
      Object.assign(retainedUnhealthy, prevUnhealthy);
    }
    for (const row of runtimes) {
      if (!isSnapshotRuntimeLive(row)) {
        retainedUnhealthy[row.runtimeId] = row.presence;
      }
    }
    return {
      ...base,
      phase,
      sequence: frame.sequence,
      report,
      runtimes,
      runtime: runtime ? { ...runtime, modelReport: report.report } : undefined,
      ...(Object.keys(retainedUnhealthy).length > 0 ? { retainedUnhealthy } : {}),
    };
  } catch {
    return { ...state, phase: "unavailable" };
  }
}
