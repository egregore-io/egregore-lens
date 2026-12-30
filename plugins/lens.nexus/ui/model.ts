// View-model layer: nexus wire payloads (the parked contract shapes) → what
// the surfaces render. Pure functions — the whole file is unit-testable
// without React or a host.

import type { AgentHealth } from "@egregore/nexus-sdk/objects";
import { humanAgentName } from "@/lib/humanLabels";
import {
  dedupeMachineSubagents,
  liveSubagentsOf,
  type NexusSubagent,
  type RunningSubagentItem,
  type SubagentParentSource,
} from "@/ui/features/subagents";
import type { RuntimeSnapshotState } from "./runtimeSnapshotState";

export type { NexusSubagent, RunningSubagentItem };

export type HarnessKind =
  | "claude"
  | "codex"
  | "opencode"
  | "hermes"
  | "pi"
  | "agy"
  | "egregore"
  | "human"
  | "other";

export type NexusThread = {
  name: string;
  /** Durable Gateway/daemon thread identity (threads.thread_id). Required for
   * conditional destructive actions so a deleted+recreated #name replacement
   * can never be deleted by mistake. */
  threadId?: string | null;
  members: readonly string[];
  lastAt: number | null;
};

export type NexusAgentAvatarMetadata =
  | Readonly<{
      kind: "identicon";
      seed: string;
      palette?: string | null;
    }>
  | Readonly<{
      kind: "image";
      mime: "image/png" | "image/jpeg" | "image/webp";
      data: string;
    }>;

export type NexusMember = {
  /** Durable a_* identity from the gateway (sessions.agent_id). NEVER
   * derived from sessionId — later sessions keep the FIRST session's id, so
   * a fabricated a_<sessionId> gets prompts hard-rejected by the daemon.
   * Absent on humans/apps and pre-staged-identity rows. */
  agentId?: string | null;
  identity?: string | null;
  kind?: string | null;
  name: string;
  sessionId: string;
  agent: string; // "human" for humans (no harness)
  /** Lens affordances joined from metadata.lens, not Gateway identity fields. */
  role: string | null;
  project?: string | null;
  jobRole?: string | null;
  /** Optional custom avatar metadata stored on static Nexus agent identity (D-118a). */
  avatar?: NexusAgentAvatarMetadata | null;
  tier?: string | null;
  presence: string;
  currentWork: string | null;
  /** True when projected from a linked remote Nexus Gateway node. */
  remote?: boolean | null;
  /** Peer node slug when projected from a linked remote Gateway (e.g. "laptop"). */
  node?: string | null;
  /** Unqualified remote agent name on its home node (e.g. "reviewer" for "reviewer@laptop"). */
  remoteName?: string | null;
  subagents?: readonly NexusSubagent[];
  /** Shared foreground-turn activity flag from Nexus. */
  turnActive?: boolean;
  /** Count of live non-subagent background processes/tasks from Nexus. */
  backgroundTasks?: number;
};

export function memberIdentity(member: NexusMember): string {
  return member.identity || member.name;
}

export type NexusSupervisionReport = {
  state?: string | null;
  reason?: string | null;
  detail?: string | null;
};

export type NexusRuntimeIncarnation = {
  id: string;
  startedAt: number;
};

export type NexusRuntime = {
  // Live rows carry runtimeId/agentId/active and no name (re-pinned).
  name?: string | null;
  runtimeId?: string | null;
  agentId?: string | null;
  active?: boolean | null;
  transport?: string | null;
  presence: string;
  harness: string;
  cwd?: string | null;
  startedAt?: number | null;
  stoppedAt?: number | null;
  lastHeartbeat?: number | null;
  /** Stable opaque native process incarnation witness (Nexus 2abcf06c). */
  incarnation?: NexusRuntimeIncarnation | null;
  /** Monotonic safe-integer incarnation revision (0/omitted = unknown legacy). */
  incarnationRevision?: number | null;
  capabilities?: readonly string[];
  // Reported model from the gateway row; absent renders "not reported".
  model?: string | null;
  /** Canonical optional report; decode before using IPC data as display evidence. */
  modelReport?: unknown;
  /** The login handle the running process reports, when Nexus sends it. Never the configured account. */
  accountLoginHandle?: string | null;
  /** Readable running-session sign-in name from Nexus (0.3.4+); null means explicitly unknown. */
  accountLoginName?: string | null;
  /** True when projected from a linked remote Nexus Gateway node. */
  remote?: boolean | null;
  /** Peer node slug when projected from a linked remote Gateway. */
  node?: string | null;
  /** Optional daemon supervision report (`reason: "operator_stop"` distinguishes operator stop). */
  supervisionReport?: NexusSupervisionReport | null;
  /** Validated SDK health snapshot from `Agent.decodeHealth` (0.3.10+; `unknown` on 0.3.9). */
  health?: AgentHealth;
  subagents?: readonly NexusSubagent[];
  /** Shared foreground-turn activity flag from Nexus. */
  turnActive?: boolean;
  /** Count of live non-subagent background processes/tasks from Nexus. */
  backgroundTasks?: number;
};

function isRuntimeLiveForSubagents(
  runtime: Pick<NexusRuntime, "active" | "presence"> & { stoppedAt?: number | null },
): boolean {
  if (runtime.active === false) return false;
  if (runtime.stoppedAt != null) return false;
  return isLivePresence(runtime.presence);
}

export function isLocalityCompatibleRuntime(
  member: Pick<NexusMember, "remote" | "node"> | null | undefined,
  runtime: Pick<NexusRuntime, "remote" | "node"> | null | undefined,
): runtime is NexusRuntime {
  if (!member || !runtime) return false;
  const memberNode = remoteNodeOf(member);
  const memberIsRemote = isRemoteMember(member);
  const rowNode = remoteNodeOf(runtime);
  const rowIsRemote = Boolean(runtime.remote || rowNode);
  if (memberIsRemote !== rowIsRemote) return false;
  return memberIsRemote ? rowNode === memberNode : true;
}

/** Strict exact-session and exact-locality runtime lookup (never falls back by agentId or name). */
export function exactSessionRuntimeForMember(
  member: Pick<NexusMember, "agentId" | "sessionId" | "remote" | "node"> | null | undefined,
  runtimes: readonly NexusRuntime[] | null | undefined,
): NexusRuntime | null {
  if (!member || !runtimes?.length) return null;
  const agentId = member.agentId?.trim() || null;
  const sessionId = member.sessionId?.trim() || null;
  if (!agentId || !sessionId) return null;
  return (
    runtimes.find(
      (row) =>
        isLocalityCompatibleRuntime(member, row) &&
        row.agentId === agentId &&
        row.runtimeId === sessionId,
    ) ?? null
  );
}

export function runtimeForMember(
  member: Pick<NexusMember, "agentId" | "sessionId" | "name" | "remote" | "node"> | null | undefined,
  runtimes: readonly NexusRuntime[] | null | undefined,
): NexusRuntime | null {
  if (!member || !runtimes?.length) return null;
  const scopedRuntimes = runtimes.filter((row) => isLocalityCompatibleRuntime(member, row));
  if (scopedRuntimes.length === 0) return null;
  const agentId = member.agentId?.trim() || null;
  const sessionId = member.sessionId?.trim() || null;
  if (agentId || sessionId) {
    if (agentId && sessionId) {
      const exact = scopedRuntimes.find(
        (row) => row.agentId === agentId && row.runtimeId === sessionId,
      );
      if (exact) return exact;
    }
    if (agentId) {
      return (
        scopedRuntimes.find(
          (row) => row.agentId === agentId && isRuntimeLiveForSubagents(row),
        ) ??
        scopedRuntimes.find((row) => row.agentId === agentId && row.active === true) ??
        scopedRuntimes.find((row) => row.agentId === agentId) ??
        null
      );
    }
    return (
      scopedRuntimes.find(
        (row) => row.runtimeId === sessionId && isRuntimeLiveForSubagents(row),
      ) ??
      scopedRuntimes.find((row) => row.runtimeId === sessionId && row.active === true) ??
      scopedRuntimes.find((row) => row.runtimeId === sessionId) ??
      null
    );
  }
  const memberName = member.name?.trim();
  if (!memberName) return null;
  const ownerlessMatches = scopedRuntimes.filter(
    (row) => !row.agentId?.trim() && row.name === memberName,
  );
  return ownerlessMatches.length === 1 ? ownerlessMatches[0]! : null;
}

export function resolveAgentLiveSubagents(options: {
  runtime?: (Pick<NexusRuntime, "subagents" | "active" | "presence"> & { stoppedAt?: number | null }) | null;
  runtimePhase?: RuntimeSnapshotState["phase"];
  runtimeAwaitingRecovery?: boolean;
  fleetRuntime?: (Pick<NexusRuntime, "subagents" | "active" | "presence"> & { stoppedAt?: number | null }) | null;
  member?: Pick<NexusMember, "subagents" | "presence"> | null;
}): NexusSubagent[] {
  const phase = options.runtimePhase;
  if (phase !== undefined && phase !== "awaitingSnapshot" && phase !== "ready") {
    return [];
  }
  if (phase === "awaitingSnapshot" && options.runtimeAwaitingRecovery) {
    return [];
  }
  if (phase === "ready") {
    if (!options.runtime || !isRuntimeLiveForSubagents(options.runtime)) {
      return [];
    }
    if (options.runtime.subagents !== undefined) {
      return liveSubagentsOf(options.runtime.subagents);
    }
  } else if (phase === undefined && options.runtime) {
    if (!isRuntimeLiveForSubagents(options.runtime)) return [];
    if (options.runtime.subagents !== undefined) {
      return liveSubagentsOf(options.runtime.subagents);
    }
  }
  if (options.fleetRuntime) {
    if (!isRuntimeLiveForSubagents(options.fleetRuntime)) return [];
    if (options.fleetRuntime.subagents !== undefined) {
      return liveSubagentsOf(options.fleetRuntime.subagents);
    }
  }
  if (options.member && !isLivePresence(options.member.presence)) {
    return [];
  }
  return liveSubagentsOf(options.member?.subagents);
}

export function machineSubagentsFromSnapshot(snapshot: {
  gatewayOffline?: boolean;
  members: readonly NexusMember[];
  runtimes: readonly NexusRuntime[];
}): RunningSubagentItem[] {
  if (snapshot.gatewayOffline) return [];
  const members = visibleMembers(snapshot.members);
  const matchedRuntimes = new Set<NexusRuntime>();
  const hiddenAgentIds = new Set(
    snapshot.members
      .filter((member) => harnessKind(member.agent) === "egregore")
      .map((member) => member.agentId)
      .filter((id): id is string => Boolean(id)),
  );
  const sources: SubagentParentSource[] = [];
  for (const member of members) {
    const runtime = runtimeForMember(member, snapshot.runtimes);
    if (runtime) matchedRuntimes.add(runtime);
    if (!isLivePresence(member.presence)) continue;
    const subagents = resolveAgentLiveSubagents({ runtime, member });
    if (subagents.length > 0) {
      sources.push({
        agentId: member.agentId,
        sessionId: member.sessionId,
        parentAgent: member.name,
        subagents,
      });
    }
  }
  for (const runtime of snapshot.runtimes) {
    if (matchedRuntimes.has(runtime)) continue;
    if (!isRuntimeLiveForSubagents(runtime)) continue;
    if (harnessKind(runtime.harness) === "egregore") continue;
    if (runtime.agentId && hiddenAgentIds.has(runtime.agentId)) continue;
    const subagents = liveSubagentsOf(runtime.subagents);
    if (subagents.length > 0) {
      sources.push({
        agentId: runtime.agentId,
        sessionId: runtime.runtimeId,
        parentAgent:
          runtime.name
            ? humanAgentName(runtime.name, runtime.agentId)
            : runtime.agentId
              ? humanAgentName(null, runtime.agentId)
              : undefined,
        subagents,
      });
    }
  }
  return dedupeMachineSubagents(sources);
}

export type NexusStatus = {
  localOperatorName?: string | null;
  localOperatorProject?: string | null;
  /** Durable Nexus node identity used to match the local bridge to the same Nexus. */
  nodeId?: string | null;
  /** Local discovery only. Never an address selected by a screen. */
  localGatewayUrl?: string | null;
  recordingMode?: string;
  configured: boolean;
  connected: boolean;
  gatewayUrl?: string | null;
  /** A transport/health failure identified this exact Gateway. It grants no write authority. */
  offlineGatewayUrl?: string | null;
  capabilitiesVersion?: number | null;
  sendNowAvailable?: boolean;
  /** True only when Gateway `/api/v1/capabilities` advertises `features.agentAvatar === true`. */
  agentAvatarAvailable?: boolean;
  /** Nexus lists models before an agent exists, and takes one at launch. */
  launchModelAvailable?: boolean;
  /** True only when Gateway `/api/v1/capabilities` advertises `features.returnWhenStarting === true`. */
  returnWhenStartingAvailable?: boolean;
  /** False where Lens cannot open the terminal of an agent on this computer; absent where it can. */
  localAgentTerminals?: boolean;
  error?: string | null;
  /** Send-readiness, NOT connectivity: true iff the backend holds the
   * (nexus_human + nexus_csrf) pair or a bearer for the CURRENT gateway.
   * Absent (older backend) reads as false — fail closed toward sign-in. */
  writeAuthenticated?: boolean;
  /** True ONLY when backend verified a human Admin principal with
   * `agent:lifecycle` (or covering `admin:*`) scope. `writeAuthenticated`
   * alone is insufficient for operator lifecycle controls. */
  agentLifecycleAuthorized?: boolean;
  /** Opaque backend source generation witness for the current Gateway/auth scope. */
  sourceGeneration?: string | null;
  /** True when the backend latched an unsupported sys.agent.lifecycle refusal (pre-). */
  gatewayPushUnsupported?: boolean;
  gatewayPushUnsupportedError?: string | null;
};

/** Presence values that still represent a connected, event-receiving lane.
 * `busy` is execution state, never a synonym for offline. */
export function isLivePresence(presence: string | null | undefined): boolean {
  return presence === "online" || presence === "busy";
}

/** Agent runtime is alive but paused on provider quota/rate limit (never stopped). */
export function isQuotaExhaustedPresence(presence: string | null | undefined): boolean {
  return presence === "quota_exhausted";
}

/** Agent has been accepted by Nexus and is starting its runtime. */
export function isStartingPresence(presence: string | null | undefined): boolean {
  return presence === "starting";
}

/** Agent failed while starting or running. */
export function isErroredPresence(presence: string | null | undefined): boolean {
  return presence === "errored";
}

/** Remote agent whose peer link is disconnected or not yet synced. */
export function isUnreachablePresence(presence: string | null | undefined): boolean {
  return presence === "unreachable";
}

/** Presence words the daemon uses when an agent's harness is on a setup or
 * sign-in screen. `needs_setup` and `sign_in` are the words Nexus sends. */
const SIGN_IN_PRESENCE = new Set([
  "sign_in",
  "needs_setup",
  "setup_required",
  "needs_login",
  "login_required",
  "needs_sign_in",
]);

/** the agent needs the person to sign in (or finish setup) in its
 * terminal. Never live, never plain offline: every surface (Fleet rail,
 * Agents list and cards, project team) reads it through this one rule. */
export function isSignInRequiredPresence(presence: string | null | undefined): boolean {
  return SIGN_IN_PRESENCE.has(presence?.trim().toLowerCase() ?? "");
}

/** The one word every roster surface shows for a sign-in-required agent. */
export const SIGN_IN_REQUIRED_LABEL = "Sign-in required";

/** Roster bucket for counts and groupings: sign-in required never counts as offline. */
export type PresenceBucket = "working" | "idle" | "sign_in" | "offline";

export function presenceBucket(presence: string | null | undefined): PresenceBucket {
  if (presence === "busy" || isStartingPresence(presence)) return "working";
  if (isLivePresence(presence)) return "idle";
  if (isSignInRequiredPresence(presence)) return "sign_in";
  return "offline";
}

export function isHumanKind(kind: string | null | undefined): boolean {
  return kind === "human" || (typeof kind === "string" && kind.endsWith(".human"));
}

export function isHumanMember(
  member: Pick<NexusMember, "kind" | "agent"> | null | undefined,
): boolean {
  return Boolean(member && (isHumanKind(member.kind) || harnessKind(member.agent) === "human"));
}

export function remoteNodeOf(
  entity: { node?: string | null } | null | undefined,
): string | null {
  const value = entity?.node?.trim().toLowerCase();
  return value ? value : null;
}

export function isRemoteMember(
  entity: { remote?: boolean | null; node?: string | null } | null | undefined,
): boolean {
  return Boolean(entity && (entity.remote === true || remoteNodeOf(entity) !== null));
}

export function memberShortName(
  member: Pick<NexusMember, "name" | "remoteName" | "node">,
): string {
  const explicit = member.remoteName?.trim();
  if (explicit) return explicit;
  const node = remoteNodeOf(member);
  if (node) {
    const suffix = `@${node}`;
    if (member.name.toLowerCase().endsWith(suffix) && member.name.length > suffix.length) {
      return member.name.slice(0, -suffix.length);
    }
  }
  return member.name;
}

export function presenceLabel(presence: string | null | undefined): string {
  if (isUnreachablePresence(presence)) return "Unreachable";
  if (isSignInRequiredPresence(presence)) return SIGN_IN_REQUIRED_LABEL;
  if (isStartingPresence(presence)) return "Starting";
  if (isErroredPresence(presence)) return "Error";
  if (presence === "busy") return "Busy";
  if (presence === "online") return "Online";
  if (isWaitingPresence(presence)) return "Waiting";
  return "Offline";
}

const WAITING_PRESENCE = new Set(["waiting", "needs_input", "awaiting_input"]);

export function isWaitingPresence(presence: string | null | undefined): boolean {
  return Boolean(presence && WAITING_PRESENCE.has(presence));
}

/** Launchable harnesses. pi is NOT offered — unsupported for now (Operator
 *; the daemon has the enum but no working arm: headed → "no TUI
 * binary", headless → "not found: Pi"). */
export type LaunchableHarness = "claude" | "codex" | "agy" | "opencode" | "hermes";

export type NexusAgentLaunchArgs = {
  role?: string;
  displayRoleOnly?: boolean;
  expectedGatewayUrl?: string;
  expectedSourceGeneration?: string;
  kind: LaunchableHarness;
  name?: string;
  initialPrompt?: string;
  cwd?: string;
  /** Lens project affordance persisted as agent metadata.lens.project. */
  project?: string;
  /** Canonical Lens project ID used for per-project role membership and role files. */
  projectId?: string;
  /** Headless = ACP + MCP, no TUI (wire: Mode toggle; default headed PTY). */
  headless?: boolean;
  /** Ask Nexus to return once the starting session exists (only when Gateway supports it). */
  returnWhenStarting?: boolean;
  /** Left out, the program uses its own. Taken only by a Nexus that lists models. */
  model?: string;
  effort?: string;
  /** The new agent's own settings, by name: they go with its start and stay with it. */
  setup?: {
    skills?: Record<string, boolean>;
    mcpServers?: Record<string, boolean>;
    instructions?: string;
  };
};

/** A model a program offers before any agent runs. */
export type HarnessModel = {
  id: string;
  name: string;
  provider?: string | null;
  free: boolean;
  /** Needs a sign-in now. */
  requiresSignIn: boolean;
  /** Low to high. */
  efforts: string[];
  defaultEffort?: string | null;
};
export type HarnessModels = {
  kind: LaunchableHarness;
  status: "ok" | "not_installed" | "sign_in_required" | "unsupported" | "unavailable";
  refreshing: boolean;
  defaultModel?: string | null;
  /** The effort configured with `defaultModel`. */
  defaultEffort?: string | null;
  suggestedModel?: string | null;
  /** What to start on right after a provider was connected. */
  suggestedByProvider?: Record<string, string>;
  models: HarnessModel[];
};

export type NexusAgentLaunchResult = {
  name: string;
  sessionId: string;
  agentId?: string;
  state?: string;
};

/** "all" or one harness kind (any kind the roster reports). */
export type AgentRailHarnessFilter = "all" | HarnessKind;
/** Everyone, Working (busy), Online (live) or Idle (live, not busy). */
export type AgentRailPresenceFilter = "all" | "busy" | "online" | "idle";
/** Recent activity (latest heartbeat first) or by name. */
export type AgentRailSort = "recent" | "az" | "za";

export type AgentRailFilter = {
  harness: AgentRailHarnessFilter;
  presence: AgentRailPresenceFilter;
  sort: AgentRailSort;
};

export const DEFAULT_AGENT_RAIL_FILTER: AgentRailFilter = {
  harness: "all",
  presence: "all",
  sort: "az",
};

const KNOWN_HARNESSES: readonly HarnessKind[] = [
  "claude",
  "codex",
  "opencode",
  "hermes",
  "pi",
  "agy",
  "egregore",
  "human",
];

/** Unknown kinds render as "other" — never crash, never invent. */
export function harnessKind(raw: string | null | undefined): HarnessKind {
  return (KNOWN_HARNESSES as readonly string[]).includes(raw ?? "")
    ? (raw as HarnessKind)
    : "other";
}

const HARNESS_LABEL: Readonly<Partial<Record<HarnessKind, string>>> = {
  agy: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  hermes: "Hermes",
  pi: "Pi",
};

export function harnessLabel(harness: string): string {
  const name = harness.trim();
  const normalized = name.toLowerCase() === "antigravity" ? "agy" : name;
  return HARNESS_LABEL[harnessKind(normalized)] ?? name;
}

/** Attach is INFERRED from transport until the declared capabilities[]
 * lands on agent.runtimes (editor's contract note). Per-harness override
 *: codex has NO daemon pty (app-server transport) — its
 * terminal is a Lens-hosted `nexus attach`, so it is ALWAYS attachable. */
export function runtimeCapabilities(
  runtime: Pick<NexusRuntime, "transport" | "capabilities" | "harness">,
): readonly string[] {
  if (runtime.capabilities?.length) return runtime.capabilities;
  const attachable =
    runtime.transport === "pty" || harnessKind(runtime.harness) === "codex";
  return attachable ? ["prompt", "observe", "attach"] : ["prompt", "observe"];
}

/** Whether to offer an agent's terminal at all. The terminal of an agent on a linked computer comes
 * over the Gateway; one on this computer must also be one that Lens can open here. */
export const offersAgentTerminal = (
  runtime: Pick<NexusRuntime, "transport" | "capabilities" | "harness"> | null | undefined,
  onLinkedComputer: boolean,
  status: Pick<NexusStatus, "localAgentTerminals"> | null | undefined,
): boolean => Boolean(runtime) && (onLinkedComputer || status?.localAgentTerminals !== false) &&
  runtimeCapabilities(runtime!).includes("attach");

/** Rail threads have no canonical project-link input yet, so their only
 * truthful grouping is the default/global bucket. */
export function groupUnlinkedThreads(
  threads: readonly NexusThread[],
): Map<string, NexusThread[]> {
  return threads.length > 0
    ? new Map([["global", [...threads]]])
    : new Map();
}

/** Internal egregore agents are NEVER visible in nexus surfaces (locked). */
export function visibleMembers(members: readonly NexusMember[]): NexusMember[] {
  return members.filter((member) => harnessKind(member.agent) !== "egregore");
}

const SERVICE_KINDS = new Set(["app", "service", "system", "script"]);

function hasServiceIdentity(member: Pick<NexusMember, "tier" | "kind">): boolean {
  const kind = member.kind?.trim().toLowerCase().split(".").pop();
  return member.tier?.trim().toLowerCase() === "system" || SERVICE_KINDS.has(kind ?? "");
}

export function isServiceMember(member: Pick<NexusMember, "tier" | "kind" | "agent">): boolean {
  return hasServiceIdentity(member) || member.agent?.trim().toLowerCase() === "other";
}

/** The Gateway retains people and services for history. Legacy human sessions
 * can even have agent IDs. A missing or literal "other" harness needs positive
 * evidence from the same session and node before it can appear in Agents. */
export function agentMembers(
  members: readonly NexusMember[],
  runtimes: readonly NexusRuntime[] = [],
): NexusMember[] {
  return visibleMembers(members).filter((member) => {
    if (
      isHumanKind(member.kind?.trim().toLowerCase()) ||
      member.agentId?.startsWith("h_") ||
      hasServiceIdentity(member)
    ) return false;
    const harness = member.agent?.trim().toLowerCase();
    if (harness && harness !== "other") return harness !== "human";
    const actual = exactSessionRuntimeForMember(member, runtimes)?.harness?.trim().toLowerCase();
    return Boolean(actual && !["other", "human", "egregore"].includes(actual));
  });
}

export function filterAndSortMembers(
  members: readonly NexusMember[],
  filter: AgentRailFilter,
  runtimes: readonly NexusRuntime[] = [],
): NexusMember[] {
  const visible = agentMembers(members, runtimes).filter((member) => {
    if (
      filter.harness !== "all" &&
      harnessKind(member.agent) !== filter.harness
    ) {
      return false;
    }
    const live = isLivePresence(member.presence) || isStartingPresence(member.presence);
    if (filter.presence === "online" && !live) return false;
    if (
      filter.presence === "busy" &&
      member.presence !== "busy" &&
      !isStartingPresence(member.presence)
    ) {
      return false;
    }
    if (filter.presence === "idle" && (!isLivePresence(member.presence) || member.presence === "busy")) return false;
    return true;
  });
  const lastSeen = (member: NexusMember) => {
    const runtime = runtimeForMember(member, runtimes);
    const stamp = runtime?.lastHeartbeat ?? runtime?.startedAt ?? 0;
    return stamp < 1e11 ? stamp * 1000 : stamp;
  };
  return [...visible].sort((left, right) => {
    // Decision 5 (Visitor remote-talk revision 1): keep all agents in the one Agents list,
    // with local agents first and remote agents after them.
    const leftRemote = isRemoteMember(left) ? 1 : 0;
    const rightRemote = isRemoteMember(right) ? 1 : 0;
    if (leftRemote !== rightRemote) return leftRemote - rightRemote;
    if (filter.sort === "recent") {
      const recent = lastSeen(right) - lastSeen(left);
      if (recent !== 0) return recent;
    }
    const result = left.name.localeCompare(right.name, undefined, {
      sensitivity: "base",
    });
    return filter.sort === "za" ? -result : result;
  });
}

export function remoteMachineUnreachableLabel(
  node: string | null | undefined,
): string {
  const trimmed = node?.trim();
  return trimmed ? `${trimmed} can't be reached` : "Remote computer can't be reached";
}

export function agentActivityLine(member: NexusMember): string {
  if (isUnreachablePresence(member.presence)) {
    const node = remoteNodeOf(member);
    return node ? remoteMachineUnreachableLabel(node) : "Not responding";
  }
  if (isSignInRequiredPresence(member.presence)) {
    return `${SIGN_IN_REQUIRED_LABEL} — open its terminal to finish`;
  }
  if (isStartingPresence(member.presence)) {
    return member.currentWork?.trim() || "Starting…";
  }
  if (isErroredPresence(member.presence)) {
    return member.currentWork?.trim() || "Failed to start";
  }
  const work = member.currentWork?.trim();
  if (work) return work;
  if (member.presence === "busy") return "Busy, no activity reported";
  return isLivePresence(member.presence)
    ? "Online, no activity reported"
    : "Offline, no activity reported";
}

export function shortSession(sessionId: string): string {
  return sessionId.length > 10 ? sessionId.slice(0, 10) : sessionId;
}

// Mirror of core/crates/nexus/src/names.rs FIRST_NAMES (the daemon no longer
// auto-names: since "stage unnamed launches" a nameless spawn is a staged
// a_<session> identity). Lens's conversation layer is name-keyed, so the
// launch form PREFILLS a roster-unique suggestion — visible and editable,
// never silently applied.
const FIRST_NAMES = [
  "aaron",
  "ada",
  "adam",
  "alan",
  "alex",
  "alice",
  "amber",
  "amos",
  "andre",
  "anna",
  "aria",
  "arthur",
  "asa",
  "aubrey",
  "august",
  "aurora",
  "ava",
  "beatrice",
  "ben",
  "bianca",
  "blake",
  "bruno",
  "caleb",
  "cara",
  "carl",
  "cecil",
  "celia",
  "chloe",
  "clara",
  "cody",
  "cora",
  "cyrus",
  "dahlia",
  "daisy",
  "dana",
  "dante",
  "dara",
  "dean",
  "delia",
  "dexter",
  "diana",
  "dora",
  "dylan",
  "edith",
  "edwin",
  "elena",
  "eli",
  "ellie",
  "elsa",
  "emil",
  "emma",
  "enzo",
  "esme",
  "briar",
  "fabian",
  "faye",
  "felix",
  "finn",
  "flora",
  "ford",
  "freya",
  "gabe",
  "gemma",
  "glen",
  "grace",
  "greta",
  "hana",
  "harvey",
  "hazel",
  "henry",
  "hugo",
  "ida",
  "igor",
  "ines",
  "iris",
  "isaac",
  "ivan",
  "fern",
  "jack",
  "jade",
  "jasper",
  "jed",
  "jenna",
  "joel",
  "jonah",
  "june",
  "kai",
  "kara",
  "kate",
  "kira",
  "lana",
  "leo",
  "lila",
  "linus",
  "liv",
  "logan",
  "lola",
  "louis",
  "luca",
  "luna",
  "mabel",
  "marcus",
  "maria",
  "mason",
  "maya",
  "mila",
  "milo",
  "mira",
  "mona",
  "nadia",
  "nash",
  "nell",
  "neil",
  "nina",
  "cedar",
  "lark",
  "olive",
  "omar",
  "opal",
  "oscar",
  "otto",
  "paloma",
  "pedro",
  "percy",
  "moss",
  "quinn",
  "rafe",
  "remy",
  "reed",
  "rita",
  "roman",
  "rosa",
  "rowan",
  "ruby",
  "rufus",
  "sage",
  "saul",
  "selma",
  "silas",
  "simon",
  "sofia",
  "tara",
  "flint",
  "tilda",
  "tobias",
  "uma",
  "vera",
  "victor",
  "viola",
  "wade",
  "willa",
  "vale",
  "yara",
  "yuki",
  "zane",
  "zara",
  "zoe",
] as const;

/** Suggest a launch name not already on the roster (case-insensitive),
 * starting from a seed-derived position. Falls back to `<name><n>` only if
 * the whole pool is taken. */
export function suggestAgentName(
  taken: Iterable<string>,
  seed: number = Date.now(),
): string {
  const takenLc = new Set<string>();
  for (const name of taken) takenLc.add(name.toLowerCase());
  const start = Math.abs(seed) % FIRST_NAMES.length;
  for (let i = 0; i < FIRST_NAMES.length; i += 1) {
    const candidate = FIRST_NAMES[(start + i) % FIRST_NAMES.length] as string;
    if (!takenLc.has(candidate)) return candidate;
  }
  const base = FIRST_NAMES[start] as string;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}${n}`;
    if (!takenLc.has(candidate)) return candidate;
  }
}
