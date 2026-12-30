/**
 * Pure domain rules and projections for the Obsidian Deco Agent Brief (right
 * rail). All inputs and outputs are plain serializable data with
 * zero functions and zero React dependencies.
 */

import { modelDisplayName } from "./modelDisplayName";
import type {
  AgentContextFact,
  AgentGrantsSummaryFact,
  AgentHelperFact,
  AgentModelControlFact,
  AgentSessionFact,
  AgentSessionMetadataFact,
  AgentTimelineEventFact,
  AgentWaitingItemFact,
  ChatFileFact,
  ChatInboxFact,
  SessionRunningAccountFact,
} from "./agentSessionFacts";
import { formatAgentStatusLine, formatRunningAccount } from "./chatHeaderCardModel";

export type AgentBriefSubview =
  | null
  | "files"
  | "msgs"
  | "help"
  | "skills"
  | "tools"
  | "mcps"
  | "line"
  | "access"
  | "use"
  | "ses"
  | "ctl";

export type AgentBriefTimelineFilter = "all" | "you" | "files" | "others";

/**
 * Maps existing brief tab identifiers (and legacy names) onto the Deco rail's
 * subview keys so callers opening a specific section continue to land there.
 */
export function mapLegacyBriefTabToSubview(initial: unknown): AgentBriefSubview {
  if (typeof initial !== "string") return null;
  switch (initial) {
    case "artifacts":
    case "files":
      return "files";
    case "msgs":
    case "inbox":
      return "msgs";
    case "tasks":
    case "help":
    case "helpers":
      return "help";
    case "skills":
      return "skills";
    case "tools":
      return "tools";
    case "mcps":
      return "mcps";
    case "line":
    case "timeline":
      return "line";
    case "access":
      return "access";
    case "usage":
    case "use":
      return "use";
    case "session":
    case "ses":
    case "details":
      return "ses";
    case "controls":
    case "ctl":
      return "ctl";
    case "overview":
    case "drilldown":
    case "tasks":
    default:
      return null;
  }
}

export function filterBriefTimeline(
  events: readonly AgentTimelineEventFact[],
  filter: AgentBriefTimelineFilter,
): readonly AgentTimelineEventFact[] {
  if (filter === "all") return events;
  return events.filter((event) => {
    if (filter === "you") return event.kind === "you";
    if (filter === "files") return event.kind === "file";
    return event.kind === "message" || event.kind === "helper";
  });
}

export type BriefLiveRowId = "help" | "files" | "msgs";

export type BriefLiveRowSummary = Readonly<{
  id: BriefLiveRowId;
  count: number;
  label: string;
  detail: string;
  pulsing: boolean;
}>;

export type BriefTilesSummary = Readonly<{
  modelValue: string;
  thinksValue: string;
  asksValue: string;
}>;

export type BriefCompactSummary = Readonly<{
  available: boolean;
  busy: boolean;
  uncertain: boolean;
  label: string;
}>;

export type AgentBriefInputs = Readonly<{
  agent: AgentSessionFact;
  /** The step under way, in the words of the agent. */
  currentStep?: string | null;
  context: AgentContextFact;
  files: readonly ChatFileFact[];
  helpers: readonly AgentHelperFact[];
  inbox: ChatInboxFact;
  waiting: readonly AgentWaitingItemFact[];
  timeline: readonly AgentTimelineEventFact[];
  modelControl: AgentModelControlFact;
  sessionMeta: AgentSessionMetadataFact;
  grants: AgentGrantsSummaryFact;
  /** The account the running session is on now. */
  runningAccount?: SessionRunningAccountFact;
}>;

export type AgentBriefSummary = Readonly<{
  statusLine: string;
  subtitleLine: string;
  headline: string;
  staleReadings: boolean;
  showSignInNotice: boolean;
  showPermissionBanner: boolean;
  activePermission: AgentWaitingItemFact | null;
  showNextBootNotice: boolean;
  liveRows: readonly BriefLiveRowSummary[];
  tiles: BriefTilesSummary;
  account: ReturnType<typeof formatRunningAccount>;
  /** How much is known of what happened; null when nothing is. */
  happenedDetail: string | null;
  compact: BriefCompactSummary;
  changedFilesCount: number;
}>;

function formatClock(epochMs: number): string {
  const date = new Date(epochMs < 1e11 ? epochMs * 1000 : epochMs);
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

/** What the person asked last; it names the work when no step does. */
function lastAsk(timeline: readonly AgentTimelineEventFact[]): string | null {
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const event = timeline[index]!;
    if (event.kind === "you") return event.title.split("\n")[0]!.trim() || null;
  }
  return null;
}

export function selectBriefSummary(inputs: AgentBriefInputs): AgentBriefSummary {
  const {
    agent,
    files,
    helpers,
    inbox,
    waiting,
    timeline,
    modelControl,
    sessionMeta,
    grants,
  } = inputs;

  const statusLine = formatAgentStatusLine(agent.status);
  const machineLabel = agent.node ? agent.node : "this computer";
  const subtitleLine = [sessionMeta.harnessName || agent.harness, machineLabel]
    .filter(Boolean)
    .join(", ");

  const activePermission =
    waiting.find((item) => item.kind === "permission" || item.kind === "question") ?? null;
  const showPermissionBanner = Boolean(activePermission);
  const showSignInNotice = agent.signInRequired && !showPermissionBanner;

  const staleReadings = Boolean(
    agent.offline ||
      sessionMeta.connectionReason ||
      sessionMeta.runtimeStopped ||
      agent.signInRequired ||
      agent.status.tone === "offline" ||
      agent.status.tone === "unknown",
  );

  const headline = agent.offline || agent.status.tone === "offline"
    ? `${machineLabel} cannot be reached.`
    : activePermission
      ? activePermission.summary
      : agent.currentWork?.trim() ||
        (agent.status.tone === "working"
          ? inputs.currentStep || lastAsk(timeline) || ""
          : "Waits for a message.");

  const changedFiles = files.filter(
    (file) => file.action === "created" || file.action === "edited",
  );

  // Only non-empty rows appear in the compact opening list.
  const liveRows: BriefLiveRowSummary[] = [];
  if (helpers.length > 0 && !agent.offline) {
    liveRows.push({
      id: "help",
      count: helpers.length,
      label: `${helpers.length} help it`,
      detail: helpers[0]?.name ?? "",
      pulsing: true,
    });
  }
  if (changedFiles.length > 0) {
    liveRows.push({
      id: "files",
      count: changedFiles.length,
      label: `${changedFiles.length} ${changedFiles.length === 1 ? "file" : "files"}`,
      detail: changedFiles[0]?.name ?? "",
      pulsing: false,
    });
  }
  if (inbox.count > 0) {
    liveRows.push({
      id: "msgs",
      count: inbox.count,
      label: `${inbox.count} from others`,
      detail: inbox.preview ?? `${inbox.count} messages`,
      pulsing: false,
    });
  }

  const asksValue =
    modelControl.autoApprove === "auto"
      ? "Never"
      : modelControl.autoApprove === "ask"
        ? "First"
        : modelControl.autoApprove === "loading"
          ? "Checking…"
          : "Unavailable";

  const modelName = modelControl.modelLabel ?? modelControl.modelId;
  const tiles: BriefTilesSummary = {
    modelValue: modelName ? modelDisplayName(modelName) : "Unknown",
    thinksValue: modelControl.effortLabel ?? "Unknown",
    asksValue,
  };

  const firstEventClock = timeline.length > 0 ? formatClock(timeline[0]!.when) : null;
  const happenedDetail =
    timeline.length > 0
      ? `${timeline.length} ${timeline.length === 1 ? "thing" : "things"}${firstEventClock ? ` since ${firstEventClock}` : ""}`
      : null;

  const compactBusy = modelControl.compactState === "busy" || modelControl.compactionActive;
  const compactUncertain = modelControl.compactState === "uncertain";
  const compact: BriefCompactSummary = {
    available: modelControl.canCompact && !staleReadings,
    busy: compactBusy,
    uncertain: compactUncertain,
    label: compactBusy
      ? "Making room…"
      : compactUncertain
        ? "Unconfirmed"
        : "Make room",
  };

  return {
    statusLine,
    subtitleLine,
    headline,
    staleReadings,
    showSignInNotice,
    showPermissionBanner,
    activePermission,
    showNextBootNotice: grants.nextBootRequired,
    liveRows,
    tiles,
    account: formatRunningAccount(inputs.runningAccount),
    happenedDetail,
    compact,
    changedFilesCount: changedFiles.length,
  };
}
