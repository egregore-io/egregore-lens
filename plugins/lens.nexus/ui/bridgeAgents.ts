// Local bridge agent roster reader & event-driven controller.
// Reads `core.query "whoami"` and `Agent.list()` on
// subscribe/boot/gap and applies live `live.agent_status`, `live.question`,
// and `live.settled` events into the single fleet store (`NexusStore`) with
// zero Gateway calls and zero polling.

import { Agent, type AgentHealth } from "@egregore/nexus-sdk/objects";
import { normalizeNexusSubagents } from "@/ui/features/subagents";
import type {
  NexusAgentAvatarMetadata,
  NexusMember,
  NexusRuntime,
  NexusRuntimeIncarnation,
  NexusSubagent,
  NexusSupervisionReport,
} from "./model";
import type { BridgeLiveHub, BridgeLiveHubEvent } from "./bridgeChatReader";

export const LOCAL_BRIDGE_AUTHORITY = "bridge://local";
export const LOCAL_NODE_ADDRESS_STORAGE_KEY = "lens.nexus.localNodeAddress";

export type BridgeLivePosition = Readonly<{
  bootId: string;
  liveSeq: number;
}>;

export type BridgeViewerIdentity = Readonly<{
  localOperatorName: string;
  localOperatorProject: string;
  nodeId: string | null;
}>;

export type PersistedLocalNodeAddress = Readonly<{
  nodeId: string;
  gatewayUrl: string;
}>;

export type BridgeOpenQuestion = Readonly<{
  decisionId: string;
  kind: string;
  title: string | null;
  createdAt: number;
}>;

export type BridgeAgentPresence =
  | "starting"
  | "online"
  | "busy"
  | "waiting"
  | "sign_in"
  | "errored"
  | "offline";

export type BridgeRosterAgent = Readonly<{
  agentId: string;
  sessionId: string | null;
  name: string;
  identity: string | null;
  kind: string | null;
  harness: string | null;
  mode: "headless" | "headed";
  computer: "local" | "linked";
  node: string | null;
  remoteName: string | null;
  project: string;
  role: string | null;
  jobRole: string | null;
  tier: string | null;
  avatar: NexusAgentAvatarMetadata | string | null;
  presence: BridgeAgentPresence;
  currentWork: string | null;
  turnActive: boolean;
  backgroundTasks: number;
  subagents: readonly NexusSubagent[];
  openQuestions: readonly BridgeOpenQuestion[];
  lastActiveAt: number | null;
  cwd: string | null;
  model: string | null;
  effort: string | null;
  modelReport: unknown;
  accountLoginName: string | null | undefined;
  accountLoginHandle: string | null;
  accountId: string | null;
  startedAt: number | null;
  stoppedAt: number | null;
  capabilities: readonly string[] | undefined;
  supervisionReport: NexusSupervisionReport | null;
  health: AgentHealth;
  incarnation: NexusRuntimeIncarnation | null;
  incarnationRevision: number | null;
}>;

export type BridgeAgentsRosterResponse = Readonly<{
  livePosition: BridgeLivePosition;
  agents: readonly BridgeRosterAgent[];
  explicitHealthKeys?: ReadonlySet<string>;
}>;

export type BridgeFleetUpdate = Readonly<{
  bootId: string;
  liveSeq: number;
  viewer: BridgeViewerIdentity | null;
  members: readonly NexusMember[];
  runtimes: readonly NexusRuntime[];
  openQuestionsByAgent: Readonly<Record<string, readonly BridgeOpenQuestion[]>>;
}>;

const KNOWN_PRESENCES = new Set<string>([
  "starting",
  "online",
  "busy",
  "waiting",
  "sign_in",
  "errored",
  "offline",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNullableString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizePresence(value: unknown): BridgeAgentPresence {
  const raw = asString(value).trim().toLowerCase();
  if (KNOWN_PRESENCES.has(raw)) return raw as BridgeAgentPresence;
  if (
    raw === "needs_setup" ||
    raw === "setup_required" ||
    raw === "needs_login" ||
    raw === "login_required" ||
    raw === "needs_sign_in"
  ) {
    return "sign_in";
  }
  if (raw === "needs_input" || raw === "awaiting_input") return "waiting";
  if (raw === "error" || raw === "failed") return "errored";
  return "offline";
}

function parseOpenQuestions(raw: unknown): readonly BridgeOpenQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: BridgeOpenQuestion[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (!obj) continue;
    const decisionId = asString(obj.decisionId).trim();
    if (!decisionId) continue;
    out.push({
      decisionId,
      kind: asString(obj.kind).trim() || "question",
      title: asNullableString(obj.title),
      createdAt: asNumber(obj.createdAt, 0),
    });
  }
  return out;
}

function parseSupervisionReport(raw: unknown): NexusSupervisionReport | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  return {
    state: asNullableString(obj.state),
    reason: asNullableString(obj.reason),
    detail: asNullableString(obj.detail),
  };
}

function parseIncarnation(raw: unknown): NexusRuntimeIncarnation | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = asNullableString(obj.id);
  const startedAt = asNullableNumber(obj.startedAt);
  if (!id || startedAt === null) return null;
  return { id, startedAt };
}

function parseRosterAgent(raw: unknown): BridgeRosterAgent | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const agentId = asString(obj.agentId).trim();
  const name = asString(obj.name).trim();
  if (!agentId || !name) return null;
  const mode = obj.mode === "headed" ? "headed" : "headless";
  const computer = obj.computer === "linked" ? "linked" : "local";
  const subagents = normalizeNexusSubagents(obj.subagents) ?? [];
  const hasAccountLoginName = Object.prototype.hasOwnProperty.call(obj, "accountLoginName");
  const capabilities = Array.isArray(obj.capabilities)
    ? obj.capabilities.filter((cap): cap is string => typeof cap === "string")
    : undefined;
  return {
    agentId,
    sessionId: asNullableString(obj.sessionId),
    name,
    identity: asNullableString(obj.identity),
    kind: asNullableString(obj.kind),
    harness: asNullableString(obj.harness),
    mode,
    computer,
    node: asNullableString(obj.node),
    remoteName: asNullableString(obj.remoteName),
    project: asString(obj.project).trim(),
    role: asNullableString(obj.role),
    jobRole:
      asNullableString(obj.jobRole) ??
      asNullableString(asRecord(obj.metadata)?.role),
    tier: asNullableString(obj.tier),
    avatar: parseBridgeAvatarRaw(obj.avatar),
    presence: normalizePresence(obj.presence),
    currentWork: asNullableString(obj.currentWork),
    turnActive: Boolean(obj.turnActive),
    backgroundTasks: Math.max(0, Math.floor(asNumber(obj.backgroundTasks, 0))),
    subagents,
    openQuestions: parseOpenQuestions(obj.openQuestions),
    lastActiveAt: asNullableNumber(obj.lastActiveAt),
    cwd: asNullableString(obj.cwd),
    model: asNullableString(obj.runningModel ?? obj.model),
    effort: asNullableString(obj.runningEffort ?? obj.effort),
    modelReport: obj.modelReport ?? null,
    accountLoginName: hasAccountLoginName ? asNullableString(obj.accountLoginName) : undefined,
    accountLoginHandle: asNullableString(obj.accountLoginHandle),
    accountId: asNullableString(obj.accountId),
    startedAt: asNullableNumber(obj.startedAt ?? obj.workingSince),
    stoppedAt: asNullableNumber(obj.stoppedAt),
    capabilities,
    supervisionReport: parseSupervisionReport(obj.supervisionReport),
    health: Agent.decodeHealth(obj.health),
    incarnation: parseIncarnation(obj.incarnation),
    incarnationRevision: asNullableNumber(obj.incarnationRevision),
  };
}

/** Parse `core.query "whoami"` into a verified viewer identity. Never invents defaults. */
export function parseBridgeWhoami(raw: unknown): BridgeViewerIdentity | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const localOperatorName = asNullableString(obj.localOperatorName ?? obj.name);
  const localOperatorProject = asNullableString(obj.localOperatorProject ?? obj.project);
  if (!localOperatorName || !localOperatorProject) return null;
  const nodeId = asNullableString(obj.nodeId ?? obj.node_id);
  return { localOperatorName, localOperatorProject, nodeId };
}

function defaultNodeStorage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readPersistedLocalNodeAddress(
  storage: Storage | null = defaultNodeStorage(),
): PersistedLocalNodeAddress | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(LOCAL_NODE_ADDRESS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed) return null;
    const nodeId = asNullableString(parsed.nodeId);
    const gatewayUrl = asNullableString(parsed.gatewayUrl);
    if (!nodeId || !gatewayUrl || gatewayUrl === LOCAL_BRIDGE_AUTHORITY) return null;
    return { nodeId, gatewayUrl };
  } catch {
    return null;
  }
}

export function writePersistedLocalNodeAddress(
  nodeId: string,
  gatewayUrl: string,
  storage: Storage | null = defaultNodeStorage(),
): void {
  const cleanNode = nodeId.trim();
  const cleanUrl = gatewayUrl.trim();
  if (!storage || !cleanNode || !cleanUrl || cleanUrl === LOCAL_BRIDGE_AUTHORITY) return;
  try {
    storage.setItem(
      LOCAL_NODE_ADDRESS_STORAGE_KEY,
      JSON.stringify({ nodeId: cleanNode, gatewayUrl: cleanUrl }),
    );
  } catch {
    // Ignore storage quota / privacy-mode errors.
  }
}

/**
 * Decide whether the local bridge may serve the roster for the current Nexus
 * status. Matches strictly by durable `nodeId` (never by loopback URL alone,
 * because a loopback address can be a tunnel to another machine).
 * If either id is missing when the Gateway is connected, or the ids differ,
 * the bridge does NOT take over.
 */
export function canBridgeTakeOverLocalNode(options: {
  bridgeNodeId: string | null | undefined;
  gatewayStatus: { connected?: boolean; nodeId?: string | null } | null | undefined;
}): boolean {
  const bridgeId = (options.bridgeNodeId ?? "").trim();
  if (!bridgeId) return false;
  const gateway = options.gatewayStatus;
  const gatewayId = (gateway?.nodeId ?? "").trim();
  if (gateway?.connected === true) {
    return Boolean(gatewayId && gatewayId === bridgeId);
  }
  if (gatewayId && gatewayId !== bridgeId) return false;
  return true;
}

/** True when `gatewayUrl` is the bridge-only sentinel (no Gateway HTTP server). */
export function isBridgeOnlyAuthority(gatewayUrl: string | null | undefined): boolean {
  return (gatewayUrl ?? "").trim().toLowerCase().startsWith("bridge://");
}

/** True when `gatewayUrl` is absent, the local bridge authority, or a loopback Gateway. */
export function isLocalGatewayAuthority(gatewayUrl: string | null | undefined): boolean {
  const trimmed = (gatewayUrl ?? "").trim();
  if (!trimmed || isBridgeOnlyAuthority(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/** True when `gatewayUrl` is a real local HTTP(S) Gateway address (not the fallback bridge sentinel). */
export function isLocalHttpGatewayUrl(gatewayUrl: string | null | undefined): boolean {
  const trimmed = (gatewayUrl ?? "").trim();
  if (!trimmed || trimmed === LOCAL_BRIDGE_AUTHORITY) return false;
  return isLocalGatewayAuthority(trimmed);
}

export function parseBridgeAgentsRoster(raw: unknown): BridgeAgentsRosterResponse | null {
  const obj = asRecord(raw);
  if (!obj || !Array.isArray(obj.agents)) return null;
  const livePos = asRecord(obj.livePosition);
  const bootId = asString(livePos?.bootId).trim();
  const liveSeq = Math.max(0, asNumber(livePos?.liveSeq, 0));
  const agents: BridgeRosterAgent[] = [];
  const explicitHealthKeys = new Set<string>();
  for (const item of obj.agents) {
    const parsed = parseRosterAgent(item);
    if (parsed) {
      agents.push(parsed);
      if (asRecord(item)?.health !== undefined) {
        explicitHealthKeys.add(targetIdentityKey(parsed.agentId, parsed.sessionId ?? ""));
      }
    }
  }
  return {
    livePosition: { bootId, liveSeq },
    agents,
    explicitHealthKeys,
  };
}

function parseBridgeAvatarRaw(raw: unknown): NexusAgentAvatarMetadata | string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const obj = asRecord(raw);
  if (!obj) return null;
  if (obj.kind === "identicon" && typeof obj.seed === "string" && obj.seed.trim().length > 0) {
    const palette = asNullableString(obj.palette);
    return {
      kind: "identicon",
      seed: obj.seed.trim(),
      ...(palette ? { palette } : {}),
    };
  }
  if (
    obj.kind === "image" &&
    (obj.mime === "image/png" || obj.mime === "image/jpeg" || obj.mime === "image/webp") &&
    typeof obj.data === "string" &&
    obj.data.trim().length > 0
  ) {
    return {
      kind: "image",
      mime: obj.mime,
      data: obj.data.trim(),
    };
  }
  return null;
}

function parseBridgeAvatar(
  raw: NexusAgentAvatarMetadata | string | null,
): NexusAgentAvatarMetadata | null {
  if (!raw) return null;
  if (typeof raw !== "string") return raw;
  const dataUrlMatch = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(raw);
  if (dataUrlMatch) {
    return {
      kind: "image",
      mime: dataUrlMatch[1] as "image/png" | "image/jpeg" | "image/webp",
      data: dataUrlMatch[2]!,
    };
  }
  return { kind: "identicon", seed: raw };
}

function resolveLocality(agent: Pick<BridgeRosterAgent, "name" | "computer" | "node" | "remoteName">): {
  remote: boolean;
  node?: string;
  remoteName?: string;
} {
  if (agent.computer !== "linked" && !agent.node) return { remote: false };
  if (agent.node) {
    return {
      remote: true,
      node: agent.node,
      ...(agent.remoteName ? { remoteName: agent.remoteName } : {}),
    };
  }
  const at = agent.name.lastIndexOf("@");
  if (at > 0 && at < agent.name.length - 1) {
    return {
      remote: true,
      remoteName: agent.name.slice(0, at),
      node: agent.name.slice(at + 1),
    };
  }
  return { remote: true };
}

export function bridgeAgentToMember(agent: BridgeRosterAgent): NexusMember {
  const locality = resolveLocality(agent);
  const avatar = parseBridgeAvatar(agent.avatar);
  return {
    agentId: agent.agentId,
    identity: agent.identity ?? agent.name,
    kind: agent.kind ?? "agent",
    name: agent.name,
    sessionId: agent.sessionId ?? "",
    agent: agent.harness ?? "other",
    role: agent.role,
    project: agent.project || null,
    ...(agent.jobRole !== null ? { jobRole: agent.jobRole } : {}),
    ...(agent.tier !== null ? { tier: agent.tier } : {}),
    ...(avatar ? { avatar } : {}),
    presence: agent.presence,
    currentWork: agent.currentWork,
    remote: locality.remote,
    ...(locality.node ? { node: locality.node } : {}),
    ...(locality.remoteName ? { remoteName: locality.remoteName } : {}),
    ...(agent.subagents.length > 0 ? { subagents: agent.subagents } : {}),
    turnActive: agent.turnActive,
    backgroundTasks: agent.backgroundTasks,
  };
}

export function bridgeAgentToRuntime(agent: BridgeRosterAgent): NexusRuntime | null {
  if (!agent.sessionId) return null;
  const locality = resolveLocality(agent);
  const active =
    agent.presence === "starting" ||
    agent.presence === "online" ||
    agent.presence === "busy" ||
    agent.presence === "waiting";
  return {
    name: agent.name,
    runtimeId: agent.sessionId,
    agentId: agent.agentId,
    active,
    transport: agent.mode === "headed" ? "pty" : "acp",
    presence: agent.presence,
    harness: agent.harness ?? "other",
    ...(agent.cwd !== null ? { cwd: agent.cwd } : {}),
    ...(agent.startedAt !== null ? { startedAt: agent.startedAt } : {}),
    stoppedAt: active ? null : (agent.stoppedAt ?? agent.lastActiveAt),
    lastHeartbeat: agent.lastActiveAt,
    ...(agent.incarnation ? { incarnation: agent.incarnation } : {}),
    ...(agent.incarnationRevision !== null ? { incarnationRevision: agent.incarnationRevision } : {}),
    ...(agent.capabilities ? { capabilities: agent.capabilities } : {}),
    ...(agent.model !== null ? { model: agent.model } : {}),
    ...(agent.modelReport !== null && agent.modelReport !== undefined
      ? { modelReport: agent.modelReport }
      : {}),
    ...(agent.accountLoginHandle !== null ? { accountLoginHandle: agent.accountLoginHandle } : {}),
    ...(agent.accountLoginName !== undefined ? { accountLoginName: agent.accountLoginName } : {}),
    ...(agent.supervisionReport ? { supervisionReport: agent.supervisionReport } : {}),
    health: agent.health,
    remote: locality.remote,
    ...(locality.node ? { node: locality.node } : {}),
    ...(agent.subagents.length > 0 ? { subagents: agent.subagents } : {}),
    turnActive: agent.turnActive,
    backgroundTasks: agent.backgroundTasks,
  };
}

export function bridgeRosterToFleet(
  roster: BridgeAgentsRosterResponse,
  viewer: BridgeViewerIdentity | null = null,
): BridgeFleetUpdate {
  const members: NexusMember[] = [];
  const runtimes: NexusRuntime[] = [];
  const openQuestionsByAgent: Record<string, readonly BridgeOpenQuestion[]> = {};
  for (const agent of roster.agents) {
    members.push(bridgeAgentToMember(agent));
    const runtime = bridgeAgentToRuntime(agent);
    if (runtime) runtimes.push(runtime);
    if (agent.openQuestions.length > 0) {
      openQuestionsByAgent[agent.agentId] = agent.openQuestions;
    }
  }
  return {
    bootId: roster.livePosition.bootId,
    liveSeq: roster.livePosition.liveSeq,
    viewer,
    members,
    runtimes,
    openQuestionsByAgent,
  };
}

export function targetIdentityKey(agentId: string, sessionId: string): string {
  return `${agentId}\0${sessionId}`;
}

/**
 * Apply one `live.agent_status` frame to the current bridge roster.
 *
 * Matches strictly on `(agentId, sessionId)`: an older session's late "offline"
 * frame can NEVER overwrite a newer session for the same agent. When the pair
 * is not in the current list, returns `needsRefresh: true` with `unknownKey` so
 * the controller can refresh once and remember absent keys until the next list.
 */
export function applyBridgeAgentStatusFrame(
  agents: readonly BridgeRosterAgent[],
  frame: Record<string, unknown>,
): {
  agents: BridgeRosterAgent[];
  changed: boolean;
  needsRefresh: boolean;
  unknownKey?: string;
} {
  const data = asRecord(frame.data) ?? frame;
  const agentId = asString(frame.agentId ?? data.agentId).trim();
  const sessionId = asString(frame.sessionId ?? data.sessionId).trim();

  if (data.removed === true || data.deleted === true) {
    if (!agentId && !sessionId) {
      return { agents: [...agents], changed: false, needsRefresh: true };
    }
    const next = agents.filter((a) => {
      if (agentId && sessionId) return !(a.agentId === agentId && a.sessionId === sessionId);
      if (agentId) return a.agentId !== agentId;
      return a.sessionId !== sessionId;
    });
    return { agents: next, changed: next.length !== agents.length, needsRefresh: false };
  }

  let idx = -1;
  if (agentId && sessionId) {
    idx = agents.findIndex((a) => a.agentId === agentId && a.sessionId === sessionId);
  } else if (agentId) {
    idx = agents.findIndex((a) => a.agentId === agentId && a.sessionId === null);
  } else if (sessionId) {
    idx = agents.findIndex((a) => a.sessionId === sessionId);
  }

  if (idx < 0) {
    const unknownKey = agentId || sessionId ? targetIdentityKey(agentId, sessionId) : undefined;
    return {
      agents: [...agents],
      changed: false,
      needsRefresh: Boolean(unknownKey),
      ...(unknownKey ? { unknownKey } : {}),
    };
  }

  const current = agents[idx]!;
  const nextPresence =
    "presence" in data && data.presence !== undefined
      ? normalizePresence(data.presence)
      : current.presence;
  const nextTurnActive =
    typeof data.turnActive === "boolean"
      ? data.turnActive
      : nextPresence === "busy"
        ? true
        : nextPresence === "online" || nextPresence === "offline" || nextPresence === "errored"
          ? false
          : current.turnActive;
  const nextCurrentWork =
    "currentWork" in data
      ? asNullableString(data.currentWork)
      : current.currentWork;
  const nextBackgroundTasks =
    typeof data.backgroundTasks === "number" && Number.isFinite(data.backgroundTasks)
      ? Math.max(0, Math.floor(data.backgroundTasks))
      : current.backgroundTasks;
  const nextSubagents =
    "subagents" in data
      ? (normalizeNexusSubagents(data.subagents) ?? [])
      : current.subagents;
  const nextOpenQuestions =
    "openQuestions" in data
      ? parseOpenQuestions(data.openQuestions)
      : current.openQuestions;
  const nextLastActiveAt =
    asNullableNumber(data.lastActiveAt ?? frame.occurredAt) ?? current.lastActiveAt;
  const nextHarness =
    "harness" in data ? asNullableString(data.harness) : current.harness;
  const nextMode =
    data.mode === "headed" || data.mode === "headless" ? data.mode : current.mode;
  const nextProject =
    typeof data.project === "string" ? data.project.trim() : current.project;
  const nextName =
    typeof data.name === "string" && data.name.trim() ? data.name.trim() : current.name;
  const nextAvatar =
    "avatar" in data ? asNullableString(data.avatar) : current.avatar;
  const nextRole = "role" in data ? asNullableString(data.role) : current.role;
  const nextJobRole = "jobRole" in data ? asNullableString(data.jobRole) : current.jobRole;
  const nextCwd = "cwd" in data ? asNullableString(data.cwd) : current.cwd;
  const nextModel =
    "runningModel" in data || "model" in data
      ? asNullableString(data.runningModel ?? data.model)
      : current.model;
  const nextEffort =
    "runningEffort" in data || "effort" in data
      ? asNullableString(data.runningEffort ?? data.effort)
      : current.effort;
  const nextModelReport =
    "modelReport" in data ? (data.modelReport ?? null) : current.modelReport;
  const nextAccountLoginName = Object.prototype.hasOwnProperty.call(data, "accountLoginName")
    ? asNullableString(data.accountLoginName)
    : current.accountLoginName;
  const nextAccountLoginHandle =
    "accountLoginHandle" in data
      ? asNullableString(data.accountLoginHandle)
      : current.accountLoginHandle;
  const nextStoppedAt =
    "stoppedAt" in data ? asNullableNumber(data.stoppedAt) : current.stoppedAt;

  const updated: BridgeRosterAgent = {
    ...current,
    name: nextName,
    harness: nextHarness,
    mode: nextMode,
    project: nextProject,
    role: nextRole,
    jobRole: nextJobRole,
    avatar: nextAvatar,
    presence: nextPresence,
    currentWork: nextCurrentWork,
    turnActive: nextTurnActive,
    backgroundTasks: nextBackgroundTasks,
    subagents: nextSubagents,
    openQuestions: nextOpenQuestions,
    lastActiveAt: nextLastActiveAt,
    cwd: nextCwd,
    model: nextModel,
    effort: nextEffort,
    modelReport: nextModelReport,
    accountLoginName: nextAccountLoginName,
    accountLoginHandle: nextAccountLoginHandle,
    stoppedAt: nextStoppedAt,
  };

  const nextAgents = [...agents];
  nextAgents[idx] = updated;
  return { agents: nextAgents, changed: true, needsRefresh: false };
}

export function applyBridgeQuestionFrame(
  agents: readonly BridgeRosterAgent[],
  eventName: "live.question" | "live.settled",
  frame: Record<string, unknown>,
): { agents: BridgeRosterAgent[]; changed: boolean } {
  const data = asRecord(frame.data) ?? frame;
  const agentId = asString(frame.agentId ?? data.agentId).trim();
  const sessionId = asString(frame.sessionId ?? data.sessionId).trim();
  const idx = agents.findIndex((a) => {
    if (agentId && sessionId) return a.agentId === agentId && a.sessionId === sessionId;
    if (agentId) return a.agentId === agentId;
    return Boolean(sessionId && a.sessionId === sessionId);
  });
  if (idx < 0) return { agents: [...agents], changed: false };

  const current = agents[idx]!;
  const decisionId = asString(data.decisionId ?? data.requestId ?? data.id).trim();
  if (!decisionId) return { agents: [...agents], changed: false };

  let nextQuestions: readonly BridgeOpenQuestion[];
  if (eventName === "live.settled") {
    nextQuestions = current.openQuestions.filter((q) => q.decisionId !== decisionId);
    if (nextQuestions.length === current.openQuestions.length) {
      return { agents: [...agents], changed: false };
    }
  } else {
    const entry: BridgeOpenQuestion = {
      decisionId,
      kind: asString(data.kind).trim() || "question",
      title: asNullableString(data.title ?? data.message ?? data.summary),
      createdAt: asNumber(data.createdAt ?? frame.occurredAt, Date.now()),
    };
    const exists = current.openQuestions.some((q) => q.decisionId === decisionId);
    nextQuestions = exists
      ? current.openQuestions.map((q) => (q.decisionId === decisionId ? entry : q))
      : [...current.openQuestions, entry];
  }

  const nextAgents = [...agents];
  nextAgents[idx] = { ...current, openQuestions: nextQuestions };
  return { agents: nextAgents, changed: true };
}

export function applyBridgeAgentHealthFrame(
  agents: readonly BridgeRosterAgent[],
  frame: Record<string, unknown>,
): { agents: BridgeRosterAgent[]; changed: boolean } {
  const data = asRecord(frame.data) ?? frame;
  const agentId = asString(frame.agentId ?? data.agentId).trim();
  const sessionId = asString(frame.sessionId ?? data.sessionId).trim();
  if (!agentId || !sessionId) {
    return { agents: [...agents], changed: false };
  }
  const idx = agents.findIndex(
    (a) => a.agentId === agentId && a.sessionId === sessionId,
  );
  if (idx < 0) return { agents: [...agents], changed: false };

  const current = agents[idx]!;
  const nextHealth =
    data.removed === true
      ? Agent.decodeHealth(undefined)
      : Agent.decodeHealth(data.health);
  if (JSON.stringify(current.health) === JSON.stringify(nextHealth)) {
    return { agents: [...agents], changed: false };
  }
  const nextAgents = [...agents];
  nextAgents[idx] = { ...current, health: nextHealth };
  return { agents: nextAgents, changed: true };
}

type BufferedAgentEvent = {
  event: "live.agent_status" | "live.agent_health" | "live.question" | "live.settled";
  bootId: string;
  liveSeq: number;
  frame: Record<string, unknown>;
};

export const MAX_BUFFERED_AGENT_EVENTS = 500;

/**
 * Single event-driven controller bridging `BridgeLiveHub` (`live.subscribe` +
 * `core.query "whoami"` + `Agent.list()`) into `NexusStore`.
 *
 * Subscribe FIRST -> read `whoami` + `agents.roster` -> apply buffered events
 * strictly after `livePosition.liveSeq` for the same `bootId` -> update
 * incrementally on `live.agent_status` / `live.question` / `live.settled`.
 */
export class BridgeAgentsController {
  private unsubscribe: (() => void) | null = null;
  private active = false;
  private rosterLoaded = false;
  private bootId = "";
  private liveSeq = 0;
  private viewer: BridgeViewerIdentity | null = null;
  private viewerBootId = "";
  private agents: BridgeRosterAgent[] = [];
  private generation = 0;
  private inFlight: Promise<void> | null = null;
  private pendingRefresh = false;
  private bufferOverflowed = false;
  private readonly bufferedEvents: BufferedAgentEvent[] = [];
  private snapshotHealth: {
    bootId: string;
    liveSeq: number;
    entries: Record<string, unknown>[];
  } | null = null;
  private readonly unknownTargets = new Set<string>();
  private readonly pendingUnknownTargets = new Set<string>();

  constructor(
    private readonly hub: BridgeLiveHub,
    private readonly listAgents: () => Promise<unknown>,
    private readonly onFleetUpdate: (update: BridgeFleetUpdate) => void,
    private readonly onFleetError: (errorMessage: string) => void = () => {},
  ) {}

  start(): void {
    if (this.unsubscribe) return;
    // Subscribe BEFORE issuing any `agents.roster` query so no live status
    // frame between subscribe and query response can be missed.
    this.unsubscribe = this.hub.onBridgeEvent((event) => this.handleBridgeEvent(event));
    if (this.hub.isAvailable() && this.hub.hasCapability("agents")) {
      this.active = true;
      void this.refresh();
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.invalidate();
  }

  private invalidate(): void {
    this.generation++;
    this.inFlight = null;
    this.active = false;
    this.rosterLoaded = false;
    this.bootId = "";
    this.liveSeq = 0;
    this.viewer = null;
    this.viewerBootId = "";
    this.agents = [];
    this.bufferedEvents.length = 0;
    this.snapshotHealth = null;
    this.bufferOverflowed = false;
    this.pendingRefresh = false;
    this.unknownTargets.clear();
    this.pendingUnknownTargets.clear();
  }

  isActive(): boolean {
    return (
      this.unsubscribe !== null &&
      this.active &&
      this.hub.isAvailable() &&
      this.hub.hasCapability("agents")
    );
  }

  nodeId(): string | null {
    return this.viewer?.nodeId ?? null;
  }

  refresh(): Promise<void> {
    if (
      !this.unsubscribe || !this.active ||
      !this.hub.isAvailable() ||
      !this.hub.hasCapability("agents")
    ) {
      return Promise.resolve();
    }
    if (this.inFlight) {
      this.pendingRefresh = true;
      return this.inFlight;
    }
    const run = this.fetchRosterOnce();
    this.inFlight = run;
    void run.finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null;
        if (this.pendingRefresh && this.unsubscribe && this.active) {
          this.pendingRefresh = false;
          void this.refresh();
        }
      }
    });
    return run;
  }

  private handleBridgeEvent(event: BridgeLiveHubEvent): void {
    if (event.type === "status") {
      const canServeAgents =
        Boolean(event.status.available) && this.hub.hasCapability("agents");
      if (!canServeAgents) this.invalidate();
      else this.active = true;
      return;
    }

    if (event.type === "subscribed" || event.type === "gap") {
      if (event.type === "gap" && !this.active) return;
      this.invalidate();
      if (!this.hub.hasCapability("agents")) return;
      this.active = true;
      // The live epoch can differ from the IPC connection boot.
      if (event.type === "subscribed") {
        const snapshotBootId = asString(event.snapshot?.bootId).trim();
        this.bootId = snapshotBootId;
        const snapshotData = asRecord(event.snapshot?.data) ?? asRecord(event.snapshot);
        const snapshotLiveSeq = Math.max(
          0,
          asNumber(event.snapshot?.liveSeq ?? snapshotData?.liveSeq, 0),
        );
        const rawHealthList = snapshotData?.agentHealth;
        if (Array.isArray(rawHealthList)) {
          this.snapshotHealth = {
            bootId: snapshotBootId,
            liveSeq: snapshotLiveSeq,
            entries: rawHealthList.filter(
              (item): item is Record<string, unknown> => asRecord(item) !== null,
            ),
          };
        }
      }
      void this.refresh();
      return;
    }

    if (event.type === "event") {
      if (
        event.event !== "live.agent_status" &&
        event.event !== "live.agent_health" &&
        event.event !== "live.question" &&
        event.event !== "live.settled"
      ) {
        return;
      }
      if (!this.active) return;

      const frame = event.data;
      const frameBootId = asString(frame.bootId).trim();
      const frameSeq = asNumber(frame.liveSeq, 0);

      if (this.bootId && frameBootId && frameBootId !== this.bootId) {
        if (this.inFlight) return;
        this.invalidate();
        this.active = true;
        void this.refresh();
      }

      if (!this.rosterLoaded || this.inFlight) {
        if (this.bufferOverflowed) return;
        if (this.bufferedEvents.length >= MAX_BUFFERED_AGENT_EVENTS) {
          // Never silently drop a change with shift(): mark overflow and re-read once.
          this.bufferOverflowed = true;
          this.bufferedEvents.length = 0;
          return;
        }
        this.bufferedEvents.push({
          event: event.event,
          bootId: frameBootId,
          liveSeq: frameSeq,
          frame,
        });
        return;
      }

      if (frameSeq > 0 && frameSeq <= this.liveSeq) return;
      this.applySingleEvent(event.event, frame, frameSeq, true);
    }
  }

  private applySingleEvent(
    eventName: "live.agent_status" | "live.agent_health" | "live.question" | "live.settled",
    frame: Record<string, unknown>,
    frameSeq: number,
    publish: boolean,
  ): void {
    if (frameSeq > this.liveSeq) this.liveSeq = frameSeq;
    if (eventName === "live.agent_health") {
      const applied = applyBridgeAgentHealthFrame(this.agents, frame);
      this.agents = applied.agents;
      if (applied.changed && publish) {
        this.emitUpdate();
      }
      return;
    }
    if (eventName === "live.agent_status") {
      const applied = applyBridgeAgentStatusFrame(this.agents, frame);
      this.agents = applied.agents;
      if (applied.needsRefresh) {
        const key = applied.unknownKey;
        if (!key || !this.unknownTargets.has(key)) {
          if (key) this.pendingUnknownTargets.add(key);
          void this.refresh();
        }
      }
      if (applied.changed && publish) {
        this.emitUpdate();
      }
      return;
    }
    const applied = applyBridgeQuestionFrame(this.agents, eventName, frame);
    this.agents = applied.agents;
    if (applied.changed && publish) {
      this.emitUpdate();
    }
  }

  private async fetchRosterOnce(): Promise<void> {
    const generation = this.generation;
    const connectionBoot = this.hub.daemonBootId();
    const current = () => this.generation === generation && this.isActive() &&
      this.hub.daemonBootId() === connectionBoot;
    const requestedUnknowns = new Set(this.pendingUnknownTargets);
    this.pendingUnknownTargets.clear();
    try {
      const currentBootId = this.hub.daemonBootId() || this.bootId;
      const needsWhoami = !this.viewer || (currentBootId && this.viewerBootId !== currentBootId);
      const [rawRoster, rawWhoami] = await Promise.all([
        this.listAgents(),
        needsWhoami
          ? this.hub.request("core.query", { method: "whoami", params: {} })
          : Promise.resolve(null),
      ]);
      if (!current()) return;

      const parsedRoster = parseBridgeAgentsRoster(rawRoster);
      if (!parsedRoster) {
        this.onFleetError("Could not read the agent list from Nexus.");
        return;
      }

      const resolvedBootId = parsedRoster.livePosition.bootId || this.hub.daemonBootId() || "";
      if (this.bootId && resolvedBootId !== this.bootId) return;
      if (needsWhoami) {
        const parsedViewer = parseBridgeWhoami(rawWhoami);
        if (!parsedViewer) {
          this.viewer = null;
          this.viewerBootId = "";
          this.onFleetError("Could not confirm your identity on Nexus.");
          return;
        }
        this.viewer = parsedViewer;
        this.viewerBootId = resolvedBootId;
      }

      this.bootId = resolvedBootId;
      this.liveSeq = parsedRoster.livePosition.liveSeq;
      this.agents = [...parsedRoster.agents];
      // Apply `live.snapshot` `data.agentHealth[]` only for the same daemon boot when
      // the snapshot is not older than the roster, and never let a snapshot at or behind
      // the roster overwrite an explicit roster `health` field (including explicit `unknown`).
      const snapshotHealth = this.snapshotHealth;
      this.snapshotHealth = null;
      if (snapshotHealth && snapshotHealth.entries.length > 0) {
        const sameBoot =
          !this.bootId ||
          (Boolean(snapshotHealth.bootId) && snapshotHealth.bootId === this.bootId);
        const snapshotNotBehindRoster =
          this.liveSeq === 0 || snapshotHealth.liveSeq >= this.liveSeq;
        const snapshotStrictlyNewer =
          snapshotHealth.liveSeq > 0 && snapshotHealth.liveSeq > this.liveSeq;
        if (sameBoot && snapshotNotBehindRoster) {
          for (const entry of snapshotHealth.entries) {
            const entryBootId = asString(entry.bootId).trim();
            if (this.bootId && entryBootId && entryBootId !== this.bootId) continue;
            const aid = asString(entry.agentId).trim();
            const sid = asString(entry.sessionId).trim();
            if (!aid || !sid) continue;
            const key = targetIdentityKey(aid, sid);
            const explicitInRoster = parsedRoster.explicitHealthKeys?.has(key) === true;
            if (!snapshotStrictlyNewer && explicitInRoster) continue;
            this.agents = applyBridgeAgentHealthFrame(this.agents, entry).agents;
          }
        }
      }
      this.rosterLoaded = true;

      // Refresh remembered unknown targets: any target we just refreshed for
      // that is still absent from this fresh list stays suppressed until the next list.
      const presentKeys = new Set<string>();
      for (const agent of this.agents) {
        presentKeys.add(targetIdentityKey(agent.agentId, agent.sessionId ?? ""));
      }
      this.unknownTargets.clear();
      for (const key of requestedUnknowns) {
        if (!presentKeys.has(key)) this.unknownTargets.add(key);
      }

      if (this.bufferOverflowed) {
        this.bufferOverflowed = false;
        this.bufferedEvents.length = 0;
        this.pendingRefresh = true;
      } else {
        // Replay events that arrived after subscribe while `agents.roster` was in flight,
        // strictly after `livePosition.liveSeq` for the same daemon boot.
        const queued = this.bufferedEvents.splice(0, this.bufferedEvents.length);
        for (const item of queued) {
          if (this.bootId && item.bootId && item.bootId !== this.bootId) continue;
          if (item.liveSeq > 0 && item.liveSeq <= this.liveSeq) continue;
          this.applySingleEvent(item.event, item.frame, item.liveSeq, false);
        }
      }

      this.emitUpdate();
    } catch (error) {
      if (!current()) return;
      const detail = error instanceof Error && error.message ? error.message : String(error);
      this.onFleetError(`Could not read the agent list (${detail}).`);
    }
  }

  private emitUpdate(): void {
    this.onFleetUpdate(
      bridgeRosterToFleet(
        {
          livePosition: { bootId: this.bootId, liveSeq: this.liveSeq },
          agents: this.agents,
        },
        this.viewer,
      ),
    );
  }
}
