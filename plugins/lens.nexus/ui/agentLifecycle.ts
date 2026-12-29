// exact-target operator agent lifecycle (Restart, Stop, Resume).
// Contract: Nexus 54fee9fe / 2d99d912 / d0f0e67c / a0955b23 / 2abcf06c (lens-contract.md).
// - POST /api/v1/agents/:agentId/lifecycle { sessionId, action } -> 202 generic receipt
// - GET  /api/v1/agents/:agentId/lifecycle/:commandId?sessionId=... -> RuntimeLifecycleStatus
// - Settle resumed Restart/Resume strictly on exact AID/SID + reboundIncarnation.id === row.incarnation.id
//   plus authoritative native idle (`active === true && presence === "online"`), handling either ordering.
// - Never infer Ready from 202 / done / resumed / memory; canonical runtime/model evidence owns readiness.

import { emitChatStreamLog } from "./chatStreamLog";
import { formatAgentActionError } from "./lifecycleErrors";
import type {
  NexusMember,
  NexusRuntime,
  NexusRuntimeIncarnation,
  NexusStatus,
  NexusSupervisionReport,
} from "./model";
import {
  isErroredPresence,
  isLivePresence,
  isQuotaExhaustedPresence,
  isRemoteMember,
  isSignInRequiredPresence,
  isStartingPresence,
} from "./model";
import { normalizeGatewayUrl } from "./runtimeSnapshotState";

export type RuntimeLifecycleAction = "restart" | "stop" | "resume";

export type RuntimeIncarnation = NexusRuntimeIncarnation;

export type RuntimeLifecycleMemoryUnavailableReason =
  | "unsupported_platform"
  | "process_unavailable"
  | "ownership_changed"
  | "measurement_failed"
  | "idle_not_confirmed";

export type RuntimeLifecycleMemoryAvailable = Readonly<{
  state: "available";
  method: "process_tree_rss";
  rssBeforeBytes: number;
  rssAfterBytes: number;
  memoryFreedBytes: number;
}>;

export type RuntimeLifecycleMemoryUnavailable = Readonly<{
  state: "unavailable";
  reason: RuntimeLifecycleMemoryUnavailableReason;
  rssBeforeBytes?: number;
}>;

export type RuntimeLifecycleMemory =
  | RuntimeLifecycleMemoryAvailable
  | RuntimeLifecycleMemoryUnavailable;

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
  detail?: string | null;
  memory?: RuntimeLifecycleMemory | null;
  reboundIncarnation?: RuntimeIncarnation | null;
  revision: number;
};

export type AgentLifecycleTarget = Readonly<{
  gatewayUrl: string;
  agentId: string;
  sessionId: string;
  node?: string;
}>;

export type AgentLifecycleOperation = Readonly<{
  gatewayUrl: string;
  agentId: string;
  sessionId: string;
  node?: string;
  action: RuntimeLifecycleAction;
  idempotencyKey: string;
  commandId: string | null;
  receiptStatus: RuntimeLifecycleJournalStatus | null;
  phase: RuntimeLifecyclePhase;
  reason: RuntimeLifecycleReason | null;
  detail?: string | null;
  memory?: RuntimeLifecycleMemory | null;
  reboundIncarnation?: RuntimeIncarnation | null;
  /** Highest applied status revision (-1 before first GET status response). */
  revision: number;
  submitting: boolean;
  error: string | null;
  updatedAt: number;
}>;

export type AgentLifecycleSettledResult = Readonly<{
  gatewayUrl: string;
  agentId: string;
  sessionId: string;
  action: RuntimeLifecycleAction;
  incarnationId: string;
  incarnationRevision: number;
  memory: RuntimeLifecycleMemoryAvailable;
  settledAt: number;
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
  technicalDetail?: string | null;
  retryLabel?: string | null;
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
  node?: string | null,
): string {
  const cleanNode = node?.trim().toLowerCase() || "";
  return cleanNode
    ? `${normalizeGatewayUrl(gatewayUrl)}\0${agentId}\0${sessionId}\0${cleanNode}`
    : `${normalizeGatewayUrl(gatewayUrl)}\0${agentId}\0${sessionId}`;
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
    | {
        active?: boolean | null;
        presence?: string | null;
        stoppedAt?: number | null;
        supervisionReport?: NexusSupervisionReport | null;
      }
    | null
    | undefined,
): boolean {
  if (!runtime || runtime.supervisionReport?.reason !== "operator_stop") {
    return false;
  }
  // A stale `supervisionReport.reason === "operator_stop"` left on
  // gateway runtime_descriptors after resume/restart must never override an
  // explicitly live, starting, quota-paused, or sign-in-waiting active runtime.
  if (
    runtime.active === true &&
    runtime.stoppedAt == null &&
    (isLivePresence(runtime.presence) ||
      isStartingPresence(runtime.presence) ||
      isQuotaExhaustedPresence(runtime.presence) ||
      isSignInRequiredPresence(runtime.presence))
  ) {
    return false;
  }
  return true;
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
    return (
      isLivePresence(runtime.presence) ||
      isStartingPresence(runtime.presence) ||
      isQuotaExhaustedPresence(runtime.presence) ||
      isSignInRequiredPresence(runtime.presence) ||
      (runtime.active === true && isErroredPresence(runtime.presence))
    );
  }
  return Boolean(
    member &&
      (isLivePresence(member.presence) ||
        isStartingPresence(member.presence) ||
        isQuotaExhaustedPresence(member.presence) ||
        isSignInRequiredPresence(member.presence)),
  );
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
    return (
      !isLivePresence(runtime.presence) &&
      !isStartingPresence(runtime.presence) &&
      !isQuotaExhaustedPresence(runtime.presence) &&
      !isSignInRequiredPresence(runtime.presence) &&
      !(runtime.active === true && isErroredPresence(runtime.presence))
    );
  }
  return Boolean(
    member &&
      !isLivePresence(member.presence) &&
      !isStartingPresence(member.presence) &&
      !isQuotaExhaustedPresence(member.presence) &&
      !isSignInRequiredPresence(member.presence),
  );
}

export function resolveAgentLifecycleTarget(
  gatewayUrl: string | null | undefined,
  member:
    | Pick<NexusMember, "agentId" | "sessionId" | "kind" | "agent" | "node">
    | null
    | undefined,
): AgentLifecycleTarget | null {
  if (!member) return null;
  if (member.kind === "human" || member.agent === "human") return null;
  const normalizedGateway = normalizeGatewayUrl(gatewayUrl ?? "");
  const agentId = member.agentId?.trim() ?? "";
  const sessionId = member.sessionId?.trim() ?? "";
  const node = member.node?.trim().toLowerCase() || undefined;
  if (
    !normalizedGateway ||
    !isValidLifecycleToken(agentId) ||
    !isValidLifecycleToken(sessionId) ||
    (node !== undefined && !isValidLifecycleToken(node))
  ) {
    return null;
  }
  return {
    gatewayUrl: normalizedGateway,
    agentId,
    sessionId,
    ...(node ? { node } : {}),
  };
}

export function resolveAgentLifecycleAvailability(options: {
  status: NexusStatus | null | undefined;
  offline: boolean;
  member:
    | Pick<NexusMember, "agentId" | "sessionId" | "kind" | "agent" | "presence" | "remote" | "node">
    | null
    | undefined;
  runtime:
    | (Pick<NexusRuntime, "active" | "presence" | "stoppedAt" | "supervisionReport">)
    | null
    | undefined;
  operation?: AgentLifecycleOperation | null;
  remoteAllowed?: boolean;
}): AgentLifecycleAvailability {
  const { status, offline, member, runtime, operation, remoteAllowed } = options;
  const remoteBlocked = Boolean(member && isRemoteMember(member) && remoteAllowed !== true);
  const authorized = !offline && !remoteBlocked && canUseAgentLifecycleControls(status);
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
  const isStarting = isStartingPresence(runtime?.presence ?? member?.presence);
  const effectivelyStopped =
    operation?.phase === "stopped" ||
    (isStopped && !restartInFlight && !resumeInFlight);

  const canResume = effectivelyStopped && !resumeInFlight && !stopInFlight;
  const canRestart = !effectivelyStopped && !isStarting && !opActive;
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

const VALID_MEMORY_UNAVAILABLE_REASONS: ReadonlySet<string> = new Set([
  "unsupported_platform",
  "process_unavailable",
  "ownership_changed",
  "measurement_failed",
  "idle_not_confirmed",
]);

const BUSY_RESTART_CONFLICT_REASONS: ReadonlySet<RuntimeLifecycleReason> = new Set([
  "busy",
  "pending_input",
  "draft_present",
  "unobservable",
  "subagents",
  "approval_pending",
  "wait_timed_out",
  "exit_unconfirmed",
]);

const BUSY_RESTART_ERROR_PATTERN =
  /conflict|active(?: native)? turn|in flight|in progress|held|subagent|draft|busy|not idle|teardown|unresponsive/i;

/**
 * Whether a failed Restart operation failed because the agent was busy,
 * mid-turn, holding a prompt, or wedged — making the operator-only "Restart now?"
 * force path (kill + resume same session) appropriate.
 */
export function isBusyRestartConflict(
  operation: AgentLifecycleOperation | null | undefined,
): boolean {
  if (!operation || operation.action !== "restart" || operation.phase !== "failed") {
    return false;
  }
  if (operation.reason && BUSY_RESTART_CONFLICT_REASONS.has(operation.reason)) {
    return true;
  }
  if (operation.reason && !BUSY_RESTART_CONFLICT_REASONS.has(operation.reason)) {
    return false;
  }
  return Boolean(operation.error && BUSY_RESTART_ERROR_PATTERN.test(operation.error));
}

const INCARNATION_ID_RE = /^ri_[0-9a-f]{64}$/;

export function isValidIncarnationId(value: unknown): value is string {
  return typeof value === "string" && INCARNATION_ID_RE.test(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseRuntimeIncarnation(
  value: unknown,
  field = "incarnation",
): RuntimeIncarnation {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid ${field} payload`);
  }
  const wire = value as Record<string, unknown>;
  for (const key of Object.keys(wire)) {
    if (key !== "id" && key !== "startedAt") {
      throw new Error(`Unexpected ${field} field: ${key}`);
    }
  }
  if (!isValidIncarnationId(wire.id)) {
    throw new Error(`Invalid ${field}.id`);
  }
  if (!isNonNegativeSafeInteger(wire.startedAt)) {
    throw new Error(`Invalid ${field}.startedAt`);
  }
  return { id: wire.id, startedAt: wire.startedAt };
}

export function parseLifecycleMemory(value: unknown): RuntimeLifecycleMemory {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid lifecycle status memory payload");
  }
  const wire = value as Record<string, unknown>;
  if (wire.state === "available") {
    const allowed = new Set([
      "state",
      "method",
      "rssBeforeBytes",
      "rssAfterBytes",
      "memoryFreedBytes",
    ]);
    for (const key of Object.keys(wire)) {
      if (!allowed.has(key)) {
        throw new Error(`Unexpected lifecycle memory field: ${key}`);
      }
    }
    if (wire.method !== "process_tree_rss") {
      throw new Error("Invalid lifecycle memory method");
    }
    if (
      !isNonNegativeSafeInteger(wire.rssBeforeBytes) ||
      !isNonNegativeSafeInteger(wire.rssAfterBytes) ||
      !isNonNegativeSafeInteger(wire.memoryFreedBytes)
    ) {
      throw new Error("Invalid lifecycle memory byte counts");
    }
    return {
      state: "available",
      method: "process_tree_rss",
      rssBeforeBytes: wire.rssBeforeBytes,
      rssAfterBytes: wire.rssAfterBytes,
      memoryFreedBytes: wire.memoryFreedBytes,
    };
  }
  if (wire.state === "unavailable") {
    const allowed = new Set(["state", "reason", "rssBeforeBytes"]);
    for (const key of Object.keys(wire)) {
      if (!allowed.has(key)) {
        throw new Error(`Unexpected lifecycle memory field: ${key}`);
      }
    }
    if (
      typeof wire.reason !== "string" ||
      !VALID_MEMORY_UNAVAILABLE_REASONS.has(wire.reason)
    ) {
      throw new Error("Invalid lifecycle memory unavailable reason");
    }
    if (
      wire.rssBeforeBytes !== undefined &&
      wire.rssBeforeBytes !== null &&
      !isNonNegativeSafeInteger(wire.rssBeforeBytes)
    ) {
      throw new Error("Invalid lifecycle memory rssBeforeBytes");
    }
    return {
      state: "unavailable",
      reason: wire.reason as RuntimeLifecycleMemoryUnavailableReason,
      ...(typeof wire.rssBeforeBytes === "number"
        ? { rssBeforeBytes: wire.rssBeforeBytes }
        : {}),
    };
  }
  throw new Error("Invalid lifecycle status memory state");
}

export function formatLifecycleBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  if (idx === 0) return `${Math.round(value)} B`;
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[idx]}`;
}

export function formatAgentLifecycleMemoryFreed(
  memory: RuntimeLifecycleMemory | null | undefined,
): Readonly<{ shortLabel: string; detailLabel: string }> | null {
  if (!memory || memory.state !== "available") return null;
  const freed = formatLifecycleBytes(memory.memoryFreedBytes);
  const before = formatLifecycleBytes(memory.rssBeforeBytes);
  const after = formatLifecycleBytes(memory.rssAfterBytes);
  return {
    shortLabel: `${freed} freed`,
    detailLabel: `${freed} process-tree RSS freed (${before} → ${after})`,
  };
}

export function isRuntimeAuthoritativeIdleForLifecycle(
  runtime:
    | Pick<NexusRuntime, "active" | "presence" | "stoppedAt" | "supervisionReport">
    | null
    | undefined,
): boolean {
  if (!runtime) return false;
  if (isOperatorStoppedRuntime(runtime)) return false;
  if (runtime.active !== true) return false;
  if (runtime.stoppedAt != null) return false;
  return runtime.presence === "online";
}

export function lifecycleReasonLabel(
  reason: RuntimeLifecycleReason | null | undefined,
): string | null {
  return reason ? (REASON_LABELS[reason] ?? null) : null;
}

export function formatAgentLifecycleStatus(
  operation: AgentLifecycleOperation | null | undefined,
  settledResult?: AgentLifecycleSettledResult | null,
  agentName?: string | null,
): AgentLifecycleDisplay | null {
  if (!operation) {
    if (!settledResult) return null;
    const mem = formatAgentLifecycleMemoryFreed(settledResult.memory);
    if (!mem) return null;
    const verb = settledResult.action === "restart" ? "Restarted" : "Resumed";
    return {
      shortLabel: `${verb} · ${mem.shortLabel}`,
      detailLabel: `${verb} — ${mem.detailLabel}`,
      tone: "done",
      isActive: false,
    };
  }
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
    case "resumed": {
      // Never infer Ready from resumed or memory; canonical runtime/model evidence owns readiness.
      const mem = formatAgentLifecycleMemoryFreed(operation.memory);
      if (mem) {
        return {
          shortLabel:
            operation.action === "restart"
              ? `Restarted · ${mem.shortLabel}`
              : `Reconnected · ${mem.shortLabel}`,
          detailLabel:
            operation.action === "restart"
              ? `Restarted — ${mem.detailLabel}; reconnecting…`
              : `Reconnected — ${mem.detailLabel}`,
          tone: "done",
          isActive: false,
        };
      }
      return {
        shortLabel:
          operation.action === "restart"
            ? "Restarted · reconnecting…"
            : "Reconnecting…",
        detailLabel:
          operation.action === "restart"
            ? "Restarted — waiting for the agent to reconnect"
            : "Waiting for the agent to reconnect",
        tone: "done",
        isActive: false,
      };
    }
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
    case "unknown": {
      const formatted = formatAgentActionError({
        action: operation.action,
        agentName,
        error: operation.error,
        reason: reasonText,
        detail: operation.detail,
        uncertain: true,
      });
      return {
        shortLabel: `${actionTitle} uncertain`,
        detailLabel: formatted.message,
        tone: "warn",
        isActive: false,
        technicalDetail: formatted.technicalDetail,
        retryLabel: formatted.retryLabel,
      };
    }
    case "failed": {
      const formatted = formatAgentActionError({
        action: operation.action,
        agentName,
        error: operation.error,
        reason: reasonText,
        detail: operation.detail,
        uncertain: false,
      });
      return {
        shortLabel: `${actionTitle} failed`,
        detailLabel: formatted.message,
        tone: "error",
        isActive: false,
        technicalDetail: formatted.technicalDetail,
        retryLabel: formatted.retryLabel,
      };
    }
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
  // Reject unexpected extra fields (including fabricated result / rss / memoryFreed).
  const allowed = new Set([
    "commandId",
    "agentId",
    "sessionId",
    "action",
    "phase",
    "reason",
    "detail",
    "memory",
    "reboundIncarnation",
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
    wire.detail !== undefined &&
    wire.detail !== null &&
    typeof wire.detail !== "string"
  ) {
    throw new Error("Invalid lifecycle status detail");
  }
  const memory =
    wire.memory !== undefined && wire.memory !== null
      ? parseLifecycleMemory(wire.memory)
      : null;
  const reboundIncarnation =
    wire.reboundIncarnation !== undefined && wire.reboundIncarnation !== null
      ? parseRuntimeIncarnation(wire.reboundIncarnation, "reboundIncarnation")
      : null;
  if (wire.action === "stop" && reboundIncarnation !== null) {
    throw new Error("Stop lifecycle status cannot include reboundIncarnation");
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
    ...(typeof wire.detail === "string" && wire.detail.trim()
      ? { detail: wire.detail.trim() }
      : {}),
    ...(memory !== null ? { memory } : {}),
    ...(reboundIncarnation !== null ? { reboundIncarnation } : {}),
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
    node?: string;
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
    node?: string;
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

type StatusRefreshHandle = {
  context: LifecycleAuthorityContext;
  commandId: string;
  idempotencyKey: string;
  inFlight: boolean;
  pendingRefresh: boolean;
  cancelled: boolean;
  consecutiveErrors: number;
  lastPushRevision: number;
};

const MAX_CONSECUTIVE_REFRESH_ERRORS = 4;

type RuntimeIncarnationEvidence = {
  turnActive?: boolean;
  incarnationId: string | null;
  incarnationStartedAt: number | null;
  incarnationRevision: number;
  live: boolean;
  idle: boolean;
  operatorStopped: boolean;
  seq: number;
};

function runtimeIncarnationEvidenceOf(
  runtime: NexusRuntime,
  seq: number,
): RuntimeIncarnationEvidence {
  const validInc =
    runtime.incarnation && isValidIncarnationId(runtime.incarnation.id)
      ? runtime.incarnation
      : null;
  const rev =
    typeof runtime.incarnationRevision === "number" &&
    Number.isSafeInteger(runtime.incarnationRevision) &&
    runtime.incarnationRevision > 0
      ? runtime.incarnationRevision
      : 0;
  return {
    incarnationId: validInc ? validInc.id : null,
    incarnationStartedAt:
      validInc && isNonNegativeSafeInteger(validInc.startedAt)
        ? validInc.startedAt
        : null,
    incarnationRevision: rev,
    turnActive: runtime.turnActive,
    live: isRuntimeLiveForLifecycle(null, runtime),
    idle: isRuntimeAuthoritativeIdleForLifecycle(runtime),
    operatorStopped: isOperatorStoppedRuntime(runtime),
    seq,
  };
}

export type ReconcileRuntimeOptions = {
  /** REST request start or watch frame arrival, never React render time. */
  observedAt?: number;
  /**
   * Explicit provenance of the runtime rows:
   * - `"watch"`: live exact-lane WebSocket watch (`runtime.snapshot` frames).
   * - `"fleet"`: REST fleet poll (`GET /v1/runtimes`, complete or partial).
   *
   * When omitted, falls back to `authoritativeFleet === true ? "fleet" : "watch"`
   * for backwards compatibility with callers that only pass `authoritativeFleet`.
   */
  source?: "watch" | "fleet";
  /** Whether a `"fleet"` payload covers the full fleet (false for truncated REST). */
  authoritativeFleet?: boolean;
  /**
   * Per-subscription witness identifier for `"watch"` observations (e.g. one
   * mounted Conversation pane's runtime watch). Multiple panes watching the
   * same target keep independent witnesses; retiring one never invalidates
   * another active watch.
   */
  watchWitnessId?: string;
};

const DEFAULT_WATCH_WITNESS_ID = "__default__";

/**
 * Per-(gatewayUrl, agentId, sessionId) operator lifecycle controller.
 * - Retains exact (agentId, sessionId, action) across 202 acceptance receipts.
 * - Reuses the frozen Idempotency-Key on retry after uncertain acceptance (lost 202)
 *   and reads an already-known commandId rather than minting a second operation.
 * - Advances status on Gateway pushed `agent.lifecycle` events and canonical
 *   runtime transitions with monotonic revision enforcement (zero polling timers).
 * - Allows Stop to preempt/supersede an active Restart without blocking.
 * - Settles terminal `"resumed"` strictly on exact AID/SID + equality of
 *   `status.reboundIncarnation.id` to the effective row's `incarnation.id`
 *   plus authoritative native idle (`active === true && presence === "online"`),
 *   tracking per-subscription live watch witnesses separately from REST fleet
 *   polls so a delayed fleet `"online"` response cannot override a live exact
 *   `"busy"` watch while retiring watch priority immediately on unmount,
 *   disconnect, or row absence.
 */
export class AgentLifecycleTracker {
  private readonly listeners = new Set<() => void>();
  private readonly operations = new Map<string, AgentLifecycleOperation>();
  private readonly settledResults = new Map<string, AgentLifecycleSettledResult>();
  private readonly refreshes = new Map<string, StatusRefreshHandle>();
  private readonly watchWitnesses = new Map<string, Map<string, RuntimeIncarnationEvidence>>();
  private readonly fleetEvidence = new Map<string, RuntimeIncarnationEvidence>();
  private readonly seenIncarnationMaxRev = new Map<string, Map<string, number>>();
  private readonly operationBaselineIncarnation = new Map<string, string | null>();
  private readonly operationStartedAt = new Map<string, number>();
  private evidenceSeq = 0;
  private authorityKey: string | null = null;
  private snapshotCache: ReadonlyMap<string, AgentLifecycleOperation> = new Map();

  constructor(
    private readonly transport: LifecycleTransport,
    private readonly options: {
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
    node?: string | null,
  ): AgentLifecycleOperation | null {
    if (!gatewayUrl || !agentId || !sessionId) return null;
    return (
      this.operations.get(agentLifecycleTargetKey(gatewayUrl, agentId, sessionId, node)) ??
      null
    );
  }

  getSettledResult(
    gatewayUrl: string | null | undefined,
    agentId: string | null | undefined,
    sessionId: string | null | undefined,
    node?: string | null,
  ): AgentLifecycleSettledResult | null {
    if (!gatewayUrl || !agentId || !sessionId) return null;
    return (
      this.settledResults.get(agentLifecycleTargetKey(gatewayUrl, agentId, sessionId, node)) ??
      null
    );
  }

  clearSettledResult(
    gatewayUrl: string,
    agentId: string,
    sessionId: string,
    node?: string | null,
  ): void {
    const key = agentLifecycleTargetKey(gatewayUrl, agentId, sessionId, node);
    if (this.settledResults.delete(key)) {
      this.publish();
    }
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

  private activeWatchEvidence(key: string): RuntimeIncarnationEvidence | undefined {
    const witnesses = this.watchWitnesses.get(key);
    if (!witnesses || witnesses.size === 0) return undefined;
    let best: RuntimeIncarnationEvidence | undefined;
    for (const ev of witnesses.values()) {
      if (!best) {
        best = ev;
        continue;
      }
      if (ev.incarnationRevision > 0 && best.incarnationRevision > 0) {
        if (ev.incarnationRevision > best.incarnationRevision) {
          best = ev;
          continue;
        }
        if (ev.incarnationRevision < best.incarnationRevision) {
          continue;
        }
      }
      if (ev.seq > best.seq) {
        best = ev;
      }
    }
    return best;
  }

  private recordSeenIncarnation(
    key: string,
    evidence: RuntimeIncarnationEvidence,
  ): void {
    if (!evidence.live || evidence.incarnationId === null) return;
    let perTarget = this.seenIncarnationMaxRev.get(key);
    if (!perTarget) {
      perTarget = new Map<string, number>();
      this.seenIncarnationMaxRev.set(key, perTarget);
    }
    const prev = perTarget.get(evidence.incarnationId) ?? 0;
    if (evidence.incarnationRevision >= prev) {
      perTarget.set(evidence.incarnationId, evidence.incarnationRevision);
    }
  }

  /**
   * Combine active exact-lane watch evidence and REST fleet poll evidence:
   * - A strictly higher positive `incarnationRevision` always wins.
   * - For the same live incarnation at equal (or unversioned) revision, an
   *   active exact watch witness takes precedence over REST fleet polling
   *   because presence transitions (`online <-> busy`) do not bump
   *   `incarnationRevision`. Once all watch witnesses retire, fleet evidence
   *   takes over immediately.
   * - A live legacy row with omitted/zero revision and no incarnation cannot
   *   downgrade a positive-revision live observation.
   * - Otherwise (e.g. a newer non-live / operator-stopped row arriving after
   *   a prior live observation), prefer the more recently observed channel.
   */
  private effectiveEvidence(key: string): RuntimeIncarnationEvidence | undefined {
    const watch = this.activeWatchEvidence(key);
    const fleet = this.fleetEvidence.get(key);
    if (!watch) return fleet;
    if (!fleet) return watch;

    if (watch.incarnationRevision > 0 && fleet.incarnationRevision > 0) {
      if (fleet.incarnationRevision > watch.incarnationRevision) return fleet;
      if (watch.incarnationRevision > fleet.incarnationRevision) return watch;
    }

    if (
      watch.live &&
      fleet.live &&
      watch.incarnationId !== null &&
      watch.incarnationId === fleet.incarnationId
    ) {
      return watch;
    }

    if (
      fleet.live &&
      fleet.incarnationId === null &&
      fleet.incarnationRevision === 0 &&
      watch.incarnationRevision > 0
    ) {
      return watch;
    }
    if (
      watch.live &&
      watch.incarnationId === null &&
      watch.incarnationRevision === 0 &&
      fleet.incarnationRevision > 0
    ) {
      return fleet;
    }

    return fleet.seq > watch.seq ? fleet : watch;
  }

  private reconcileTargetState(key: string, now: () => number): boolean {
    let changed = false;
    const effective = this.effectiveEvidence(key);
    const settled = this.settledResults.get(key);
    if (settled && effective) {
      const ownerRevoked =
        effective.incarnationId === null &&
        effective.incarnationRevision > 0 &&
        effective.incarnationRevision > settled.incarnationRevision;
      const replacedIncarnation =
        effective.incarnationId !== null &&
        effective.incarnationId !== settled.incarnationId;
      if (!effective.live || replacedIncarnation || ownerRevoked) {
        this.settledResults.delete(key);
        changed = true;
      }
    }
    const op = this.operations.get(key);
    if (op && op.phase === "resuming" && op.action === "resume" && effective?.idle) {
      // Clear "Resuming session…" immediately as soon as canonical
      // runtime evidence reports the resumed runtime online (not the pre-resume
      // incarnation) without waiting for an extra lifecycle status round-trip.
      const baseline = this.operationBaselineIncarnation.get(op.idempotencyKey) ?? null;
      if (baseline === null || effective.incarnationId !== baseline) {
        this.cancelPoll(key);
        this.operations.delete(key);
        this.operationBaselineIncarnation.delete(op.idempotencyKey);
        this.operationStartedAt.delete(op.idempotencyKey);
        this.settledResults.delete(key);
        return true;
      }
    }
    if (op && op.phase === "resumed") {
      if (this.settleResumedIfMatched(key, op, effective, now)) {
        changed = true;
      }
    }
    return changed;
  }

  private settleResumedIfMatched(
    key: string,
    op: AgentLifecycleOperation,
    evidence: RuntimeIncarnationEvidence | undefined,
    now: () => number,
  ): boolean {
    if (op.phase !== "resumed" || !evidence) {
      return false;
    }
    this.recordSeenIncarnation(key, evidence);
    if (!op.reboundIncarnation) {
      // ACP resume responses may omit `reboundIncarnation`.
      // Once canonical runtime evidence reports the target online/idle (and not
      // the pre-submit baseline incarnation), clear the reconnecting banner.
      const baseline = this.operationBaselineIncarnation.get(op.idempotencyKey) ?? null;
      if (evidence.idle && (baseline === null || evidence.incarnationId !== baseline)) {
        this.operations.delete(key);
        this.operationBaselineIncarnation.delete(op.idempotencyKey);
        this.operationStartedAt.delete(op.idempotencyKey);
        this.settledResults.delete(key);
        return true;
      }
      return false;
    }
    if (evidence.idle && evidence.incarnationId === op.reboundIncarnation.id) {
      this.operations.delete(key);
      this.operationBaselineIncarnation.delete(op.idempotencyKey);
      this.operationStartedAt.delete(op.idempotencyKey);
      if (op.memory?.state === "available") {
        this.settledResults.set(key, {
          gatewayUrl: op.gatewayUrl,
          agentId: op.agentId,
          sessionId: op.sessionId,
          action: op.action,
          incarnationId: op.reboundIncarnation.id,
          incarnationRevision: evidence.incarnationRevision,
          memory: op.memory,
          settledAt: now(),
        });
      } else {
        this.settledResults.delete(key);
      }
      return true;
    }
    // Retire a superseded terminal "resumed" banner if the rebound incarnation
    // was already observed live (whether during resuming or resumed) and the
    // current canonical state is now stopped/non-live or owner-revoked at a
    // higher revision, or superseded by a strictly newer incarnation birth.
    const replacedByNewerIncarnation =
      evidence.incarnationId !== null &&
      evidence.incarnationId !== op.reboundIncarnation.id &&
      evidence.incarnationStartedAt !== null &&
      evidence.incarnationStartedAt > op.reboundIncarnation.startedAt;
    const seenReboundRev = this.seenIncarnationMaxRev
      .get(key)
      ?.get(op.reboundIncarnation.id);
    const reboundWasSeenLive = seenReboundRev !== undefined;
    const ownerRevokedAfterRebound =
      reboundWasSeenLive &&
      evidence.incarnationId === null &&
      evidence.incarnationRevision > 0 &&
      evidence.incarnationRevision > seenReboundRev;
    const stoppedAfterReboundLive =
      reboundWasSeenLive &&
      (!evidence.live || evidence.operatorStopped || ownerRevokedAfterRebound);
    if (replacedByNewerIncarnation || stoppedAfterReboundLive) {
      this.operations.delete(key);
      this.operationBaselineIncarnation.delete(op.idempotencyKey);
      this.operationStartedAt.delete(op.idempotencyKey);
      return true;
    }
    return false;
  }

  /**
   * Clear a pending "Waiting for the agent to reconnect" / "Resuming session…"
   * banner immediately as soon as the live runtime delivers an assistant/agent output
   * for this exact target after the lifecycle operation began.
   */
  noteLiveRuntimeDelivery(
    gatewayUrl: string | null | undefined,
    agentId: string | null | undefined,
    sessionId: string | null | undefined,
    observedAt: number,
    node?: string | null,
  ): boolean {
    if (!gatewayUrl || !agentId || !sessionId || !Number.isFinite(observedAt)) {
      return false;
    }
    const key = agentLifecycleTargetKey(gatewayUrl, agentId, sessionId, node);
    const op = this.operations.get(key);
    if (!op) return false;
    if (op.phase !== "resumed" && !(op.phase === "resuming" && op.action === "resume")) {
      return false;
    }
    const startedAt = this.operationStartedAt.get(op.idempotencyKey) ?? op.updatedAt;
    if (observedAt < startedAt) return false;
    this.cancelPoll(key);
    this.operations.delete(key);
    this.operationBaselineIncarnation.delete(op.idempotencyKey);
    this.operationStartedAt.delete(op.idempotencyKey);
    this.publish();
    return true;
  }

  /**
   * Retire one mounted runtime watch witness (on unmount, disconnect, outage,
   * or accepted row absence) without disturbing any other active watch witness.
   * Immediately re-reconciles affected targets against remaining evidence.
   */
  retireRuntimeWatchWitness(witnessId: string): void {
    if (!witnessId) return;
    const now = this.options.now ?? Date.now;
    let changed = false;
    for (const [key, witnesses] of Array.from(this.watchWitnesses.entries())) {
      if (!witnesses.delete(witnessId)) continue;
      if (witnesses.size === 0) {
        this.watchWitnesses.delete(key);
      }
      if (this.reconcileTargetState(key, now)) {
        changed = true;
      }
    }
    if (changed) this.publish();
  }

  /**
   * Reconcile terminal `"resumed"` banners and settled memory badges against
   * canonical runtime incarnation evidence.
   * - Distinguishes explicit `"watch"` vs `"fleet"` provenance separately from
   *   `authoritativeFleet` completeness, so truncated REST polls cannot borrow
   *   live watch priority.
   * - Binds `"watch"` observations to per-subscription witnesses so retiring a
   *   closed/disconnected watch releases equal-revision settlement to fleet
   *   without invalidating another open pane's live watch.
   * - Records observed live incarnations across all phases so an out-of-band
   *   higher-revision stop before a delayed `"resumed"` status still retires
   *   the superseded banner.
   */
  reconcileCanonicalRuntimes(
    gatewayUrl: string | null | undefined,
    runtimes: readonly NexusRuntime[],
    options: ReconcileRuntimeOptions = {},
  ): void {
    const normalizedGateway = normalizeGatewayUrl(gatewayUrl ?? "");
    if (!normalizedGateway) return;

    const source: "watch" | "fleet" =
      options.source ?? (options.authoritativeFleet === true ? "fleet" : "watch");
    const isFleet = source === "fleet";
    const witnessId = options.watchWitnessId ?? DEFAULT_WATCH_WITNESS_ID;

    const now = this.options.now ?? Date.now;
    let changed = false;
    const touchedKeys = new Set<string>();
    const refreshKeys = new Set<string>();

    for (const row of runtimes) {
      if (!row.agentId || !row.runtimeId) continue;
      const rowKey = agentLifecycleTargetKey(
        normalizedGateway,
        row.agentId,
        row.runtimeId,
        row.node,
      );
      touchedKeys.add(rowKey);
      const pendingFailure = this.operations.get(rowKey);
      // A stale response must not consume the transition before a fresh poll.
      if (pendingFailure?.phase === "failed" && options.observedAt !== undefined &&
          options.observedAt <= pendingFailure.updatedAt) continue;
      const beforeEffective = this.effectiveEvidence(rowKey);
      const nextEvidence = runtimeIncarnationEvidenceOf(row, ++this.evidenceSeq);

      const prevChannel = isFleet
        ? this.fleetEvidence.get(rowKey)
        : this.watchWitnesses.get(rowKey)?.get(witnessId);
      if (
        prevChannel &&
        prevChannel.incarnationRevision > 0 &&
        nextEvidence.incarnationRevision > 0 &&
        nextEvidence.incarnationRevision < prevChannel.incarnationRevision
      ) {
        continue;
      }
      const prevOther = isFleet
        ? this.activeWatchEvidence(rowKey)
        : this.fleetEvidence.get(rowKey);
      if (
        prevOther &&
        prevOther.incarnationRevision > 0 &&
        nextEvidence.incarnationRevision > 0 &&
        nextEvidence.incarnationRevision < prevOther.incarnationRevision
      ) {
        continue;
      }

      this.recordSeenIncarnation(rowKey, nextEvidence);

      if (isFleet) {
        this.fleetEvidence.set(rowKey, nextEvidence);
        // Retire stale watch witnesses when fleet observed a strictly higher
        // positive incarnationRevision or a newer non-live transition.
        const witnesses = this.watchWitnesses.get(rowKey);
        if (witnesses) {
          for (const [wid, wEv] of Array.from(witnesses.entries())) {
            const supersededByRevision =
              nextEvidence.incarnationRevision > 0 &&
              wEv.incarnationRevision > 0 &&
              nextEvidence.incarnationRevision > wEv.incarnationRevision;
            const supersededByNonLive = !nextEvidence.live && wEv.live;
            if (supersededByRevision || supersededByNonLive) {
              witnesses.delete(wid);
            }
          }
          if (witnesses.size === 0) {
            this.watchWitnesses.delete(rowKey);
          }
        }
      } else {
        let witnesses = this.watchWitnesses.get(rowKey);
        if (!witnesses) {
          witnesses = new Map<string, RuntimeIncarnationEvidence>();
          this.watchWitnesses.set(rowKey, witnesses);
        }
        witnesses.set(witnessId, nextEvidence);
        // Retire stale fleet evidence when watch observed a strictly higher
        // positive incarnationRevision or a newer non-live transition.
        if (
          prevOther &&
          ((nextEvidence.incarnationRevision > 0 &&
            prevOther.incarnationRevision > 0 &&
            nextEvidence.incarnationRevision > prevOther.incarnationRevision) ||
            (!nextEvidence.live && prevOther.live))
        ) {
          this.fleetEvidence.delete(rowKey);
        }
      }

      if (this.reconcileTargetState(rowKey, now)) {
        changed = true;
      }
      const afterEffective = this.effectiveEvidence(rowKey);
      const failed = this.operations.get(rowKey);
      if (failed?.phase === "failed" && (options.observedAt ?? 0) > failed.updatedAt &&
          afterEffective === nextEvidence &&
          nextEvidence.live && !nextEvidence.operatorStopped) {
        if (nextEvidence.idle && nextEvidence.turnActive !== true && beforeEffective?.idle === false) {
          this.clearFailure(failed, "ready");
        } else if (beforeEffective?.turnActive === false && nextEvidence.turnActive === true) {
          this.clearFailure(failed, "new_turn");
        }
      }
      const op = this.operations.get(rowKey);
      if (
        op &&
        isActiveLifecyclePhase(op.phase) &&
        this.refreshes.has(rowKey) &&
        afterEffective &&
        (!beforeEffective ||
          beforeEffective.live !== afterEffective.live ||
          beforeEffective.idle !== afterEffective.idle ||
          beforeEffective.operatorStopped !== afterEffective.operatorStopped ||
          beforeEffective.incarnationId !== afterEffective.incarnationId ||
          beforeEffective.incarnationRevision !== afterEffective.incarnationRevision)
      ) {
        refreshKeys.add(rowKey);
      }
    }

    // For an explicit per-subscription watch witness, absence of a previously
    // witnessed target on the same gateway retires that witness for the absent
    // target without affecting other witnesses.
    if (!isFleet && options.watchWitnessId) {
      const gatewayPrefix = `${normalizedGateway}\u0000`;
      for (const [key, witnesses] of Array.from(this.watchWitnesses.entries())) {
        if (!key.startsWith(gatewayPrefix) || touchedKeys.has(key)) continue;
        if (!witnesses.delete(witnessId)) continue;
        if (witnesses.size === 0) {
          this.watchWitnesses.delete(key);
        }
        if (this.reconcileTargetState(key, now)) {
          changed = true;
        }
      }
    }

    if (changed) this.publish();
    for (const key of refreshKeys) {
      this.triggerStatusRefresh(key);
    }
  }

  /**
   * Consume a Gateway pushed `agent.lifecycle` frame.
   * Validates Gateway URL, target identity, commandId, and monotonic push
   * revision, then triggers one coalesced authoritative status read for any
   * matching active lifecycle operation (zero polling timers).
   */
  applyPushedLifecycleEvent(
    gatewayUrl: string | null | undefined,
    rawFrame: unknown,
  ): boolean {
    const normalizedGateway = normalizeGatewayUrl(gatewayUrl ?? "");
    if (!normalizedGateway || !rawFrame || typeof rawFrame !== "object" || Array.isArray(rawFrame)) {
      return false;
    }
    const frame = rawFrame as Record<string, unknown>;
    if (frame.t !== "agent.lifecycle") return false;
    const agentId = typeof frame.agentId === "string" ? frame.agentId.trim() : "";
    const phase = typeof frame.phase === "string" ? frame.phase.trim() : "";
    if (!agentId || !phase) return false;
    const sessionId =
      typeof frame.sessionId === "string" && frame.sessionId.trim()
        ? frame.sessionId.trim()
        : null;
    const commandId =
      typeof frame.commandId === "string" && frame.commandId.trim()
        ? frame.commandId.trim()
        : null;
    const pushRevision =
      typeof frame.revision === "number" &&
      Number.isSafeInteger(frame.revision) &&
      frame.revision >= 0
        ? frame.revision
        : null;

    const frameNode =
      typeof frame.node === "string" && frame.node.trim()
        ? frame.node.trim().toLowerCase()
        : null;
    const matchedKeys: string[] = [];
    if (sessionId) {
      const exactKey = agentLifecycleTargetKey(
        normalizedGateway,
        agentId,
        sessionId,
        frameNode,
      );
      if (this.operations.has(exactKey)) {
        matchedKeys.push(exactKey);
      }
    } else {
      for (const [key, op] of this.operations.entries()) {
        if (
          normalizeGatewayUrl(op.gatewayUrl) === normalizedGateway &&
          op.agentId === agentId &&
          (op.node ?? null) === frameNode
        ) {
          matchedKeys.push(key);
        }
      }
    }
    if (matchedKeys.length === 0) return false;

    let applied = false;
    for (const key of matchedKeys) {
      const op = this.operations.get(key);
      const handle = this.refreshes.get(key);
      if (!op || !handle || handle.cancelled || isTerminalLifecyclePhase(op.phase)) {
        continue;
      }
      if (commandId !== null && op.commandId !== commandId) {
        continue;
      }
      if (pushRevision !== null && pushRevision < handle.lastPushRevision) {
        continue;
      }
      if (pushRevision !== null) {
        handle.lastPushRevision = pushRevision;
      }
      applied = true;
      this.triggerStatusRefresh(key);
    }
    return applied;
  }

  clearFailure(
    op: AgentLifecycleOperation,
    reason: "dismissed" | "new_turn" | "ready" | "in_context",
  ): void {
    const { gatewayUrl, agentId, sessionId, node } = op;
    // A stale menu must never clear a later operation on the same lane.
    if (op.phase !== "failed" || this.getOperation(gatewayUrl, agentId, sessionId, node) !== op) return;
    this.clearOperation(gatewayUrl, agentId, sessionId, node);
    emitChatStreamLog({
      event: "agent.lifecycle.failure_cleared",
      summary: "Cleared failed lifecycle badge",
      level: "info", outcome: "ok", sessionId,
      data: { agentId, action: op.action, commandId: op.commandId, reason },
    });
  }

  clearOperation(
    gatewayUrl: string,
    agentId: string,
    sessionId: string,
    node?: string | null,
  ): void {
    const key = agentLifecycleTargetKey(gatewayUrl, agentId, sessionId, node);
    this.cancelPoll(key);
    const prev = this.operations.get(key);
    if (prev) {
      this.operationBaselineIncarnation.delete(prev.idempotencyKey);
      this.operationStartedAt.delete(prev.idempotencyKey);
    }
    const removedOp = this.operations.delete(key);
    const removedSettled = this.settledResults.delete(key);
    if (removedOp || removedSettled) {
      this.publish();
    }
  }

  disposeAll(): void {
    for (const key of Array.from(this.refreshes.keys())) {
      this.cancelPoll(key);
    }
    this.watchWitnesses.clear();
    this.fleetEvidence.clear();
    this.seenIncarnationMaxRev.clear();
    this.operationBaselineIncarnation.clear();
    this.operationStartedAt.clear();
    const hadAny = this.operations.size > 0 || this.settledResults.size > 0;
    this.operations.clear();
    this.settledResults.clear();
    if (hadAny) {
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
      target.node,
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
          // Already accepted with a known commandId: re-read status instead of
          // minting a duplicate command.
          this.startStatusTracking(key, existing, context);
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

    this.settledResults.delete(key);

    const startedAt = now();
    const baselineIncarnationId = this.effectiveEvidence(key)?.incarnationId ?? null;
    this.operationBaselineIncarnation.set(idempotencyKey, baselineIncarnationId);
    this.operationStartedAt.set(idempotencyKey, startedAt);

    const pending: AgentLifecycleOperation = {
      gatewayUrl: target.gatewayUrl,
      agentId: target.agentId,
      sessionId: target.sessionId,
      ...(target.node ? { node: target.node } : {}),
      action,
      idempotencyKey,
      commandId: null,
      receiptStatus: null,
      phase: "queued",
      reason: null,
      detail: null,
      memory: null,
      reboundIncarnation: null,
      revision: -1,
      submitting: true,
      error: null,
      updatedAt: startedAt,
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
        ...(target.node ? { node: target.node } : {}),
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

    // Immediately read initial status once, then advance strictly via pushed
    // Gateway agent.lifecycle / canonical runtime events (no polling timers).
    this.startStatusTracking(key, accepted, context);
    return accepted;
  }

  private startStatusTracking(
    key: string,
    accepted: AgentLifecycleOperation,
    context: LifecycleAuthorityContext,
  ): void {
    this.cancelPoll(key);
    if (!accepted.commandId) return;
    const handle: StatusRefreshHandle = {
      context,
      commandId: accepted.commandId,
      idempotencyKey: accepted.idempotencyKey,
      inFlight: false,
      pendingRefresh: false,
      cancelled: false,
      consecutiveErrors: 0,
      lastPushRevision: -1,
    };
    this.refreshes.set(key, handle);
    this.triggerStatusRefresh(key);
  }

  private triggerStatusRefresh(key: string): void {
    const handle = this.refreshes.get(key);
    if (!handle || handle.cancelled) return;
    if (this.authorityKey !== handle.context.authorityKey) return;
    if (handle.inFlight) {
      handle.pendingRefresh = true;
      return;
    }
    void this.readStatusOnce(key, handle);
  }

  private async readStatusOnce(
    key: string,
    handle: StatusRefreshHandle,
  ): Promise<void> {
    if (handle.cancelled || this.authorityKey !== handle.context.authorityKey) {
      return;
    }
    if (this.refreshes.get(key) !== handle) return;
    const current = this.operations.get(key);
    if (
      !current ||
      current.commandId !== handle.commandId ||
      current.idempotencyKey !== handle.idempotencyKey
    ) {
      return;
    }

    handle.inFlight = true;
    handle.pendingRefresh = false;
    const now = this.options.now ?? Date.now;
    let shouldRetryPending = false;
    try {
      const rawStatus = await this.transport.readStatus({
        agentId: current.agentId,
        commandId: handle.commandId,
        sessionId: current.sessionId,
        action: current.action,
        expectedGatewayUrl: current.gatewayUrl,
        ...(current.node ? { node: current.node } : {}),
        ...(handle.context.expectedOperator
          ? { expectedOperator: handle.context.expectedOperator }
          : {}),
        ...(handle.context.expectedSourceGeneration
          ? { expectedSourceGeneration: handle.context.expectedSourceGeneration }
          : {}),
      });
      if (handle.cancelled || this.authorityKey !== handle.context.authorityKey) {
        return;
      }
      if (this.refreshes.get(key) !== handle) return;
      const latest = this.operations.get(key);
      if (
        !latest ||
        latest.commandId !== handle.commandId ||
        latest.idempotencyKey !== handle.idempotencyKey
      ) {
        return;
      }

      const status = parseLifecycleStatus(rawStatus, {
        commandId: handle.commandId,
        agentId: latest.agentId,
        sessionId: latest.sessionId,
        action: latest.action,
      });
      handle.consecutiveErrors = 0;

      // Monotonic revision guard: ignore stale lower revisions.
      if (status.revision < latest.revision) {
        shouldRetryPending = handle.pendingRefresh;
        return;
      }

      const next: AgentLifecycleOperation = {
        ...latest,
        phase: status.phase,
        reason: status.reason ?? null,
        detail: status.detail ?? null,
        memory: status.memory ?? null,
        reboundIncarnation: status.reboundIncarnation ?? null,
        revision: status.revision,
        error: null,
        updatedAt: now(),
      };
      this.operations.set(key, next);
      // Handle reverse arrival ordering (e.g. cold Resume where the new
      // incarnation arrived idle before the status read returned "resumed").
      if (next.phase === "resumed") {
        this.settleResumedIfMatched(
          key,
          next,
          this.effectiveEvidence(key),
          now,
        );
      }
      this.publish();

      if (isTerminalLifecyclePhase(next.phase)) {
        this.cancelPoll(key);
        this.options.onTerminal?.(next);
        return;
      }
      shouldRetryPending = handle.pendingRefresh;
    } catch (error) {
      if (handle.cancelled || this.authorityKey !== handle.context.authorityKey) {
        return;
      }
      if (this.refreshes.get(key) !== handle) return;
      const latest = this.operations.get(key);
      if (
        !latest ||
        latest.commandId !== handle.commandId ||
        latest.idempotencyKey !== handle.idempotencyKey
      ) {
        return;
      }
      handle.consecutiveErrors += 1;
      const message = error instanceof Error ? error.message : String(error);
      const fatal =
        /mismatch|unexpected lifecycle status field|invalid lifecycle status|40[134]/i.test(
          message,
        ) || handle.consecutiveErrors >= MAX_CONSECUTIVE_REFRESH_ERRORS;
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
      shouldRetryPending = handle.pendingRefresh;
    } finally {
      handle.inFlight = false;
      if (
        shouldRetryPending &&
        !handle.cancelled &&
        this.refreshes.get(key) === handle &&
        this.authorityKey === handle.context.authorityKey
      ) {
        handle.pendingRefresh = false;
        void this.readStatusOnce(key, handle);
      }
    }
  }

  private cancelPoll(key: string): void {
    const existing = this.refreshes.get(key);
    if (!existing) return;
    existing.cancelled = true;
    existing.pendingRefresh = false;
    this.refreshes.delete(key);
  }

  private publish(): void {
    this.snapshotCache = new Map(this.operations);
    for (const listener of this.listeners) {
      listener();
    }
  }
}
