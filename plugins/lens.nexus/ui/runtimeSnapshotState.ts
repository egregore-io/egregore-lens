import { createRuntimeReportState, reduceRuntimeReport, type RuntimeReportBinding, type RuntimeReportState } from "./runtimeReportState";
import { parseRuntimeSnapshotFrame, type RuntimeSnapshotRow } from "./runtimeSnapshot";
import { isLivePresence } from "./model";
import { nextCompactionEpoch } from "./sessionStreamStore";

export type RuntimeSnapshotState = {
  phase: "awaitingSnapshot" | "ready" | "unavailable" | "disconnected";
  generation: number; sequence: number; subscriptionId: string;
  runtime?: RuntimeSnapshotRow; runtimes?: RuntimeSnapshotRow[]; report: RuntimeReportState; closed: boolean;
  /** True once a watch has been refused/unavailable/disconnected, latched across reconnect `connecting` until a fresh `ready` frame arrives. */
  awaitingRecovery?: boolean;
  /** Monotonic epoch of the most recent non-live/outage transition; vetoes older cached compaction starts after ready recovery. */
  compactionInvalidatedEpoch?: number;
  /**
   * Separately tracked fail-closed health observation for a valid, source-fenced
   * snapshot whose model report was rejected (e.g. regressed revision or omitted report).
   * Prevents retained positive roster state from hiding new `needs_setup`/`not_responding`
   * evidence or leaving model switching open until a fresh accepted ready frame arrives.
   */
  rejectedHealth?: { runtimeId: string; unhealthyReason?: string };
};

export function normalizeGatewayUrl(gatewayUrl: string): string {
  return gatewayUrl.trim().replace(/\/+$/, "");
}

/** Whether the watch last saw this runtime unwell; that stands until a fresh frame says otherwise. */
export function lastSeenUnwell(snapshot: RuntimeSnapshotState | undefined): boolean {
  if (!snapshot) return false;
  return Boolean(snapshot.rejectedHealth || (snapshot.runtime && !isSnapshotRuntimeLive(snapshot.runtime)));
}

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
  if (snapshot.rejectedHealth?.runtimeId === runtimeId) return false;
  const { observed, runtime } = snapshotRuntimeRow(runtimeId, snapshot);
  if (snapshot.phase === "ready") {
    return Boolean(runtime && isSnapshotRuntimeLive(runtime));
  }
  // The runtime report stream and exact-session catalog are independent reads:
  // allow pending/unavailable streams when no accepted snapshot has been
  // observed yet, but keep last-accepted unhealthy or absent/retired evidence
  // closed across reconnects and regressed snapshots until a fresh accepted
  // ready frame supersedes it.
  if (!observed) return true;
  return Boolean(runtime && isSnapshotRuntimeLive(runtime));
}

export function runtimeUnhealthyReason(
  runtimeId: string | undefined,
  snapshot: RuntimeSnapshotState | null | undefined,
): string | undefined {
  if (!runtimeId || !snapshot || snapshot.closed || snapshot.phase === "disconnected") return undefined;
  if (snapshot.rejectedHealth?.runtimeId === runtimeId && snapshot.rejectedHealth.unhealthyReason) {
    return snapshot.rejectedHealth.unhealthyReason;
  }
  const { runtime } = snapshotRuntimeRow(runtimeId, snapshot);
  return runtime ? unhealthyReasonForPresence(runtime.presence) : undefined;
}

export function createRuntimeSnapshotState(binding: RuntimeReportBinding): RuntimeSnapshotState {
  const normalized = { ...binding, gatewayUrl: normalizeGatewayUrl(binding.gatewayUrl) };
  return { phase: "awaitingSnapshot", generation: 0, sequence: 0, subscriptionId: "", report: createRuntimeReportState(normalized), closed: false, awaitingRecovery: false, compactionInvalidatedEpoch: 0 };
}

/**
 * A consumer's state when its watch is replaced after the reader closed
 *: the connection coordinates reset so the new watch's first
 * `connecting` is accepted, while the report high-water mark, the last
 * accepted roster and the recovery latch are kept. The mounted hook and the
 * shared watch hub both use this, so a late consumer keeps exactly what an
 * always-on consumer keeps.
 */
export function restartRuntimeSnapshotState(state: RuntimeSnapshotState): RuntimeSnapshotState {
  return { ...state, phase: "awaitingSnapshot", closed: false, generation: 0, sequence: 0, subscriptionId: "",
    report: { ...state.report, phase: "awaitingSnapshot" } };
}

/** The integration watch ID is checked by the hook. Socket generation is Lens transport
 * provenance, not a public native observer token. Snapshot sequence never replaces reportRevision.
 */
export function reduceRuntimeSnapshotState(state: RuntimeSnapshotState, value: unknown): RuntimeSnapshotState {
  if (!value || typeof value !== "object" || state.closed) return state;
  const event = value as Record<string, unknown>;
  const binding = state.report.binding;
  const expectedGateway = normalizeGatewayUrl(binding.gatewayUrl);
  if (typeof event.gatewayUrl !== "string" || normalizeGatewayUrl(event.gatewayUrl) !== expectedGateway || event.agentId !== binding.agentId) return state;
  if (event.kind === "closed") return { ...state, phase: "disconnected", closed: true, awaitingRecovery: true, compactionInvalidatedEpoch: nextCompactionEpoch() };
  const generation = event.connectionGeneration;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) return state;
  if (event.kind === "connecting") {
    if (generation <= state.generation || typeof event.subscriptionId !== "string" || !event.subscriptionId) return state;
    const awaitingRecovery = Boolean(
      state.awaitingRecovery || state.phase === "unavailable" || state.phase === "disconnected",
    );
    return { ...state, generation, sequence: 0, subscriptionId: event.subscriptionId,
      phase: "awaitingSnapshot", awaitingRecovery, report: reduceRuntimeReport(state.report, { type: "connect", binding }) };
  }
  if (generation !== state.generation || event.subscriptionId !== state.subscriptionId || !state.subscriptionId) return state;
  if (event.kind === "disconnected") return { ...state, phase: "disconnected", awaitingRecovery: true, compactionInvalidatedEpoch: nextCompactionEpoch() };
  if (event.kind !== "frame" || state.phase === "disconnected") return state;
  try {
    const frame = parseRuntimeSnapshotFrame(event.frame);
    if (frame.subscriptionId !== state.subscriptionId || frame.agentId !== binding.agentId || frame.sequence <= state.sequence) return state;
    if (frame.t === "runtime.unavailable") return { ...state, sequence: frame.sequence, phase: "unavailable", awaitingRecovery: true, compactionInvalidatedEpoch: nextCompactionEpoch() };
    const runtime = frame.runtimes.find(row => row.runtimeId === binding.runtimeId);
    const report = reduceRuntimeReport(state.report, { type: "snapshot", generation: state.report.generation, runtime: runtime ?? null });
    // Check explicit acceptance of the incoming report (not the inherited ready
    // phase) so regressed, conflicting, or report-dropping frames on the same
    // socket or after reconnect never overwrite the last accepted roster.
    const reportAccepted = report !== state.report && report.phase === "ready" && !report.invalid;
    if (!reportAccepted) {
      const incomingUnhealthyReason = runtime ? unhealthyReasonForPresence(runtime.presence) : undefined;
      const incomingUnhealthy = !runtime || !isSnapshotRuntimeLive(runtime);
      const alreadyObserved = state.runtime !== undefined || state.runtimes !== undefined;
      const priorReason =
        state.rejectedHealth?.runtimeId === binding.runtimeId
          ? state.rejectedHealth.unhealthyReason
          : undefined;
      const rejectedHealth =
        incomingUnhealthy || alreadyObserved
          ? {
              runtimeId: binding.runtimeId,
              ...(incomingUnhealthyReason || priorReason
                ? { unhealthyReason: incomingUnhealthyReason ?? priorReason }
                : {}),
            }
          : state.rejectedHealth;
      return {
        ...state,
        phase: "unavailable",
        awaitingRecovery: true,
        compactionInvalidatedEpoch: nextCompactionEpoch(),
        sequence: frame.sequence,
        report,
        rejectedHealth,
      };
    }
    const runtimes = frame.runtimes.map(row => row.runtimeId === binding.runtimeId ? { ...row, modelReport: report.report } : row);
    return {
      ...state,
      phase: "ready",
      awaitingRecovery: false,
      compactionInvalidatedEpoch: runtime && isSnapshotRuntimeLive(runtime)
        ? state.compactionInvalidatedEpoch : nextCompactionEpoch(),
      sequence: frame.sequence,
      report,
      runtimes,
      runtime: runtime ? { ...runtime, modelReport: report.report } : undefined,
      rejectedHealth: undefined,
    };
  } catch {
    return { ...state, phase: "unavailable", awaitingRecovery: true, compactionInvalidatedEpoch: nextCompactionEpoch() };
  }
}
