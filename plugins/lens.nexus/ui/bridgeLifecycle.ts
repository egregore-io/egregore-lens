// Local bridge agent lifecycle adapter (spawn, stop, resume, restart).
// Translates Lens agent launch args and `AgentLifecycleTracker` transport calls
// into operator-signed `live.command` requests over `lens-bridge.sock` with zero
// Gateway HTTP calls.

import { humanDisplayName } from "@/lib/humanLabels";
import type {
  LifecycleTransport,
  RuntimeLifecycleAction,
  RuntimeLifecycleReceipt,
  RuntimeLifecycleStatus,
} from "./agentLifecycle";
import type {
  BridgeAgentSpawnInput,
  BridgeCommandOutcome,
  BridgeCommandsClient,
} from "./bridgeCommands";
import type { NexusAgentLaunchArgs, NexusAgentLaunchResult } from "./model";
import type { AgentDoctorSnapshot } from "./wedgeCheck";

export type BridgeAgentDoctorRpcResponse = {
  available: boolean;
  checkedAtMs?: number | null;
  healthy?: boolean | null;
  agent?: AgentDoctorSnapshot | null;
  reason?: string | null;
};

export type BridgeFinishedSubagent = {
  id: string;
  parentSessionId: string;
  parentAgentId?: string | null;
  parentRuntimeId?: string | null;
  label: string;
  role?: string | null;
  status: string;
  startedAt?: string | null;
  finishedAt: string;
  durationMs?: number | null;
  summary?: string | null;
};

export type BridgeSessionSubagentsReply =
  | { available: false }
  | { available: true; sessionId: string; subagents: BridgeFinishedSubagent[] };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function generateBridgeCallId(prefix: string): string {
  const suffix =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${suffix}`;
}

/**
 * Project Core's `agent.doctor` response into Lens's per-session
 * `AgentDoctorRpcResponse` shape (matching backend.py's sessionId -> agentId ->
 * single-entry selection).
 */
export function projectBridgeAgentDoctor(
  raw: unknown,
  selector: { sessionId?: string | null; agentId?: string | null } = {},
): BridgeAgentDoctorRpcResponse {
  const payload = asRecord(raw);
  if (!payload) {
    return { available: false, reason: "invalid_doctor_response" };
  }
  const checkedAtMs = asFiniteNumber(payload.checkedAtMs);
  const rawAgents = Array.isArray(payload.agents) ? payload.agents : [];
  const entries: AgentDoctorSnapshot[] = [];
  for (const item of rawAgents) {
    const obj = asRecord(item);
    if (!obj) continue;
    const sessionId = asNonEmptyString(obj.sessionId);
    if (!sessionId) continue;
    entries.push({
      ...(obj as unknown as AgentDoctorSnapshot),
      sessionId,
      checkedAtMs: asFiniteNumber(obj.checkedAtMs) ?? checkedAtMs,
    });
  }
  const wantedSession = selector.sessionId?.trim() || "";
  const wantedAgent = selector.agentId?.trim() || "";
  let matched: AgentDoctorSnapshot | null = null;
  if (wantedSession) {
    matched = entries.find((e) => e.sessionId === wantedSession) ?? null;
  } else if (wantedAgent) {
    matched = entries.find((e) => e.agentId === wantedAgent) ?? null;
  } else if (entries.length === 1) {
    matched = entries[0]!;
  }
  const healthy =
    matched !== null
      ? matched.healthy
      : typeof payload.healthy === "boolean"
        ? payload.healthy
        : null;
  return {
    available: true,
    checkedAtMs,
    healthy,
    agent: matched,
  };
}

/**
 * Project Core's `local.runtime.subagentsRecent` response into Lens's
 * `session_subagents` shape (`FinishedSubagent[]`, excluding live items).
 */
export function projectBridgeRecentSubagents(
  raw: unknown,
  sessionId: string,
): BridgeSessionSubagentsReply {
  const payload = asRecord(raw);
  if (!payload || !Array.isArray(payload.subagents)) {
    return { available: false };
  }
  const subagents: BridgeFinishedSubagent[] = [];
  for (const item of payload.subagents) {
    const obj = asRecord(item);
    if (!obj || obj.live === true) continue;
    const id = asNonEmptyString(obj.id);
    const finishedAtMs = asFiniteNumber(obj.finishedAt);
    if (!id || finishedAtMs === null || finishedAtMs <= 0) continue;
    const parentRuntimeId = asNonEmptyString(obj.runtimeId) ?? sessionId;
    const parentAgentId = asNonEmptyString(obj.agentId);
    const who = asNonEmptyString(obj.who);
    const task = asNonEmptyString(obj.task);
    const startedAtMs = asFiniteNumber(obj.startedAt);
    const durationMs = asFiniteNumber(obj.durationMs);
    const status = asNonEmptyString(obj.status) ?? "completed";
    subagents.push({
      id,
      parentSessionId: parentRuntimeId,
      parentAgentId,
      parentRuntimeId,
      label: humanDisplayName(task ?? who, "Background agent", id),
      role: who,
      status,
      startedAt:
        startedAtMs !== null && startedAtMs > 0 ? new Date(startedAtMs).toISOString() : null,
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs,
      summary: task,
    });
  }
  return { available: true, sessionId, subagents };
}

export function projectBridgeAcpStateToModelCatalog(raw: unknown): unknown {
  const value = asRecord(raw);
  if (!value) return raw;
  // Already projected into Gateway `/models` shape.
  if (Array.isArray(value.selectors) && typeof value.availability === "string") {
    return value;
  }
  const binding = asRecord(value.binding);
  const backend = value.backend;
  if (
    value.version !== 1 ||
    !binding ||
    (backend !== "acp" && backend !== "headed" && backend !== "unsupported") ||
    typeof value.revision !== "number"
  ) {
    return value;
  }
  const session = asRecord(value.session);
  const configOptions = Array.isArray(session?.configOptions) ? session.configOptions : [];
  const selectors = configOptions.filter(
    (option): option is Record<string, unknown> =>
      option !== null &&
      typeof option === "object" &&
      !Array.isArray(option) &&
      (option as Record<string, unknown>).category === "model",
  );
  const hasThoughtLevelSelector = configOptions.some(
    (option) =>
      option !== null &&
      typeof option === "object" &&
      !Array.isArray(option) &&
      (option as Record<string, unknown>).category === "thought_level",
  );
  const methods = Array.isArray(value.methods)
    ? value.methods.filter((m): m is string => typeof m === "string")
    : [];
  const legacy = session && "models" in session ? session.models : undefined;
  const headed = backend === "headed";
  const modelCatalog = headed ? asRecord(value.modelCatalog) : null;
  const reportedActive = headed && value.reportedActive !== undefined ? value.reportedActive : null;
  const reasonRaw = typeof value.reason === "string" ? value.reason : null;
  const unverified = backend === "acp" && reasonRaw === "native_model_configuration_unverified";
  const headedOptions = Array.isArray(modelCatalog?.options) ? modelCatalog.options : [];
  const available =
    !unverified &&
    (headed
      ? Boolean(headedOptions.length && methods.includes("_nexus/session/queue_model_switch"))
      : Boolean(selectors.length || legacy));
  const unavailable = unverified || (headed && Boolean(reasonRaw || modelCatalog));
  const effortAvailability: "available" | "unavailable" | "unsupported" = headed
    ? available && modelCatalog?.effortAvailability === "available"
      ? "available"
      : "unavailable"
    : backend === "acp"
      ? hasThoughtLevelSelector
        ? "available"
        : "unavailable"
      : "unavailable";
  return {
    version: 1,
    binding,
    backend,
    revision: value.revision,
    availability: available ? "available" : unavailable ? "unavailable" : "unsupported",
    effortAvailability,
    reason: available
      ? null
      : (reasonRaw ??
        (headed && !modelCatalog
          ? "headed_config_unsupported"
          : "native_model_catalog_unavailable")),
    ...(modelCatalog ? { modelCatalog } : {}),
    ...(headed && value.modelSwitch !== undefined ? { modelSwitch: value.modelSwitch } : {}),
    configOptions,
    selectors,
    configured: selectors.map((option) => ({
      configId: option.id,
      value: option.currentValue,
    })),
    ...(legacy !== undefined ? { models: legacy } : {}),
    reportedActive,
    methods,
    ...(value.historyCapabilities ? { historyCapabilities: value.historyCapabilities } : {}),
    ...(value.backgroundCapabilities ? { backgroundCapabilities: value.backgroundCapabilities } : {}),
  };
}

export function buildBridgeSpawnInput(
  args: NexusAgentLaunchArgs,
  callId: string = generateBridgeCallId("lens-spawn"),
): BridgeAgentSpawnInput {
  const launchConfig: Record<string, unknown> = {};
  if (args.setup?.skills && Object.keys(args.setup.skills).length > 0) {
    launchConfig.skills = args.setup.skills;
  }
  if (args.setup?.mcpServers && Object.keys(args.setup.mcpServers).length > 0) {
    launchConfig.mcpServers = args.setup.mcpServers;
  }
  if (typeof args.setup?.instructions === "string" && args.setup.instructions.trim().length > 0) {
    launchConfig.standingInstructions = args.setup.instructions;
  }
  return {
    callId,
    kind: args.kind,
    ...(args.name?.trim() ? { name: args.name.trim() } : {}),
    ...(args.cwd?.trim() ? { cwd: args.cwd.trim() } : {}),
    ...(args.project?.trim() ? { project: args.project.trim() } : {}),
    ...(args.role?.trim() ? { role: args.role.trim() } : {}),
    ...(typeof args.initialPrompt === "string" && args.initialPrompt.length > 0
      ? { initialPrompt: args.initialPrompt }
      : {}),
    ...(args.headless === true ? { headless: true } : {}),
    ...(args.returnWhenStarting === true ? { returnWhenStarting: true } : {}),
    ...(args.model?.trim() ? { model: args.model.trim() } : {}),
    ...(args.effort?.trim() ? { effort: args.effort.trim() } : {}),
    ...(Object.keys(launchConfig).length > 0 ? { launchConfig } : {}),
  };
}

export function parseBridgeSpawnResult(
  raw: unknown,
  fallbackName?: string,
): NexusAgentLaunchResult {
  const obj = asRecord(raw);
  const sessionId =
    asNonEmptyString(obj?.sessionId) ??
    asNonEmptyString(obj?.session_id) ??
    asNonEmptyString(obj?.runtimeId);
  const name =
    asNonEmptyString(obj?.name) ??
    asNonEmptyString(fallbackName);
  if (!sessionId || !name) {
    throw new Error("Nexus returned an invalid agent launch response");
  }
  const agentId = asNonEmptyString(obj?.agentId) ?? asNonEmptyString(obj?.agent_id);
  const state = asNonEmptyString(obj?.state);
  return {
    name,
    sessionId,
    ...(agentId ? { agentId } : {}),
    ...(state ? { state } : {}),
  };
}

export async function spawnAgentOverBridge(
  commands: Pick<BridgeCommandsClient, "spawnAgent">,
  args: NexusAgentLaunchArgs,
  callId?: string,
): Promise<NexusAgentLaunchResult> {
  const input = buildBridgeSpawnInput(args, callId);
  const outcome = await commands.spawnAgent(input);
  if (outcome.status === "done") {
    return parseBridgeSpawnResult(outcome.result, args.name);
  }
  const message =
    "message" in outcome && outcome.message
      ? outcome.message
      : `Agent launch did not complete (${outcome.status})`;
  const error = new Error(message) as Error & { kind?: string };
  error.kind = outcome.status;
  throw error;
}

function outcomeToLifecycleStatus(
  commandId: string,
  agentId: string,
  sessionId: string,
  action: RuntimeLifecycleAction,
  outcome: BridgeCommandOutcome,
): RuntimeLifecycleStatus {
  if (outcome.status === "done") {
    if (action === "stop") {
      return {
        commandId,
        agentId,
        sessionId,
        action,
        phase: "stopped",
        reason: "operator_stopped",
        revision: 1,
      };
    }
    return {
      commandId,
      agentId,
      sessionId,
      action,
      phase: "resumed",
      reason: null,
      revision: 1,
    };
  }
  if (outcome.status === "unknown") {
    return {
      commandId,
      agentId,
      sessionId,
      action,
      phase: "unknown",
      reason: "outcome_unconfirmed",
      revision: 1,
    };
  }
  return {
    commandId,
    agentId,
    sessionId,
    action,
    phase: "failed",
    reason: action === "resume" ? "resume_failed" : null,
    revision: 1,
  };
}

/**
 * Bridge-backed `LifecycleTransport` for local `AgentLifecycleTracker` stop /
 * resume / restart operations. Records exact settled status per `commandId` so
 * `AgentLifecycleTracker.readStatus` completes without any Gateway HTTP round-trip
 * and reconciles readiness strictly from live bridge roster updates.
 */
export function createBridgeLifecycleTransport(
  commands: Pick<BridgeCommandsClient, "stopAgent" | "resumeAgent" | "restartAgent">,
  options: {
    now?: () => number;
    onSettled?: () => void;
  } = {},
): LifecycleTransport {
  const statuses = new Map<string, RuntimeLifecycleStatus>();
  const now = options.now ?? Date.now;

  return {
    async submit(args): Promise<RuntimeLifecycleReceipt> {
      const callId = args.idempotencyKey;
      const input = {
        callId,
        sessionId: args.sessionId,
        agentId: args.agentId,
      };
      let outcome: BridgeCommandOutcome;
      if (args.action === "stop") {
        outcome = await commands.stopAgent(input);
      } else if (args.action === "resume") {
        outcome = await commands.resumeAgent(input);
      } else {
        outcome = await commands.restartAgent(input);
      }

      if (outcome.status === "rejected" || outcome.status === "not_sent") {
        const prefix = outcome.status === "rejected" ? "400 " : "";
        throw new Error(`${prefix}${outcome.message}`);
      }

      const status = outcomeToLifecycleStatus(
        callId,
        args.agentId,
        args.sessionId,
        args.action,
        outcome,
      );
      statuses.set(callId, status);
      if (statuses.size > 64) {
        const oldest = statuses.keys().next().value;
        if (oldest !== undefined) statuses.delete(oldest);
      }
      options.onSettled?.();

      return {
        commandId: callId,
        status: outcome.status === "done" ? "done" : "error",
        createdAt: now(),
        revision: 1,
        seq: 1,
        sessionId: args.sessionId,
      };
    },
    async readStatus(args): Promise<RuntimeLifecycleStatus> {
      const stored = statuses.get(args.commandId);
      if (stored) return stored;
      return {
        commandId: args.commandId,
        agentId: args.agentId,
        sessionId: args.sessionId,
        action: args.action,
        phase: "unknown",
        reason: "outcome_unconfirmed",
        revision: 0,
      };
    },
  };
}
