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
  kind?: string | null;
  name: string;
  sessionId: string;
  agent: string;  // "human" for humans (no harness)
  role: string | null;
  presence: string;
  currentWork: string | null;
};

export type NexusRuntime = {
  name: string;
  transport: string;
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
 * lands on agent.runtimes (harbor's contract note). */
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

export function shortSession(sessionId: string): string {
  return sessionId.length > 10 ? sessionId.slice(0, 10) : sessionId;
}
