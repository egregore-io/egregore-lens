// View-model layer: nexus wire payloads (the parked contract shapes) → what
// the surfaces render. Pure functions — the whole file is unit-testable
// without React or a host.

export type HarnessKind =
  | "claude"
  | "codex"
  | "opencode"
  | "hermes"
  | "egregore"
  | "human"
  | "other";

export type NexusThread = {
  name: string;
  members: readonly string[];
  lastAt: number | null;
};

export type NexusMember = {
  agentId: string;
  identity?: string | null;
  kind?: string | null;
  name: string;
  sessionId: string;
  agent: string;  // "human" for humans (no harness)
  role: string | null;
  presence: string;
  currentWork: string | null;
};

export function memberIdentity(member: NexusMember): string {
  return member.identity || member.name;
}

export type NexusRuntime = {
  // Live rows carry runtimeId/agentId/active and no name (re-pinned 2026-07-05).
  name?: string | null;
  runtimeId?: string | null;
  agentId?: string | null;
  active?: boolean | null;
  transport?: string | null;
  presence: string;
  harness: string;
  cwd?: string | null;
  startedAt?: number | null;
  lastHeartbeat?: number | null;
  capabilities?: readonly string[];
};

export type NexusStatus = {
  configured: boolean;
  connected: boolean;
  gatewayUrl?: string | null;
  capabilitiesVersion?: number | null;
  error?: string | null;
};

export type NexusAgentLaunchArgs = {
  kind: "claude" | "codex" | "opencode";
  name?: string;
  role?: string;
  initialPrompt?: string;
  cwd?: string;
};

export type NexusAgentLaunchResult = {
  name: string;
  sessionId: string;
};

export type AgentRailHarnessFilter = "all" | "claude" | "codex" | "opencode";
export type AgentRailPresenceFilter = "all" | "online";
export type AgentRailSort = "az" | "za";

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
  "egregore",
  "human",
];

/** Unknown kinds render as "other" — never crash, never invent. */
export function harnessKind(raw: string | null | undefined): HarnessKind {
  return (KNOWN_HARNESSES as readonly string[]).includes(raw ?? "")
    ? (raw as HarnessKind)
    : "other";
}

/** Attach is INFERRED from transport until the declared capabilities[]
 * lands on agent.runtimes (hugo's contract note). */
export function runtimeCapabilities(
  runtime: Pick<NexusRuntime, "transport" | "capabilities">,
): readonly string[] {
  if (runtime.capabilities?.length) return runtime.capabilities;
  const attachable = runtime.transport === "pty";
  return attachable ? ["prompt", "observe", "attach"] : ["prompt", "observe"];
}

/** Channels group by their linked Lens project; unmatched → "global". */
export function groupThreadsByProject(
  threads: readonly NexusThread[],
  projectForThread: (name: string) => string | null,
): Map<string, NexusThread[]> {
  const groups = new Map<string, NexusThread[]>();
  for (const thread of threads) {
    const key = projectForThread(thread.name) ?? "global";
    const bucket = groups.get(key);
    if (bucket) bucket.push(thread);
    else groups.set(key, [thread]);
  }
  return groups;
}

/** Internal egregore agents are NEVER visible in nexus surfaces (locked). */
export function visibleMembers(
  members: readonly NexusMember[],
): NexusMember[] {
  return members.filter((member) => harnessKind(member.agent) !== "egregore");
}

export function filterAndSortMembers(
  members: readonly NexusMember[],
  filter: AgentRailFilter,
): NexusMember[] {
  const visible = visibleMembers(members).filter((member) => {
    if (
      filter.harness !== "all" &&
      harnessKind(member.agent) !== filter.harness
    ) {
      return false;
    }
    if (filter.presence === "online" && member.presence !== "online") {
      return false;
    }
    return true;
  });
  return [...visible].sort((left, right) => {
    const result = left.name.localeCompare(right.name, undefined, {
      sensitivity: "base",
    });
    return filter.sort === "az" ? result : -result;
  });
}

export function agentActivityLine(member: NexusMember): string {
  const work = member.currentWork?.trim();
  if (work) return work;
  return member.presence === "online"
    ? "Online, no activity reported"
    : "Offline, no activity reported";
}

export function shortSession(sessionId: string): string {
  return sessionId.length > 10 ? sessionId.slice(0, 10) : sessionId;
}
