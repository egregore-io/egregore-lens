/**
 * Pure domain rules and projections for the Obsidian Deco Agent Page
 * (single merged portrait + 42-hour activity graph + 4 grouped sections with
 * fixed headings and sliding display).
 *
 * Every input and output is plain serializable data with zero functions and
 * zero React dependencies.
 */

import type { AccessSummary } from "./agentProfileModel";
import type {
  AgentAccountSummaryFact,
  AgentGrantsSummaryFact,
  AgentModelControlFact,
  AgentSessionFact,
  AgentSessionMetadataFact,
  AgentTimelineEventFact,
  AgentWaitingItemFact,
  ChatFileFact,
  SessionRunningAccountFact,
} from "./agentSessionFacts";
import { harnessDisplayName } from "./agentsPageModel";
import { bytesLabel } from "./components/AdminMemory";
import type { Membership } from "./components/profile/profileModel";
import { formatAgentStatusLine, formatRunningAccount } from "./chatHeaderCardModel";
import type { EndedAgentSession } from "./agentSessionsHistoryStore";
import { modelDisplayName } from "./modelDisplayName";

export type AgentPageSectionId =
  | "run"
  | "ram"
  | "projects"
  | "skills"
  | "tools"
  | "access"
  | "rules"
  | "id"
  | "now"
  | "sessions";

export type AgentPageActivityStyle = "wave" | "bars";

export type AgentPageSectionGroup = Readonly<{
  title: string;
  sections: readonly AgentPageSectionId[];
}>;

export const AGENT_PAGE_GROUPS: readonly AgentPageSectionGroup[] = [
  { title: "How it works", sections: ["run", "ram"] },
  { title: "What it can do", sections: ["projects", "skills", "tools", "access"] },
  { title: "Itself", sections: ["rules", "id"] },
  { title: "To look back", sections: ["now", "sessions"] },
];

export const AGENT_PAGE_SECTION_LABELS: Readonly<Record<AgentPageSectionId, string>> = {
  run: "Runs on",
  ram: "RAM",
  projects: "Projects",
  skills: "Skills",
  tools: "Tools",
  access: "What it may touch",
  rules: "Initial prompt",
  id: "Name and more",
  now: "What it did",
  sessions: "Sessions",
};

const READ_ONLY_WHEN_OFFLINE = new Set<AgentPageSectionId>([
  "run",
  "ram",
  "id",
  "access",
  "skills",
  "rules",
]);

export function mapProfileTabToSection(tab: unknown): AgentPageSectionId | null {
  if (typeof tab !== "string") return null;
  switch (tab) {
    case "run":
    case "ram":
    case "projects":
    case "skills":
    case "tools":
    case "access":
    case "rules":
    case "id":
    case "now":
    case "sessions":
      return tab;
    case "activity":
      return "now";
    case "overview":
    default:
      return null;
  }
}

export type AgentPageSectionRowSummary = Readonly<{
  id: AgentPageSectionId;
  label: string;
  summary: string;
  loading: boolean;
  failed: boolean;
  readOnlyNotice: string | null;
  ramPercent: number | null;
}>;

export type AgentPageSummary = Readonly<{
  statusLabel: string;
  statusTone: AgentSessionFact["status"]["tone"];
  subtitleLine: string;
  headline: string;
  compacting: boolean;
  waitingCount: number;
  showSignInPrimary: boolean;
  showPermissionPrimary: boolean;
  activePermission: AgentWaitingItemFact | null;
  showRestartAndStop: boolean;
  harnessName: string;
  modelDisplayLabel: string | null;
  effortDisplayLabel: string | null;
  runningAccountLabel: string;
  nextStartAccountLabel: string | null;
  sections: Readonly<Record<AgentPageSectionId, AgentPageSectionRowSummary>>;
  totalMessages42h: number;
  activityUnavailableReason: string | null;
}>;

export type AgentPageDataStatus = "idle" | "loading" | "ready" | "unavailable";

export type AgentPageInputs = Readonly<{
  agent: AgentSessionFact;
  /** The step currently under way, in the agent's own words. */
  currentStep?: string | null;
  roleLabel: string | null;
  currentProjectName: string | null;
  modelControl: AgentModelControlFact;
  sessionMeta: AgentSessionMetadataFact;
  grants: AgentGrantsSummaryFact;
  topSkillNames: readonly string[];
  activeToolServerNames: readonly string[];
  standingRules: string;
  account: AgentAccountSummaryFact;
  runningAccount: SessionRunningAccountFact;
  access: AccessSummary | null;
  accessStatus?: AgentPageDataStatus;
  memberships: readonly Membership[];
  projectsStatus?: AgentPageDataStatus;
  endedSessions: readonly EndedAgentSession[];
  endedSessionsStatus: AgentPageDataStatus;
  files: readonly ChatFileFact[];
  waiting: readonly AgentWaitingItemFact[];
  timeline: readonly AgentTimelineEventFact[];
  timelineStatus?: AgentPageDataStatus;
  activityPoints: readonly Readonly<{ start: string; count: number }>[];
  ramCurrentBytes: number | null;
  ramPeakBytes: number | null;
  ramLimitMaxBytes: number | null;
  ramStatus?: AgentPageDataStatus;
  compacting: boolean;
  compactingWaitingCount: number;
}>;

function lastAsk(timeline: readonly AgentTimelineEventFact[]): string | null {
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const event = timeline[index]!;
    if (event.kind === "you") {
      const line = event.title.split("\n")[0]?.trim();
      if (line) return line;
    }
  }
  return null;
}

export function selectAgentPageSummary(inputs: AgentPageInputs): AgentPageSummary {
  const {
    agent,
    currentStep,
    roleLabel,
    currentProjectName,
    modelControl,
    sessionMeta,
    grants,
    topSkillNames,
    activeToolServerNames,
    standingRules,
    runningAccount,
    access,
    accessStatus,
    memberships,
    projectsStatus,
    endedSessions,
    endedSessionsStatus,
    waiting,
    timeline,
    timelineStatus,
    activityPoints,
    ramCurrentBytes,
    ramLimitMaxBytes,
    ramStatus,
    compacting,
    compactingWaitingCount,
  } = inputs;

  const harnessName = harnessDisplayName(
    sessionMeta.harness || agent.harness || "",
    sessionMeta.harnessName || agent.harness || "",
  );
  const modelDisplayLabel = modelControl.modelLabel
    ? modelDisplayName(modelControl.modelLabel)
    : null;
  const effortDisplayLabel = modelControl.effortLabel?.trim() || null;
  const machineLabel = agent.node || "This computer";

  const activePermission =
    waiting.find((item) => item.kind === "permission" || item.kind === "question") ?? null;
  const showSignInPrimary = !agent.offline && agent.signInRequired;
  const showPermissionPrimary = !showSignInPrimary && Boolean(activePermission);

  const statusLabel = compacting
    ? "Compacting"
    : showSignInPrimary
      ? "Signed out"
      : formatAgentStatusLine(agent.status);

  const subtitleLine = [roleLabel, currentProjectName].filter(Boolean).join(", ");

  const trimmedWork = agent.currentWork?.trim() || "";
  const trimmedStep = currentStep?.trim() || "";
  const headline = compacting
    ? compactingWaitingCount > 0
      ? `Makes room in its conversation. ${compactingWaitingCount} ${compactingWaitingCount === 1 ? "message waits" : "messages wait"} and arrive when it is done.`
      : "Makes room in its conversation."
    : showSignInPrimary
      ? "Its sign-in has run out. It cannot work until you sign in again."
      : agent.offline || agent.status.tone === "offline"
        ? `${machineLabel} is not reachable right now.`
        : activePermission
          ? activePermission.summary
          : trimmedWork ||
            (agent.status.tone === "working"
              ? trimmedStep || lastAsk(timeline) || ""
              : "Nothing to do right now.");

  const ramLabel = bytesLabel(ramCurrentBytes);
  const ramMaxLabel = bytesLabel(ramLimitMaxBytes);
  const ramPercent =
    ramCurrentBytes != null &&
    ramLimitMaxBytes != null &&
    ramLimitMaxBytes > 0 &&
    Number.isFinite(ramLimitMaxBytes)
      ? Math.min(100, Math.round((ramCurrentBytes / ramLimitMaxBytes) * 100))
      : null;

  const firstRuleLine =
    standingRules
      .split("\n")
      .map((line) => line.replace(/^#+\s*/, "").trim())
      .find(Boolean) ?? "";

  const resolvedAccessStatus: AgentPageDataStatus =
    accessStatus ?? (access ? "ready" : "unavailable");
  const resolvedProjectsStatus: AgentPageDataStatus =
    projectsStatus ?? "ready";
  const resolvedRamStatus: AgentPageDataStatus =
    ramStatus ?? (ramCurrentBytes != null ? "ready" : "ready");
  const resolvedTimelineStatus: AgentPageDataStatus =
    timelineStatus ?? "ready";

  const rwFolders = access?.folders.filter((f) => f.mode !== "r").length ?? 0;
  const roFolders = access?.folders.filter((f) => f.mode === "r").length ?? 0;
  const accessSummary =
    resolvedAccessStatus === "loading" || resolvedAccessStatus === "idle"
      ? ""
      : resolvedAccessStatus === "unavailable" || !access
        ? "Could not read"
        : access.folders.length === 0
          ? "No folder reported"
          : [
              rwFolders > 0 ? `${rwFolders} ${rwFolders === 1 ? "folder" : "folders"}` : null,
              roFolders > 0 ? `${roFolders} only to read` : null,
            ]
              .filter(Boolean)
              .join(", ");

  const latestEvent = timeline.length > 0 ? timeline[timeline.length - 1] : null;
  const sessionsSummary = agent.remote
    ? `Kept on ${machineLabel}`
    : endedSessionsStatus === "ready"
      ? endedSessions.length === 0
        ? "No earlier ones"
        : `${endedSessions.length} earlier ${endedSessions.length === 1 ? "one" : "ones"}`
      : endedSessionsStatus === "unavailable"
        ? "Could not read"
        : "";

  const skillsSummary =
    grants.status === "loading"
      ? ""
      : grants.status === "unavailable"
        ? "Could not read"
        : topSkillNames.length > 0
          ? `${grants.skillsCount} of ${grants.totalSkillsCount}, with ${topSkillNames.slice(0, 3).join(", ")}`
          : `${grants.skillsCount} of ${grants.totalSkillsCount}`;

  const toolsSummary =
    grants.status === "loading"
      ? ""
      : grants.status === "unavailable"
        ? "Could not read"
        : activeToolServerNames.length > 0
          ? `${grants.toolsCount} from ${activeToolServerNames.slice(0, 3).join(" and ")}`
          : `${grants.toolsCount}`;

  const rulesSummary = firstRuleLine
    ? firstRuleLine
    : grants.status === "loading"
      ? ""
      : grants.status === "unavailable"
        ? "Could not read"
        : "None yet";

  const projectsSummary =
    resolvedProjectsStatus === "loading" || resolvedProjectsStatus === "idle"
      ? ""
      : resolvedProjectsStatus === "unavailable"
        ? "Could not read"
        : memberships.map((m) => m.name).join(", ") || "None";

  const ramSummary = agent.remote
    ? "On its own machine"
    : ramLabel
      ? ramMaxLabel
        ? `${ramLabel} of ${ramMaxLabel}`
        : ramLabel
      : resolvedRamStatus === "loading" || resolvedRamStatus === "idle"
        ? ""
        : resolvedRamStatus === "unavailable"
          ? "Could not read"
          : "No reading";

  const nowSummary =
    latestEvent?.title ??
    (agent.currentWork?.trim() ||
      (resolvedTimelineStatus === "loading" || resolvedTimelineStatus === "idle"
        ? ""
        : resolvedTimelineStatus === "unavailable"
          ? "Could not read"
          : "Nothing in the last day"));

  const summaryMap: Record<AgentPageSectionId, string> = {
    run: [harnessName, modelDisplayLabel].filter(Boolean).join(", "),
    ram: ramSummary,
    projects: projectsSummary,
    skills: skillsSummary,
    tools: toolsSummary,
    access: accessSummary,
    rules: rulesSummary,
    now: nowSummary,
    sessions: sessionsSummary,
    id: machineLabel,
  };

  const loadingMap: Record<AgentPageSectionId, boolean> = {
    run: false,
    ram:
      !agent.remote &&
      ramLabel === null &&
      (resolvedRamStatus === "loading" || resolvedRamStatus === "idle"),
    projects:
      resolvedProjectsStatus === "loading" || resolvedProjectsStatus === "idle",
    skills: grants.status === "loading",
    tools: grants.status === "loading",
    access:
      resolvedAccessStatus === "loading" || resolvedAccessStatus === "idle",
    rules: !firstRuleLine && grants.status === "loading",
    now:
      !latestEvent &&
      !agent.currentWork?.trim() &&
      (resolvedTimelineStatus === "loading" || resolvedTimelineStatus === "idle"),
    sessions:
      !agent.remote &&
      (endedSessionsStatus === "loading" || endedSessionsStatus === "idle"),
    id: false,
  };

  const failedMap: Record<AgentPageSectionId, boolean> = {
    run: false,
    ram: !agent.remote && ramLabel === null && resolvedRamStatus === "unavailable",
    projects: resolvedProjectsStatus === "unavailable",
    skills: grants.status === "unavailable",
    tools: grants.status === "unavailable",
    access: resolvedAccessStatus === "unavailable",
    rules: !firstRuleLine && grants.status === "unavailable",
    now: !latestEvent && !agent.currentWork?.trim() && resolvedTimelineStatus === "unavailable",
    sessions: !agent.remote && endedSessionsStatus === "unavailable",
    id: false,
  };

  const sections = {} as Record<AgentPageSectionId, AgentPageSectionRowSummary>;
  for (const id of Object.keys(AGENT_PAGE_SECTION_LABELS) as AgentPageSectionId[]) {
    const isReadOnlyOffline =
      (agent.offline || agent.status.tone === "offline") &&
      READ_ONLY_WHEN_OFFLINE.has(id);
    sections[id] = {
      id,
      label: AGENT_PAGE_SECTION_LABELS[id],
      summary: summaryMap[id],
      loading: loadingMap[id],
      failed: failedMap[id],
      readOnlyNotice: isReadOnlyOffline
        ? `${machineLabel} cannot be reached. This is what was last known; it can be changed when it is back.`
        : null,
      ramPercent: id === "ram" ? ramPercent : null,
    };
  }

  const totalMessages42h = activityPoints.reduce((sum, p) => sum + p.count, 0);
  const formattedAccount = formatRunningAccount(runningAccount);

  return {
    statusLabel,
    statusTone: agent.status.tone,
    subtitleLine,
    headline,
    compacting,
    waitingCount: compactingWaitingCount,
    showSignInPrimary,
    showPermissionPrimary,
    activePermission,
    showRestartAndStop: !agent.offline && !showSignInPrimary,
    harnessName,
    modelDisplayLabel,
    effortDisplayLabel,
    runningAccountLabel: formattedAccount.text,
    nextStartAccountLabel: formattedAccount.nextStart,
    sections,
    totalMessages42h,
    activityUnavailableReason: agent.remote ? `is kept on ${machineLabel}` : null,
  };
}
