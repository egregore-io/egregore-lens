// Nexus wire types for the `nexus.*` bridge domain.
//
// PROVENANCE (do not invent fields): the parked OpenAPI snapshot is
// registry-level (routes + operationIds, no field schemas yet), so each type
// below is sourced from either (a) harbor's stated contract (nexus lead, DMs
// 2026-07-03) or (b) shapes observed from the LIVE daemon (this machine's
// bus). When harbor freezes the authoritative deploy snapshot with schemas,
// regenerate against it and delete any divergence — the snapshot wins.
//
// JSON is camelCase on the wire (nexus-contracts convention).

/** Harness kind as the daemon reports it. Render unknown kinds as "other" —
 * never crash, never invent. (observed: live members roster) */
export type NexusAgentKind =
  | "claude"
  | "codex"
  | "opencode"
  | "hermes"
  | "other";

/** Heartbeat-derived presence. (source: harbor — runtime rows) */
export type NexusPresence = "online" | "offline" | "away";

/** Runtime transport. (source: harbor — runtime rows; attach-ability is
 * currently INFERRED from transport until the declared capabilities[]
 * addition lands on agent.runtimes) */
export type NexusTransport =
  | "pty"
  | "acp"
  | "opencode-plugin"
  | "codex-appserver";

export type NexusSubagentKind =
  | "claude_subagent"
  | "codex_thread"
  | "codex_exec"
  | "agy_subagent"
  | "opencode_subagent"
  | "background_process";

export type NexusSubagent = {
  id: string;
  who: string;
  kind?: NexusSubagentKind | string;
  task?: string;
  startedAt: number;
  model?: string;
  live: boolean;
};

/** Lens roster projection: Gateway presence plus metadata.lens affordances. */
export type NexusMember = {
  agentId: string;
  identity?: string | null;
  name: string;
  sessionId: string;
  agent: NexusAgentKind;
  role: string | null;
  project?: string | null;
  jobRole?: string | null;
  presence: NexusPresence;
  currentWork: string | null;
  subagents?: readonly NexusSubagent[];
  turnActive?: boolean;
  backgroundTasks?: number;
};

/** Lens agent projection over GET /agents/:id plus metadata.lens. */
export type NexusAgent = {
  agentId: string;
  name: string;
  tier: string | null;
  disabled: boolean;
  role: string | null;
  project: string | null;
  jobRole?: string | null;
};

export type NexusAgentShowResult = {
  agent: NexusAgent;
  runtimes: readonly NexusRuntime[];
};

/** Live runtime row — read `agent.runtimes`. (source: harbor) */
export type NexusRuntime = {
  name: string;
  transport: NexusTransport;
  presence: NexusPresence;
  harness: NexusAgentKind;
  cwd: string;
  startedAt: number;
  lastHeartbeat: number;
  /** Declared ACP capability set — pending harbor's agent.runtimes addition;
   * absent today (attach inferred from transport). */
  capabilities?: readonly ("prompt" | "observe" | "attach")[];
  subagents?: readonly NexusSubagent[];
  turnActive?: boolean;
  backgroundTasks?: number;
};

/** Thread summary — read `thread.list` (observed live). */
export type NexusThread = {
  name: string;
  members: readonly string[];
  lastAt: number | null;
};

/** History entry — reads `thread.history` / `dm.history` (observed live). */
export type NexusHistoryEntry = {
  from: string;
  when: number;
  summary: string | null;
  body: string;
};

/** The capability registry served at GET /api/v1/capabilities. */
export type NexusCapabilities = {
  version: number;
  principle: string;
  routes: readonly {
    method: string;
    path: string;
    command: string | null;
    read?: string;
    status?: number;
  }[];
};
