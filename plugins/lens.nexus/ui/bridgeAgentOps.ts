// Local bridge SDK client for agent and session operations (rename, kill,
// switch mode, fork, rewind, slash commands, session skills, avatar, job role,
// access summary, and activity history).
// Translates Lens requests into strict-provenance `core.query` reads and
// operator-signed `live.command` mutations over `lens-bridge.sock` with zero
// Gateway HTTP calls.

import type { BridgeCommandOutcome, BridgeCommandsClient } from "./bridgeCommands";
import type { AgentActivityHistory } from "./components/AgentActivityBars";
import type { AgentSkillEntry, SessionSkillsResult } from "./composerCommands";
import type { NexusAgentAvatarMetadata } from "./model";
import type { RoleAgentAccessSummaryResult } from "@/stores/roles";
import type { NexusCommandCatalog } from "./runtime";
import type { NexusHistoryRpcResult } from "./sessionHistory";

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

function generateCallId(prefix: string): string {
  const suffix =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${suffix}`;
}

function assertOutcomeResult(outcome: BridgeCommandOutcome, fallbackMessage: string): unknown {
  if (outcome.status === "done") return outcome.result;
  const message =
    ("message" in outcome && outcome.message?.trim()) || fallbackMessage;
  throw new Error(message);
}

export async function renameAgentOverBridge(
  client: BridgeCommandsClient,
  input: { source: string; newName: string },
): Promise<{ name: string; agentId?: string; sessionId?: string; previous?: string | null }> {
  const outcome = await client.runAgentOpsCommand(
    generateCallId("agent-rename"),
    "agent.rename",
    {
      source: input.source.trim(),
      newName: input.newName.trim(),
    },
  );
  const raw = asRecord(assertOutcomeResult(outcome, "Could not rename agent over bridge."));
  const name = asNonEmptyString(raw?.name) ?? input.newName.trim();
  const agentId = asNonEmptyString(raw?.agentId) ?? undefined;
  const sessionId = asNonEmptyString(raw?.sessionId) ?? undefined;
  const previous = asNonEmptyString(raw?.previous) ?? null;
  return {
    name,
    ...(agentId ? { agentId } : {}),
    ...(sessionId ? { sessionId } : {}),
    previous,
  };
}

export async function killAgentOverBridge(
  client: BridgeCommandsClient,
  input: { name: string; agentId?: string },
): Promise<void> {
  const params: Record<string, unknown> = { name: input.name.trim() };
  if (input.agentId?.trim()) params.agentId = input.agentId.trim();
  const outcome = await client.runAgentOpsCommand(
    generateCallId("agent-kill"),
    "agent.kill",
    params,
  );
  assertOutcomeResult(outcome, "Could not kill agent over bridge.");
}

export async function switchSessionModeOverBridge(
  client: BridgeCommandsClient,
  input: { sessionId: string; agentId?: string; mode: "headed" | "headless" },
): Promise<{
  ok: boolean;
  sessionId: string;
  agentId: string;
  mode: "headed" | "headless";
  transportMode: string;
  runtimeId?: string;
}> {
  const params: Record<string, unknown> = {
    sessionId: input.sessionId.trim(),
    mode: input.mode,
  };
  if (input.agentId?.trim()) params.agentId = input.agentId.trim();
  const outcome = await client.runAgentOpsCommand(
    generateCallId("agent-switch-mode"),
    "agent.switch_mode",
    params,
  );
  const raw = asRecord(assertOutcomeResult(outcome, "Could not switch session mode over bridge."));
  const modeVal = raw?.mode === "headless" ? "headless" : raw?.mode === "headed" ? "headed" : input.mode;
  const sessionId = asNonEmptyString(raw?.sessionId) ?? input.sessionId.trim();
  const agentId = asNonEmptyString(raw?.agentId) ?? input.agentId?.trim() ?? "";
  const transportMode =
    asNonEmptyString(raw?.transportMode) ?? (modeVal === "headless" ? "acp" : "pty");
  const runtimeId = asNonEmptyString(raw?.runtimeId) ?? sessionId;
  return {
    ok: raw?.ok !== false,
    sessionId,
    agentId,
    mode: modeVal,
    transportMode,
    runtimeId,
  };
}

export async function forkSessionOverBridge(
  client: BridgeCommandsClient,
  input: {
    agentId: string;
    sessionId: string;
    messageId?: string;
    messageOrdinal?: number;
    nativeMessageId?: string;
    nativeTurnId?: string;
    cwd?: string;
    label?: string;
    mode?: string;
  },
): Promise<NexusHistoryRpcResult> {
  const params: Record<string, unknown> = {
    agentId: input.agentId.trim(),
    sessionId: input.sessionId.trim(),
  };
  if (input.messageId) params.messageId = input.messageId;
  if (input.messageOrdinal !== undefined) params.messageOrdinal = input.messageOrdinal;
  if (input.nativeMessageId) params.nativeMessageId = input.nativeMessageId;
  if (input.nativeTurnId) params.nativeTurnId = input.nativeTurnId;
  if (input.cwd) params.cwd = input.cwd;
  if (input.label) params.label = input.label;
  if (input.mode) params.mode = input.mode;

  const outcome = await client.runAgentOpsCommand(
    generateCallId("session-fork"),
    "session.fork",
    params,
  );
  return assertOutcomeResult(
    outcome,
    "Could not fork session over bridge.",
  ) as NexusHistoryRpcResult;
}

export async function rewindSessionOverBridge(
  client: BridgeCommandsClient,
  input: {
    agentId: string;
    sessionId: string;
    messageId?: string;
    messageOrdinal?: number;
    nativeMessageId?: string;
    nativeTurnId?: string;
    targetPromptText?: string;
    stepsFromNewest?: number;
    contextOnly?: boolean;
    reason?: string;
  },
): Promise<NexusHistoryRpcResult> {
  const params: Record<string, unknown> = {
    agentId: input.agentId.trim(),
    sessionId: input.sessionId.trim(),
    contextOnly: input.contextOnly ?? true,
  };
  if (input.messageId) params.messageId = input.messageId;
  if (input.messageOrdinal !== undefined) params.messageOrdinal = input.messageOrdinal;
  if (input.nativeMessageId) params.nativeMessageId = input.nativeMessageId;
  if (input.nativeTurnId) params.nativeTurnId = input.nativeTurnId;
  if (input.targetPromptText) params.targetPromptText = input.targetPromptText;
  if (input.stepsFromNewest !== undefined) params.stepsFromNewest = input.stepsFromNewest;
  if (input.reason) params.reason = input.reason;

  const outcome = await client.runAgentOpsCommand(
    generateCallId("session-rewind"),
    "session.rewind",
    params,
  );
  return assertOutcomeResult(
    outcome,
    "Could not rewind session over bridge.",
  ) as NexusHistoryRpcResult;
}

export async function readCommandCatalogOverBridge(
  client: BridgeCommandsClient,
  input: { agentId?: string | null; sessionId?: string | null; name?: string | null; harness?: string | null },
): Promise<NexusCommandCatalog | null> {
  const params: Record<string, unknown> = {};
  if (input.agentId?.trim()) params.agentId = input.agentId.trim();
  if (input.sessionId?.trim()) params.sessionId = input.sessionId.trim();
  if (input.name?.trim()) params.name = input.name.trim();
  if (input.harness?.trim()) params.harness = input.harness.trim();
  const raw = await client.queryAgentOps("session.commands", params);
  const obj = asRecord(raw);
  if (!obj || !Array.isArray(obj.commands)) return null;
  return obj as unknown as NexusCommandCatalog;
}

export async function invokeSessionCommandOverBridge(
  client: BridgeCommandsClient,
  input: {
    agentId?: string;
    sessionId?: string;
    name?: string;
    command: string;
    args?: Record<string, string | number | boolean> | string;
    clientCommandId?: string;
  },
): Promise<void> {
  const params: Record<string, unknown> = {
    command: input.command.trim(),
  };
  if (input.agentId?.trim()) params.agentId = input.agentId.trim();
  if (input.sessionId?.trim()) params.sessionId = input.sessionId.trim();
  if (input.name?.trim()) params.name = input.name.trim();
  if (input.args !== undefined) params.args = input.args;
  if (input.clientCommandId?.trim()) params.clientCommandId = input.clientCommandId.trim();
  const callId = input.clientCommandId?.trim() || generateCallId("session-command");
  const outcome = await client.runAgentOpsCommand(callId, "session.command", params);
  assertOutcomeResult(outcome, `Could not run /${input.command} over bridge.`);
}

export async function readSessionSkillsOverBridge(
  client: BridgeCommandsClient,
  input: {
    harness?: string | null;
    cwd?: string | null;
    agentId?: string | null;
    sessionId?: string | null;
  },
): Promise<SessionSkillsResult> {
  const params: Record<string, unknown> = {};
  if (input.harness?.trim()) params.harness = input.harness.trim();
  if (input.cwd?.trim()) params.cwd = input.cwd.trim();
  if (input.agentId?.trim()) params.agentId = input.agentId.trim();
  if (input.sessionId?.trim()) params.sessionId = input.sessionId.trim();
  const raw = await client.queryAgentOps("session.skills", params);
  const obj = asRecord(raw);
  const skills = Array.isArray(obj?.skills) ? (obj.skills as AgentSkillEntry[]) : [];
  return {
    harness: asNonEmptyString(obj?.harness),
    skills,
  };
}

export async function setAgentAvatarOverBridge(
  client: BridgeCommandsClient,
  input: { agentRef: string; avatar: NexusAgentAvatarMetadata | null },
): Promise<{ ok: true; agentRef: string; avatar: NexusAgentAvatarMetadata | null }> {
  const outcome = await client.runAgentOpsCommand(
    generateCallId("agent-avatar"),
    "agent.avatar.set",
    {
      agentRef: input.agentRef.trim(),
      avatar: input.avatar,
    },
  );
  const raw = asRecord(assertOutcomeResult(outcome, "Could not update agent avatar over bridge."));
  return {
    ok: true,
    agentRef: asNonEmptyString(raw?.agentRef) ?? input.agentRef.trim(),
    avatar: (raw?.avatar as NexusAgentAvatarMetadata | null | undefined) ?? input.avatar,
  };
}

export async function setAgentJobRoleOverBridge(
  client: BridgeCommandsClient,
  input: { agentRef: string; jobRole: string | null },
): Promise<{ ok: true; agentRef: string; jobRole: string | null }> {
  const outcome = await client.runAgentOpsCommand(
    generateCallId("agent-job-role"),
    "agent.job_role.set",
    {
      agentRef: input.agentRef.trim(),
      jobRole: input.jobRole,
    },
  );
  const raw = asRecord(assertOutcomeResult(outcome, "Could not update agent job role over bridge."));
  return {
    ok: true,
    agentRef: asNonEmptyString(raw?.agentRef) ?? input.agentRef.trim(),
    jobRole: asNonEmptyString(raw?.jobRole) ?? input.jobRole,
  };
}

export async function readAgentAccessOverBridge(
  client: BridgeCommandsClient,
  input: { agentId: string; harness?: string | null; cwd?: string | null; project?: string | null },
): Promise<RoleAgentAccessSummaryResult> {
  const params: Record<string, unknown> = { agentId: input.agentId.trim() };
  if (input.harness?.trim()) params.harness = input.harness.trim();
  if (input.cwd?.trim()) params.cwd = input.cwd.trim();
  if (input.project?.trim()) params.project = input.project.trim();
  const raw = await client.queryAgentOps("agent.access", params);
  return raw as RoleAgentAccessSummaryResult;
}

export async function readAgentActivityOverBridge(
  client: BridgeCommandsClient,
  input: { agentId: string; buckets?: number; bucket?: "5m" | "1h" | "4h" },
): Promise<AgentActivityHistory> {
  const params: Record<string, unknown> = {
    agentId: input.agentId.trim(),
    buckets: input.buckets ?? 42,
    bucket: input.bucket ?? "1h",
  };
  const raw = await client.queryAgentOps("agent.activity", params);
  const obj = asRecord(raw);
  if (obj?.available === true && Array.isArray(obj.points)) {
    return obj as unknown as AgentActivityHistory;
  }
  return { available: false };
}
