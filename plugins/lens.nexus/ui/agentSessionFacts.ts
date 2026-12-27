/**
 * Pure serializable facts shared across the chat header card, agent brief,
 * and agent page. Every value here is plain data (zero functions) so it can
 * cross cleanly from the main process when the local bridge supplies it.
 */

export type AgentChatTarget = Readonly<{
  laneKey: string;
  agentId?: string | null;
  sessionId?: string | null;
  node?: string | null;
  name?: string | null;
  gatewayUrl?: string | null;
}>;

export type AgentSessionStatusTone =
  | "working"
  | "waiting"
  | "sign_in"
  | "offline"
  | "idle"
  | "unknown";

export type AgentSessionFact = Readonly<{
  agentId: string | null;
  sessionId: string | null;
  node: string | null;
  name: string;
  avatarSeed: string;
  harness: string | null;
  currentWork: string | null;
  remote: boolean;
  offline: boolean;
  status: Readonly<{
    tone: AgentSessionStatusTone;
    label: string;
    /** Epoch ms when the current working turn began (supplied by the local bridge when available). */
    workingSince?: number | null;
  }>;
  signInRequired: boolean;
  canOpenProfile: boolean;
}>;

export type AgentContextFact =
  | Readonly<{
      kind: "observed";
      usedPercent: number;
      warning: boolean;
      remainingLabel: string | null;
      tokensLabel: string | null;
    }>
  | Readonly<{ kind: "offline" }>
  | Readonly<{ kind: "unreported" }>;

export type ChatFileAction = "created" | "edited" | "read";

export type ChatFileFact = Readonly<{
  id: string;
  name: string;
  path: string;
  action: ChatFileAction;
  createdAt?: number;
}>;

export type AgentHelperFact = Readonly<{
  id: string;
  name: string;
  task?: string;
  model?: string;
  startedAt: number;
}>;

export type AgentTicketFact = Readonly<{
  id: string;
  ref: string;
  title: string;
  stage?: string;
  active: boolean;
}>;

export type AgentTicketsFact =
  | Readonly<{ available: false }>
  | Readonly<{
      available: true;
      status: "ready" | "loading" | "unavailable";
      items: readonly AgentTicketFact[];
    }>;

export type ChatInboxFact = Readonly<{
  known: boolean;
  count: number;
  unreadCount: number;
  preview: string | null;
}>;

export type ChatShellFact = Readonly<{
  offered: boolean;
  open: boolean;
  waiting: boolean;
}>;

export type AgentWaitingItemKind = "permission" | "question" | "queued";

export type AgentWaitingItemFact = Readonly<{
  id: string;
  kind: AgentWaitingItemKind;
  summary: string;
  detail: string | null;
  createdAt?: number;
}>;

export type AgentTimelineEventKind =
  | "you"
  | "file"
  | "message"
  | "helper"
  | "notice"
  | "compaction";

export type AgentTimelineEventFact = Readonly<{
  id: string;
  kind: AgentTimelineEventKind;
  when: number;
  title: string;
  detail: string | null;
  actor: string | null;
  filePath: string | null;
  fileAction: ChatFileAction | null;
}>;

export type AgentAutoApproveMode = "ask" | "auto" | "loading" | "unavailable";

export type AgentModelControlFact = Readonly<{
  modelId: string | null;
  modelLabel: string | null;
  effortLabel: string | null;
  autoApprove: AgentAutoApproveMode;
  compactionLabel: string | null;
  compactionActive: boolean;
  canCompact: boolean;
  compactState: "idle" | "busy" | "uncertain";
}>;

export type AgentSessionMetadataFact = Readonly<{
  harness: string;
  harnessName: string;
  transport: string | null;
  cwd: string | null;
  startedAt: number | null;
  lastHeartbeatAt: number | null;
  runtimeCount: number | null;
  capabilities: readonly string[];
  isPinned: boolean;
  operatorStopped: boolean;
  runtimeStopped: boolean;
  connectionReason: string | null;
  canOpenTerminal: boolean;
  /** The step under way can be interrupted, also for one exact session. */
  canStop: boolean;
  /** The whole process can be ended; never from a view of one exact session. */
  canEnd: boolean;
  canRestart: boolean;
}>;

export type AgentGrantsSummaryFact = Readonly<{
  status: "loading" | "ready" | "unavailable";
  skillsCount: number;
  totalSkillsCount: number;
  toolsCount: number;
  totalToolsCount: number;
  mcpsCount: number;
  totalMcpsCount: number;
  attentionMcpsCount: number;
  nextBootRequired: boolean;
  readOnly: boolean;
  hubReadOnly: boolean;
}>;

export type AgentAllowanceWindowFact = Readonly<{
  label: string;
  weekly: boolean;
  percentLeft: number;
  resetsAt: string | null;
}>;

export type AgentAccountWindowFact = AgentAllowanceWindowFact;

export type AgentAccountSummaryFact = Readonly<{
  status: "loading" | "ready" | "unavailable";
  accountLabel: string | null;
  windows: readonly AgentAllowanceWindowFact[];
  stale: boolean;
}>;

export type SessionRunningAccountKind = "named" | "host_own" | "unknown";

export type SessionRunningAccountFact = Readonly<{
  /** What Nexus reports for the running session itself — never the next-start assignment. */
  kind: SessionRunningAccountKind;
  /** Readable name of the running session's sign-in when `kind === "named"`, else null. */
  runningName: string | null;
  /** Remaining allowance percent for the running account when matched and fresh. */
  percentLeft: number | null;
  /** Assigned account name when it differs from the running session (counts from next start). */
  nextStartName: string | null;
}>;
