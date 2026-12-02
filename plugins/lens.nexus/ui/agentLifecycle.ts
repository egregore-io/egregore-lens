// T-795 exact-target operator agent lifecycle (Restart, Stop, Resume).
// Contract: Nexus 54fee9fe / 2d99d912 (t795-lens-contract.md).
// - POST /api/v1/agents/:agentId/lifecycle { sessionId, action } -> 202 generic receipt
// - GET  /api/v1/agents/:agentId/lifecycle/:commandId?sessionId=... -> RuntimeLifecycleStatus
// - No RSS / memoryFreed / result fields exist in this contract.
// - Never infer Ready from 202 / done / resumed; canonical runtime/model evidence owns readiness.

import type { NexusMember, NexusRuntime, NexusStatus, NexusSupervisionReport } from "./model";
import { isLivePresence } from "./model";
import { normalizeGatewayUrl } from "./runtimeSnapshotState";

export type RuntimeLifecycleAction = "restart" | "stop" | "resume";

export type RuntimeLifecycleJournalStatus =
  | "pending"
  | "claimed"
  | "done"
  | "error";

export type RuntimeLifecyclePhase =
  | "queued"
  | "waiting_for_idle"
  | "stopping"
  | "resuming"
  | "stopped"
  | "resumed"
  | "failed"
  | "unknown"
  | "cancelled";

export type RuntimeLifecycleReason =
  | "busy"
  | "pending_input"
  | "draft_present"
  | "unobservable"
  | "subagents"
  | "approval_pending"
  | "operator_stopped"
  | "not_running"
  | "invalid_native_identity"
  | "ownership_changed"
  | "exit_unconfirmed"
  | "outcome_unconfirmed"
  | "wait_timed_out"
  | "shutdown"
  | "superseded"
  | "resume_failed";

export type RuntimeLifecycleReceipt = {
  commandId: string;
  status: RuntimeLifecycleJournalStatus;
  createdAt: number;
  revision: number;
  seq: number;
  sessionId?: string | null;
};

export type RuntimeLifecycleStatus = {
  commandId: string;
  agentId: string;
  sessionId: string;
  action: RuntimeLifecycleAction;
  phase: RuntimeLifecyclePhase;
  reason?: RuntimeLifecycleReason | null;
  revision: number;
};

export type AgentLifecycleTarget = Readonly<{
  gatewayUrl: string;
  agentId: string;
  sessionId: string;
}>;

export type AgentLifecycleOperation = Readonly<{
  gatewayUrl: string;
  agentId: string;
  sessionId: string;
  action: RuntimeLifecycleAction;
  idempotencyKey: string;
  commandId: string | null;
  receiptStatus: RuntimeLifecycleJournalStatus | null;
  phase: RuntimeLifecyclePhase;
  reason: RuntimeLifecycleReason | null;
  /** Highest applied status revision (-1 before first GET status response). */
  revision: number;
  submitting: boolean;
  error: string | null;
  updatedAt: number;
}>;

export type AgentLifecycleAvailability = Readonly<{
  authorized: boolean;
  target: AgentLifecycleTarget | null;
  isOperatorStopped: boolean;
  isStopped: boolean;
  canRestart: boolean;
  canStop: boolean;
  canResume: boolean;
}>;

export type AgentLifecycleDisplay = Readonly<{
  shortLabel: string;
  detailLabel: string;
  tone: "active" | "waiting" | "done" | "warn" | "error";
  isActive: boolean;
}>;

const VALID_ACTIONS: ReadonlySet<string> = new Set([
  "restart",
  "stop",
  "resume",
]);

const VALID_JOURNAL_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "claimed",
  "done",
  "error",
]);

const VALID_PHASES: ReadonlySet<string> = new Set([
  "queued",
  "waiting_for_idle",
  "stopping",
  "resuming",
  "stopped",
  "resumed",
  "failed",
  "unknown",
  "cancelled",
]);

const TERMINAL_PHASES: ReadonlySet<RuntimeLifecyclePhase> = new Set([
  "stopped",
  "resumed",
  "failed",
  "unknown",
  "cancelled",
]);

const VALID_REASONS: ReadonlySet<string> = new Set([
  "busy",
  "pending_input",
  "draft_present",
  "unobservable",
  "subagents",
  "approval_pending",
  "operator_stopped",
  "not_running",
  "invalid_native_identity",
  "ownership_changed",
  "exit_unconfirmed",
  "outcome_unconfirmed",
  "wait_timed_out",
  "shutdown",
  "superseded",
  "resume_failed",
]);

const REASON_LABELS: Readonly<Record<RuntimeLifecycleReason, string>> = {
  busy: "active turn in progress",
  pending_input: "pending input queued",
  draft_present: "unsent draft in terminal",
  unobservable: "terminal state unobservable",
  subagents: "subagents still running",
  approval_pending: "approval pending",
  operator_stopped: "stopped by operator",
  not_running: "agent is not running — use Resume",
  invalid_native_identity: "native session identity mismatch",
  ownership_changed: "runtime ownership changed",
  exit_unconfirmed: "process exit unconfirmed",
  outcome_unconfirmed: "operation outcome unconfirmed",
  wait_timed_out: "timed out waiting for idle",
  shutdown: "daemon shutting down",
  superseded: "cancelled by Stop",
  resume_failed: "failed to resume session",
};

export function isTerminalLifecyclePhase(
  phase: RuntimeLifecyclePhase,
): boolean {
  return TERMINAL_PHASES.has(phase);
}

export function isActiveLifecyclePhase(phase: RuntimeLifecyclePhase): boolean {
  return !TERMINAL_PHASES.has(phase);
}

/**
 * UI write gating strictly requires a backend-verified human Admin principal
 * with `agent:lifecycle` (or covering `admin:*`) scope. `writeAuthenticated`
 * alone is NEVER sufficient.
 */
export function canUseAgentLifecycleControls(
  status: NexusStatus | null | undefined,
): boolean {
  return (
    status?.connected === true && status.agentLifecycleAuthorized === true
  );
}

export function agentLifecycleTargetKey(
  gatewayUrl: string,
  agentId: string,
  sessionId: string,
): string {
  return `${normalizeGatewayUrl(gatewayUrl)}\0${agentId}\0${sessionId}`;
}

export function isValidLifecycleToken(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    return false;
  }
  if (value !== value.trim()) return false;
  for (let idx = 0; idx < value.length; idx += 1) {
    const code = value.charCodeAt(idx);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

export function generateLifecycleIdempotencyKey(
  action: RuntimeLifecycleAction,
): string {
  const randomPart =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `lens-lc-${action}-${randomPart}`;
}

export function exactRuntimeForAgentLifecycle(
  member: Pick<NexusMember, "agentId" | "sessionId"> | null | undefined,
  runtimes: readonly NexusRuntime[] | null | undefined,
): NexusRuntime | null {
  const agentId = member?.agentId?.trim() ?? "";
  const sessionId = member?.sessionId?.trim() ?? "";
  if (!agentId || !sessionId || !runtimes?.length) return null;
  return (
    runtimes.find(
      (row) => row.agentId === agentId && row.runtimeId === sessionId,
    ) ?? null
  );
}

export function isOperatorStoppedRuntime(
  runtime:
    | { supervisionReport?: NexusSupervisionReport | null }
    | null
    | undefined,
): boolean {
  return runtime?.supervisionReport?.reason === "operator_stop";
}

export function isRuntimeLiveForLifecycle(
  member: Pick<NexusMember, "presence"> | null | undefined,
  runtime:
    | (Pick<NexusRuntime, "active" | "presence" | "stoppedAt" | "supervisionReport">)
    | null
    | undefined,
): boolean {
  if (runtime) {
    if (isOperatorStoppedRuntime(runtime)) return false;
    if (runtime.active === false) return false;
    if (runtime.stoppedAt != null) return false;
    return isLivePresence(runtime.presence);
  }
  return Boolean(member && isLivePresence(member.presence));
}

export function isRuntimeStoppedOrOffline(
  member: Pick<NexusMember, "presence"> | null | undefined,
  runtime:
    | (Pick<NexusRuntime, "active" | "presence" | "stoppedAt" | "supervisionReport">)
    | null
    | undefined,
): boolean {
  if (runtime) {
    if (isOperatorStoppedRuntime(runtime)) return true;
    if (runtime.active === false) return true;
    if (runtime.stoppedAt != null) return true;
    return !isLivePresence(runtime.presence);
  }
  return Boolean(member && !isLivePresence(member.presence));
}

export function resolveAgentLifecycleTarget(
  gatewayUrl: string | null | undefined,
  member: Pick<NexusMember, "agentId" | "sessionId" | "kind" | "agent"> | null | undefined,
): AgentLifecycleTarget | null {
  if (!member) return null;
  if (member.kind === "human" || member.agent === "human") return null;
  const normalizedGateway = normalizeGatewayUrl(gatewayUrl ?? "");
  const agentId = member.agentId?.trim() ?? "";
  const sessionId = member.sessionId?.trim() ?? "";
  if (
    !normalizedGateway ||
    !isValidLifecycleToken(agentId) ||
    !isValidLifecycleToken(sessionId)
  ) {
    return null;
  }
  return {
    gatewayUrl: normalizedGateway,
    agentId,
    sessionId,
  };
}

export function resolveAgentLifecycleAvailability(options: {
  status: NexusStatus | null | undefined;
  offline: boolean;
  member: Pick<NexusMember, "agentId" | "sessionId" | "kind" | "agent" | "presence"> | null | undefined;
  runtime:
    | (Pick<NexusRuntime, "active" | "presence" | "stoppedAt" | "supervisionReport">)
    | null
    | undefined;
  operation?: AgentLifecycleOperation | null;
}): AgentLifecycleAvailability {
  const { status, offline, member, runtime, operation } = options;
  const authorized = !offline && canUseAgentLifecycleControls(status);
  const target = authorized
    ? resolveAgentLifecycleTarget(status?.gatewayUrl, member)
    : null;
  const isOperatorStopped = isOperatorStoppedRuntime(runtime);
  const isStopped = isRuntimeStoppedOrOffline(member, runtime);

  if (!authorized || !target) {
    return {
      authorized: false,
      target: null,
      isOperatorStopped,
      isStopped,
      canRestart: false,
      canStop: false,
      canResume: false,
    };
  }

  const opActive = Boolean(operation && isActiveLifecyclePhase(operation.phase));
  const restartInFlight = opActive && operation?.action === "restart";
  const stopInFlight = opActive && operation?.action === "stop";
  const resumeInFlight = opActive && operation?.action === "resume";

  // Stopped/offline targets expose Resume as a guarded attempt (never claiming
  // guaranteed resumability) and omit Restart (cold target refuses with not_running).
  const effectivelyStopped =
    operation?.phase === "stopped" ||
    (isStopped && !restartInFlight && !resumeInFlight);

  const canResume = effectivelyStopped && !resumeInFlight && !stopInFlight;
  const canRestart = !effectivelyStopped && !opActive;
  // Stop runs independently of the serial launch lane so it can preempt and
  // cancel an opening or waiting Restart (yielding cancelled/superseded).
  const canStop =
    (!effectivelyStopped || restartInFlight) && !stopInFlight && !resumeInFlight;

  return {
    authorized: true,
    target,
    isOperatorStopped,
    isStopped: effectivelyStopped,
    canRestart,
    canStop,
    canResume,
  };
}

export function lifecycleReasonLabel(
  reason: RuntimeLifecycleReason | null | undefined,
): string | null {
  return reason ? (REASON_LABELS[reason] ?? null) : null;
}

export function formatAgentLifecycleStatus(
  operation: AgentLifecycleOperation | null | undefined,
): AgentLifecycleDisplay | null {
  if (!operation) return null;
  const reasonText = lifecycleReasonLabel(operation.reason);
  const actionTitle =
    operation.action === "restart"
      ? "Restart"
      : operation.action === "stop"
        ? "Stop"
        : "Resume";

  switch (operation.phase) {
    case "queued":
      return {
        shortLabel:
          operation.action === "restart"
            ? "Restarting…"
            : operation.action === "stop"
              ? "Stopping…"
              : "Resuming…",
        detailLabel:
          operation.action === "restart"
            ? "Restarting… (queued)"
            : operation.action === "stop"
              ? "Stopping… (queued)"
              : "Resuming… (queued)",
        tone: "active",
        isActive: true,
      };
    case "waiting_for_idle":
      return {
        shortLabel: "Restarting…",
        detailLabel: reasonText
          ? `Restarting… waiting for idle (${reasonText})`
          : "Restarting… waiting for idle",
        tone: "waiting",
        isActive: true,
      };
    case "stopping":
      return {
        shortLabel:
          operation.action === "restart" ? "Restarting…" : "Stopping…",
        detailLabel:
          operation.action === "restart"
            ? "Restarting… stopping runtime"
            : "Stopping runtime…",
        tone: "active",
        isActive: true,
      };
    case "resuming":
      return {
        shortLabel:
          operation.action === "restart" ? "Restarting…" : "Resuming…",
        detailLabel:
          operation.action === "restart"
            ? "Restarting… resuming session"
            : "Resuming session…",
        tone: "active",
        isActive: true,
      };
    case "stopped":
      return {
        shortLabel: "Stopped",
        detailLabel: reasonText ? `Stopped (${reasonText})` : "Stopped by operator",
        tone: "done",
        isActive: false,
      };
    case "resumed":
      // Never infer Ready from resumed; canonical runtime/model evidence owns readiness.
      return {
        shortLabel:
          operation.action === "restart"
            ? "Restarted — awaiting runtime"
            : "Rebound — awaiting runtime",
        detailLabel:
          operation.action === "restart"
            ? "Restarted — awaiting live runtime evidence"
            : "Session rebound — awaiting live runtime evidence",
        tone: "done",
        isActive: false,
      };
    case "cancelled":
      return {
        shortLabel:
          operation.reason === "superseded"
            ? "Cancelled by Stop"
            : `${actionTitle} cancelled`,
        detailLabel: reasonText
          ? `${actionTitle} cancelled (${reasonText})`
          : `${actionTitle} cancelled`,
        tone: "warn",
        isActive: false,
      };
    case "unknown":
      return {
        shortLabel: `${actionTitle} outcome unknown`,
        detailLabel: operation.error
          ? `${actionTitle} outcome unknown: ${operation.error}`
          : reasonText
            ? `${actionTitle} outcome unknown (${reasonText}) — check runtime before retrying`
            : `${actionTitle} outcome unknown — check runtime before retrying`,
        tone: "warn",
        isActive: false,
      };
    case "failed":
      return {
        shortLabel: `${actionTitle} failed`,
        detailLabel: reasonText
          ? `${actionTitle} failed: ${reasonText}`
          : operation.error
            ? `${actionTitle} failed: ${operation.error}`
            : `${actionTitle} failed`,
        tone: "error",
        isActive: false,
      };
  }
}

export function parseLifecycleReceipt(value: unknown): RuntimeLifecycleReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid lifecycle receipt payload");
  }
  const wire = value as Record<string, unknown>;
  if (!isValidLifecycleToken(wire.commandId)) {
    throw new Error("Invalid lifecycle receipt commandId");
  }
  if (typeof wire.status !== "string" || !VALID_JOURNAL_STATUSES.has(wire.status)) {
    throw new Error("Invalid lifecycle receipt status");
  }
  if (typeof wire.createdAt !== "number" || !Number.isSafeInteger(wire.createdAt)) {
    throw new Error("Invalid lifecycle receipt createdAt");
  }
  if (typeof wire.revision !== "number" || !Number.isSafeInteger(wire.revision) || wire.revision < 0) {
    throw new Error("Invalid lifecycle receipt revision");
  }
  if (typeof wire.seq !== "number" || !Number.isSafeInteger(wire.seq) || wire.seq < 0) {
    throw new Error("Invalid lifecycle receipt seq");
  }
  const sessionId = wire.sessionId;
  if (sessionId !== undefined && sessionId !== null && !isValidLifecycleToken(sessionId)) {
    throw new Error("Invalid lifecycle receipt sessionId");
  }
  return {
    commandId: wire.commandId,
    status: wire.status as RuntimeLifecycleJournalStatus,
    createdAt: wire.createdAt,
    revision: wire.revision,
    seq: wire.seq,
    ...(typeof sessionId === "string" ? { sessionId } : {}),
  };
}

export function parseLifecycleStatus(
  value: unknown,
  expected: {
    commandId: string;
    agentId: string;
    sessionId: string;
    action: RuntimeLifecycleAction;
  },
): RuntimeLifecycleStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid lifecycle status payload");
  }
  const wire = value as Record<string, unknown>;
  // Reject unexpected extra fields (including fabricated result / RSS / memoryFreed).
  const allowed = new Set([
    "commandId",
    "agentId",
    "sessionId",
    "action",
    "phase",
    "reason",
    "revision",
  ]);
  for (const key of Object.keys(wire)) {
    if (!allowed.has(key)) {
      throw new Error(`Unexpected lifecycle status field: ${key}`);
    }
  }
  if (wire.commandId !== expected.commandId) {
    throw new Error("Lifecycle status commandId mismatch");
  }
  if (wire.agentId !== expected.agentId) {
    throw new Error("Lifecycle status agentId mismatch");
  }
  if (wire.sessionId !== expected.sessionId) {
    throw new Error("Lifecycle status sessionId mismatch");
  }
  if (
    typeof wire.action !== "string" ||
    !VALID_ACTIONS.has(wire.action) ||
    wire.action !== expected.action
  ) {
    throw new Error("Lifecycle status action mismatch");
  }
  if (typeof wire.phase !== "string" || !VALID_PHASES.has(wire.phase)) {
    throw new Error("Invalid lifecycle status phase");
  }
  if (
    wire.reason !== undefined &&
    wire.reason !== null &&
    (typeof wire.reason !== "string" || !VALID_REASONS.has(wire.reason))
  ) {
    throw new Error("Invalid lifecycle status reason");
  }
  if (
    typeof wire.revision !== "number" ||
    !Number.isSafeInteger(wire.revision) ||
    wire.revision < 0
  ) {
    throw new Error("Invalid lifecycle status revision");
  }
  return {
    commandId: wire.commandId,
    agentId: wire.agentId,
    sessionId: wire.sessionId,
    action: wire.action as RuntimeLifecycleAction,
    phase: wire.phase as RuntimeLifecyclePhase,
    reason: (wire.reason ?? null) as RuntimeLifecycleReason | null,
    revision: wire.revision,
  };
}

export type LifecycleTransport = {
  submit(args: {
    agentId: string;
    sessionId: string;
    action: RuntimeLifecycleAction;
    idempotencyKey: string;
    expectedGatewayUrl: string;
    expectedOperator?: {
      localOperatorName: string;
      localOperatorProject: string;
    };
    expectedSourceGeneration?: string;
  }): Promise<unknown>;
  readStatus(args: {
    agentId: string;
    commandId: string;
    sessionId: string;
    action: RuntimeLifecycleAction;
    expectedGatewayUrl: string;
    expectedOperator?: {
      localOperatorName: string;
      localOperatorProject: string;
    };
    expectedSourceGeneration?: string;
  }): Promise<unknown>;
};

export type LifecycleAuthorityContext = {
  authorityKey: string;
  gatewayUrl: string;
  expectedOperator?: {
    localOperatorName: string;
    localOperatorProject: string;
  };
  expectedSourceGeneration?: string;
};

type PollHandle = {
  timer: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
  consecutiveErrors: number;
};

const ACTIVE_POLL_MS = 1_000;
const WAITING_POLL_MS = 2_000;
const MAX_CONSECUTIVE_POLL_ERRORS = 4;

type RuntimeFreshnessSnapshot = {
  live: boolean;
  startedAt: number | null;
  lastHeartbeat: number | null;
  reportRevision: number | null;
};

type OperationRuntimeBaseline = {
  baselineLive: boolean;
  baselineStartedAt: number | null;
  baselineLastHeartbeat: number | null;
  baselineReportRevision: number | null;
  sawNonLiveSinceSubmit: boolean;
};

function extractReportRevision(runtime: NexusRuntime | null | undefined): number | null {
  const report = runtime?.modelReport;
  if (!report || typeof report !== "object") return null;
  const rev = (report as { reportRevision?: unknown }).reportRevision;
  return typeof rev === "number" && Number.isSafeInteger(rev) ? rev : null;
}

function runtimeFreshnessOf(runtime: NexusRuntime): RuntimeFreshnessSnapshot {
  return {
    live: isRuntimeLiveForLifecycle(null, runtime),
    startedAt: typeof runtime.startedAt === "number" ? runtime.startedAt : null,
    lastHeartbeat:
      typeof runtime.lastHeartbeat === "number" ? runtime.lastHeartbeat : null,
    reportRevision: extractReportRevision(runtime),
  };
}

/**
 * Per-(gatewayUrl, agentId, sessionId) operator lifecycle controller.
 * - Retains exact (agentId, sessionId, action) across 202 acceptance receipts.
 * - Reuses the frozen Idempotency-Key on retry after uncertain acceptance (lost 202)
 *   and polls an already-known commandId rather than minting a second operation.
 * - Polls GET status with monotonic revision enforcement.
 * - Allows Stop to preempt/supersede an active Restart without blocking.
 * - Requires positive post-operation runtime freshness/rebind proof before clearing `resumed`.
 */
export class AgentLifecycleTracker {
  private readonly listeners = new Set<() => void>();
  private readonly operations = new Map<string, AgentLifecycleOperation>();
  private readonly polls = new Map<string, PollHandle>();
  private readonly latestCanonicalRuntimes = new Map<string, RuntimeFreshnessSnapshot>();
  private readonly operationBaselines = new Map<string, OperationRuntimeBaseline>();
  private authorityKey: string | null = null;
  private snapshotCache: ReadonlyMap<string, AgentLifecycleOperation> = new Map();

  constructor(
    private readonly transport: LifecycleTransport,
    private readonly options: {
      activePollMs?: number;
      waitingPollMs?: number;
      now?: () => number;
      generateKey?: (action: RuntimeLifecycleAction) => string;
      onTerminal?: (operation: AgentLifecycleOperation) => void;
    } = {},
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): ReadonlyMap<string, AgentLifecycleOperation> => {
    return this.snapshotCache;
  };

  getOperation(
    gatewayUrl: string | null | undefined,
    agentId: string | null | undefined,
    sessionId: string | null | undefined,
  ): AgentLifecycleOperation | null {
    if (!gatewayUrl || !agentId || !sessionId) return null;
    return (
      this.operations.get(agentLifecycleTargetKey(gatewayUrl, agentId, sessionId)) ??
      null
    );
  }

  /** Cancel all pending polls and clear operations whenever Gateway/authority changes. */
  syncAuthority(nextAuthorityKey: string | null): void {
    if (this.authorityKey === nextAuthorityKey) return;
    const hadAuthority = this.authorityKey !== null;
    this.authorityKey = nextAuthorityKey;
    if (hadAuthority || nextAuthorityKey === null) {
      this.disposeAll();
    }
  }

  /**
   * Reconcile terminal `"resumed"` banners against canonical runtime evidence:
   * - Absence only counts as observed non-live when `authoritativeFleet: true`
   *   (a fresh, un-truncated Gateway fleet inventory). Single-lane updates from
   *   another open pane (`authoritativeFleet: false`, the default) never mark
   *   unrelated targets as stopped.
   * - While an operation is still pre-rebind (`phase !== "resumed"`), advance
   *   the old-incarnation heartbeat/revision watermark so heartbeats published
   *   by the still-running old process during `waiting_for_idle` cannot later
   *   clear `"resumed"` when replayed.
   * - When the old incarnation's `startedAt` is known, require a strictly newer
   *   incarnation (`startedAt > baselineStartedAt`) rather than letting a late
   *   sample from the old incarnation satisfy rebound.
   */
  reconcileCanonicalRuntimes(
    gatewayUrl: string | null | undefined,
    runtimes: readonly NexusRuntime[],
    options: { authoritativeFleet?: boolean } = {},
  ): void {
    const normalizedGateway = normalizeGatewayUrl(gatewayUrl ?? "");
    if (!normalizedGateway) return;
    const authoritativeFleet = options.authoritativeFleet === true;

    for (const row of runtimes) {
      if (!row.agentId || !row.runtimeId) continue;
      const rowKey = agentLifecycleTargetKey(
        normalizedGateway,
        row.agentId,
        row.runtimeId,
      );
      this.latestCanonicalRuntimes.set(rowKey, runtimeFreshnessOf(row));
    }

    if (this.operations.size === 0) return;
    let changed = false;
    for (const [key, op] of this.operations.entries()) {
      if (op.gatewayUrl !== normalizedGateway) continue;
      const runtime = runtimes.find(
        (row) => row.agentId === op.agentId && row.runtimeId === op.sessionId,
      );
      const baseline = this.operationBaselines.get(key);
      if (!runtime) {
        if (authoritativeFleet && baseline) {
          baseline.sawNonLiveSinceSubmit = true;
        }
        continue;
      }
      if (!isRuntimeLiveForLifecycle(null, runtime)) {
        if (baseline) {
          baseline.sawNonLiveSinceSubmit = true;
        }
        continue;
      }

      const current = runtimeFreshnessOf(runtime);
      if (op.phase !== "resumed") {
        if (baseline) {
          const sameIncarnation =
            baseline.baselineStartedAt === null ||
            current.startedAt === null ||
            current.startedAt <= baseline.baselineStartedAt;
          if (sameIncarnation) {
            if (baseline.baselineStartedAt === null && current.startedAt !== null) {
              baseline.baselineStartedAt = current.startedAt;
            }
            if (
              current.lastHeartbeat !== null &&
              (baseline.baselineLastHeartbeat === null ||
                current.lastHeartbeat > baseline.baselineLastHeartbeat)
            ) {
              baseline.baselineLastHeartbeat = current.lastHeartbeat;
            }
            if (
              current.reportRevision !== null &&
              (baseline.baselineReportRevision === null ||
                current.reportRevision > baseline.baselineReportRevision)
            ) {
              baseline.baselineReportRevision = current.reportRevision;
            }
          }
        }
        continue;
      }

      if (!baseline) continue;
      const newerIncarnation =
        current.startedAt !== null &&
        (baseline.baselineStartedAt === null ||
          current.startedAt > baseline.baselineStartedAt);
      const sameKnownOldIncarnation =
        baseline.baselineStartedAt !== null &&
        current.startedAt !== null &&
        current.startedAt <= baseline.baselineStartedAt;
      const newerHeartbeatOrRevision =
        !sameKnownOldIncarnation &&
        ((current.lastHeartbeat !== null &&
          (baseline.baselineLastHeartbeat === null ||
            current.lastHeartbeat > baseline.baselineLastHeartbeat)) ||
          (current.reportRevision !== null &&
            (baseline.baselineReportRevision === null ||
              current.reportRevision > baseline.baselineReportRevision)));
      const provedFreshAfterOperation = Boolean(
        newerIncarnation ||
          (!sameKnownOldIncarnation &&
            (baseline.sawNonLiveSinceSubmit ||
              !baseline.baselineLive ||
              newerHeartbeatOrRevision)),
      );
      if (provedFreshAfterOperation) {
        this.operations.delete(key);
        this.operationBaselines.delete(key);
        changed = true;
      }
    }
    if (changed) this.publish();
  }

  clearOperation(
    gatewayUrl: string,
    agentId: string,
    sessionId: string,
  ): void {
    const key = agentLifecycleTargetKey(gatewayUrl, agentId, sessionId);
    this.cancelPoll(key);
    this.operationBaselines.delete(key);
    if (this.operations.delete(key)) {
      this.publish();
    }
  }

  disposeAll(): void {
    for (const key of Array.from(this.polls.keys())) {
      this.cancelPoll(key);
    }
    this.latestCanonicalRuntimes.clear();
    this.operationBaselines.clear();
    if (this.operations.size > 0) {
      this.operations.clear();
      this.publish();
    }
  }

  async submit(
    target: AgentLifecycleTarget,
    action: RuntimeLifecycleAction,
    context: LifecycleAuthorityContext,
  ): Promise<AgentLifecycleOperation> {
    this.syncAuthority(context.authorityKey);
    const key = agentLifecycleTargetKey(
      target.gatewayUrl,
      target.agentId,
      target.sessionId,
    );
    const existing = this.operations.get(key);
    let reusedIdempotencyKey: string | null = null;
    if (existing && isActiveLifecyclePhase(existing.phase)) {
      // Only Stop may preempt an active Restart (independent of serial launch lane).
      if (!(action === "stop" && existing.action === "restart")) {
        return existing;
      }
      // Supersede the previous Restart poll cleanly before dispatching Stop.
      this.cancelPoll(key);
    } else if (existing && existing.phase === "unknown") {
      if (action === "stop" && existing.action !== "stop") {
        // Independent newer Stop preemption may mint its own fresh operation.
        this.cancelPoll(key);
      } else if (action === existing.action) {
        if (existing.commandId !== null) {
          // Already accepted with a known commandId: resume polling instead of
          // minting a duplicate command.
          this.startPolling(key, existing, context);
          return existing;
        }
        // Lost 202 receipt after uncertain dispatch: retry the exact frozen
        // request with the SAME Idempotency-Key so no second command is minted.
        reusedIdempotencyKey = existing.idempotencyKey;
        this.cancelPoll(key);
      } else {
        // Refuse a different non-Stop action while prior outcome is unconfirmed.
        return existing;
      }
    } else {
      this.cancelPoll(key);
    }

    const now = this.options.now ?? Date.now;
    const idempotencyKey =
      reusedIdempotencyKey ??
      (this.options.generateKey ?? generateLifecycleIdempotencyKey)(action);

    if (!reusedIdempotencyKey || !this.operationBaselines.has(key)) {
      const prior = this.latestCanonicalRuntimes.get(key);
      this.operationBaselines.set(key, {
        // Restart always targets a running process; if no prior sample was
        // cached yet, still require positive post-restart freshness proof.
        baselineLive: prior ? prior.live : action !== "resume",
        baselineStartedAt: prior?.startedAt ?? null,
        baselineLastHeartbeat: prior?.lastHeartbeat ?? null,
        baselineReportRevision: prior?.reportRevision ?? null,
        sawNonLiveSinceSubmit: false,
      });
    }

    const pending: AgentLifecycleOperation = {
      gatewayUrl: target.gatewayUrl,
      agentId: target.agentId,
      sessionId: target.sessionId,
      action,
      idempotencyKey,
      commandId: null,
      receiptStatus: null,
      phase: "queued",
      reason: null,
      revision: -1,
      submitting: true,
      error: null,
      updatedAt: now(),
    };
    this.operations.set(key, pending);
    this.publish();

    let rawReceipt: unknown;
    try {
      rawReceipt = await this.transport.submit({
        agentId: target.agentId,
        sessionId: target.sessionId,
        action,
        idempotencyKey,
        expectedGatewayUrl: target.gatewayUrl,
        ...(context.expectedOperator
          ? { expectedOperator: context.expectedOperator }
          : {}),
        ...(context.expectedSourceGeneration
          ? { expectedSourceGeneration: context.expectedSourceGeneration }
          : {}),
      });
    } catch (error) {
      if (this.authorityKey !== context.authorityKey) {
        return pending;
      }
      // Do not overwrite if a newer Stop superseded this request while in flight.
      const current = this.operations.get(key);
      if (!current || current.idempotencyKey !== idempotencyKey) {
        return current ?? pending;
      }
      const message = error instanceof Error ? error.message : String(error ?? "Request failed");
      const rejected =
        /\b40[01349]\b|not_running|forbidden|unauthorized|Operator lifecycle authority required|Gateway session scope changed|Gateway operator changed|Sign-in is in progress|agent gateway no longer matches/i.test(
          message,
        );
      const settled: AgentLifecycleOperation = {
        ...current,
        submitting: false,
        phase: rejected ? "failed" : "unknown",
        reason: rejected
          ? /not_running/i.test(message)
            ? "not_running"
            : null
          : "outcome_unconfirmed",
        error: message,
        updatedAt: now(),
      };
      this.operations.set(key, settled);
      this.publish();
      this.options.onTerminal?.(settled);
      return settled;
    }

    if (this.authorityKey !== context.authorityKey) {
      return pending;
    }
    const afterSubmit = this.operations.get(key);
    if (!afterSubmit || afterSubmit.idempotencyKey !== idempotencyKey) {
      return afterSubmit ?? pending;
    }

    let receipt: RuntimeLifecycleReceipt;
    try {
      receipt = parseLifecycleReceipt(rawReceipt);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const unknownOp: AgentLifecycleOperation = {
        ...afterSubmit,
        submitting: false,
        phase: "unknown",
        reason: "outcome_unconfirmed",
        error: message,
        updatedAt: now(),
      };
      this.operations.set(key, unknownOp);
      this.publish();
      this.options.onTerminal?.(unknownOp);
      return unknownOp;
    }

    // Retain the original exact (agentId, sessionId, action) — never adopt a
    // different sessionId from generic receipt or infer phase from receipt.status.
    const accepted: AgentLifecycleOperation = {
      ...afterSubmit,
      commandId: receipt.commandId,
      receiptStatus: receipt.status,
      submitting: false,
      error: null,
      updatedAt: now(),
    };
    this.operations.set(key, accepted);
    this.publish();

    // Immediately poll GET status once, then continue polling until terminal.
    this.startPolling(key, accepted, context);
    return accepted;
  }

  private startPolling(
    key: string,
    accepted: AgentLifecycleOperation,
    context: LifecycleAuthorityContext,
  ): void {
    this.cancelPoll(key);
    if (!accepted.commandId) return;
    const handle: PollHandle = {
      timer: null,
      cancelled: false,
      consecutiveErrors: 0,
    };
    this.polls.set(key, handle);

    const pollOnce = async (): Promise<void> => {
      if (handle.cancelled || this.authorityKey !== context.authorityKey) {
        return;
      }
      const current = this.operations.get(key);
      if (
        !current ||
        current.commandId !== accepted.commandId ||
        current.idempotencyKey !== accepted.idempotencyKey
      ) {
        return;
      }

      const now = this.options.now ?? Date.now;
      try {
        const rawStatus = await this.transport.readStatus({
          agentId: current.agentId,
          commandId: accepted.commandId!,
          sessionId: current.sessionId,
          action: current.action,
          expectedGatewayUrl: current.gatewayUrl,
          ...(context.expectedOperator
            ? { expectedOperator: context.expectedOperator }
            : {}),
          ...(context.expectedSourceGeneration
            ? { expectedSourceGeneration: context.expectedSourceGeneration }
            : {}),
        });
        if (handle.cancelled || this.authorityKey !== context.authorityKey) {
          return;
        }
        const latest = this.operations.get(key);
        if (
          !latest ||
          latest.commandId !== accepted.commandId ||
          latest.idempotencyKey !== accepted.idempotencyKey
        ) {
          return;
        }

        const status = parseLifecycleStatus(rawStatus, {
          commandId: accepted.commandId!,
          agentId: latest.agentId,
          sessionId: latest.sessionId,
          action: latest.action,
        });
        handle.consecutiveErrors = 0;

        // Monotonic revision guard: ignore stale lower revisions.
        if (status.revision < latest.revision) {
          this.scheduleNext(key, handle, latest.phase, pollOnce);
          return;
        }

        const next: AgentLifecycleOperation = {
          ...latest,
          phase: status.phase,
          reason: status.reason ?? null,
          revision: status.revision,
          error: null,
          updatedAt: now(),
        };
        this.operations.set(key, next);
        this.publish();

        if (isTerminalLifecyclePhase(next.phase)) {
          this.cancelPoll(key);
          this.options.onTerminal?.(next);
          return;
        }
        this.scheduleNext(key, handle, next.phase, pollOnce);
      } catch (error) {
        if (handle.cancelled || this.authorityKey !== context.authorityKey) {
          return;
        }
        const latest = this.operations.get(key);
        if (
          !latest ||
          latest.commandId !== accepted.commandId ||
          latest.idempotencyKey !== accepted.idempotencyKey
        ) {
          return;
        }
        handle.consecutiveErrors += 1;
        const message = error instanceof Error ? error.message : String(error);
        const fatal =
          /mismatch|unexpected lifecycle status field|invalid lifecycle status|40[134]/i.test(
            message,
          ) || handle.consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS;
        if (fatal) {
          this.cancelPoll(key);
          const unknownOp: AgentLifecycleOperation = {
            ...latest,
            phase: "unknown",
            reason: "outcome_unconfirmed",
            error: message,
            updatedAt: now(),
          };
          this.operations.set(key, unknownOp);
          this.publish();
          this.options.onTerminal?.(unknownOp);
          return;
        }
        this.scheduleNext(key, handle, latest.phase, pollOnce);
      }
    };

    void pollOnce();
  }

  private scheduleNext(
    key: string,
    handle: PollHandle,
    phase: RuntimeLifecyclePhase,
    pollOnce: () => Promise<void>,
  ): void {
    if (handle.cancelled || this.polls.get(key) !== handle) return;
    const delay =
      phase === "waiting_for_idle"
        ? (this.options.waitingPollMs ?? WAITING_POLL_MS)
        : (this.options.activePollMs ?? ACTIVE_POLL_MS);
    handle.timer = setTimeout(() => {
      handle.timer = null;
      void pollOnce();
    }, delay);
  }

  private cancelPoll(key: string): void {
    const existing = this.polls.get(key);
    if (!existing) return;
    existing.cancelled = true;
    if (existing.timer !== null) {
      clearTimeout(existing.timer);
      existing.timer = null;
    }
    this.polls.delete(key);
  }

  private publish(): void {
    this.snapshotCache = new Map(this.operations);
    for (const listener of this.listeners) {
      listener();
    }
  }
}
