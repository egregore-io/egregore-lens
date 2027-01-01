/**
 * Pure domain rules and projections for the Obsidian Deco Agents page
 * (Places + List + Harness pull-over + RAM overview).
 *
 * Every input and output is plain serializable data with zero functions and
 * zero React dependencies.
 */

import { bytesLabel, type AdminMemory } from "./components/AdminMemory";
import { harnessControlSupport, harnessDescriptor } from "./harnesses";
import { remoteMachineUnreachableLabel } from "./model";

export type AgentsPageViewMode = "places" | "list";
export type AgentStateGroup = "waiting" | "working" | "quiet" | "offline";

export const AGENT_STATE_GROUP_ORDER: readonly AgentStateGroup[] = [
  "waiting",
  "working",
  "quiet",
  "offline",
];

export const AGENT_STATE_GROUP_LABELS: Readonly<Record<AgentStateGroup, string>> = {
  waiting: "Waiting for you",
  working: "Working",
  quiet: "Quiet",
  offline: "Not reachable",
};

export const LOCAL_MACHINE_LABEL = "This computer";
const MAX_WIDE_MAIN_FACES = 14;
const MAX_WIDE_MAIN_ALL_THRESHOLD = 18;
const MAX_NARROW_MAIN_FACES = 12;
const MAX_NARROW_MAIN_ALL_THRESHOLD = 14;
const MAX_REMOTE_FACES = 2;
const MAX_PROJECT_DOTS = 8;
const LARGE_FLEET_FOLD_THRESHOLD = 60;
const FOLDED_GROUP_LIMIT = 8;

export type AgentRosterRowFact = Readonly<{
  key: string;
  agentId: string | null;
  sessionId: string | null;
  name: string;
  displayName: string;
  avatarSeed: string;
  roleLabel: string | null;
  harness: string;
  harnessName: string;
  project: string | null;
  machine: string;
  node: string | null;
  remote: boolean;
  stateGroup: AgentStateGroup;
  statusLabel: string;
  currentWork: string | null;
  compacting: boolean;
  compactingSince?: number | null;
  waitingCount: number;
  signInRequired: boolean;
  unreachable: boolean;
  ramBytes: number | null;
  ramLabel: string | null;
  canOpenProfile: boolean;
}>;

export type HarnessSummaryFact = Readonly<{
  harness: string;
  name: string;
  agentCount: number;
  workingCount: number;
  totalRamBytes: number | null;
  totalRamLabel: string | null;
  largestAgentName: string | null;
  largestAgentRamLabel: string | null;
  supportsModelSwitch: boolean;
  supportsCompact: boolean;
  supportsControls: boolean;
}>;

export type ProjectClusterFact = Readonly<{
  id: string;
  label: string;
  count: number;
  workingCount: number;
  waitingCount: number;
  agentKeys: readonly string[];
  harnessCounts: Readonly<Record<string, number>>;
  isOverflowBucket: boolean;
}>;

export type ComputerPlaceFact = Readonly<{
  machine: string;
  isLocal: boolean;
  totalCount: number;
  workingCount: number;
  waitingCount: number;
  shownFaces: readonly AgentRosterRowFact[];
  clusters: readonly ProjectClusterFact[];
  hiddenCount: number;
  hasShowAll: boolean;
}>;

export type AgentsListGroupFact = Readonly<{
  group: AgentStateGroup;
  label: string;
  totalCount: number;
  visibleRows: readonly AgentRosterRowFact[];
  foldedCount: number;
}>;

export type AgentsRamOverviewFact = Readonly<{
  available: boolean;
  totalBytes: number | null;
  totalLabel: string | null;
  byHarness: readonly HarnessSummaryFact[];
  topAgents: readonly AgentRosterRowFact[];
}>;

export type AgentsPageCounts = Readonly<{
  total: number;
  working: number;
  waiting: number;
  quiet: number;
  offline: number;
  signInRequired: number;
}>;

export type AgentsPageFilters = Readonly<{
  query: string;
  machine: string | null;
  harness: string | null;
  narrow: boolean;
  expandedGroups: Readonly<Record<string, boolean>>;
}>;

export type AgentsPageSummary = Readonly<{
  counts: AgentsPageCounts;
  usedHarnesses: readonly HarnessSummaryFact[];
  computers: readonly ComputerPlaceFact[];
  listGroups: readonly AgentsListGroupFact[];
  searchResults: readonly AgentRosterRowFact[] | null;
  ramOverview: AgentsRamOverviewFact;
}>;

const STATE_PRIORITY: Readonly<Record<AgentStateGroup, number>> = {
  waiting: 0,
  working: 1,
  quiet: 2,
  offline: 3,
};

function compareByPriorityThenName(a: AgentRosterRowFact, b: AgentRosterRowFact): number {
  const diff = STATE_PRIORITY[a.stateGroup] - STATE_PRIORITY[b.stateGroup];
  if (diff !== 0) return diff;
  return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
}

function buildProjectClusters(
  computerAgents: readonly AgentRosterRowFact[],
): readonly ProjectClusterFact[] {
  if (computerAgents.length === 0) return [];
  const byProject = new Map<string, AgentRosterRowFact[]>();
  for (const agent of computerAgents) {
    const label = agent.project?.trim() || "No project";
    const bucket = byProject.get(label);
    if (bucket) bucket.push(agent);
    else byProject.set(label, [agent]);
  }
  const sorted = [...byProject.entries()].sort((a, b) => {
    const countDiff = b[1].length - a[1].length;
    if (countDiff !== 0) return countDiff;
    return a[0].localeCompare(b[0], undefined, { sensitivity: "base" });
  });

  const makeCluster = (
    id: string,
    label: string,
    items: readonly AgentRosterRowFact[],
    isOverflowBucket: boolean,
  ): ProjectClusterFact => {
    const harnessCounts: Record<string, number> = {};
    let workingCount = 0;
    let waitingCount = 0;
    for (const item of items) {
      if (item.stateGroup === "working") workingCount += 1;
      if (item.stateGroup === "waiting") waitingCount += 1;
      harnessCounts[item.harness] = (harnessCounts[item.harness] ?? 0) + 1;
    }
    return {
      id,
      label,
      count: items.length,
      workingCount,
      waitingCount,
      agentKeys: items.map((item) => item.key),
      harnessCounts,
      isOverflowBucket,
    };
  };

  if (sorted.length <= MAX_PROJECT_DOTS) {
    return sorted.map(([label, items]) => makeCluster(label, label, items, false));
  }

  const head = sorted.slice(0, MAX_PROJECT_DOTS - 1);
  const tail = sorted.slice(MAX_PROJECT_DOTS - 1);
  const tailItems = tail.flatMap(([, items]) => items);
  return [
    ...head.map(([label, items]) => makeCluster(label, label, items, false)),
    makeCluster("__others__", `${tail.length} others`, tailItems, true),
  ];
}

function buildComputerPlaces(
  rows: readonly AgentRosterRowFact[],
  narrow: boolean,
): readonly ComputerPlaceFact[] {
  const byMachine = new Map<string, AgentRosterRowFact[]>();
  byMachine.set(LOCAL_MACHINE_LABEL, []);
  for (const row of rows) {
    const key = row.remote ? row.machine : LOCAL_MACHINE_LABEL;
    const bucket = byMachine.get(key);
    if (bucket) bucket.push(row);
    else byMachine.set(key, [row]);
  }

  const entries = [...byMachine.entries()].filter(
    ([machine, items]) => machine === LOCAL_MACHINE_LABEL || items.length > 0,
  );
  entries.sort(([a], [b]) => {
    if (a === LOCAL_MACHINE_LABEL) return -1;
    if (b === LOCAL_MACHINE_LABEL) return 1;
    return a.localeCompare(b, undefined, { sensitivity: "base" });
  });

  return entries.map(([machine, items]) => {
    const isLocal = machine === LOCAL_MACHINE_LABEL;
    const ordered = [...items].sort(compareByPriorityThenName);
    const cap = isLocal
      ? narrow
        ? ordered.length <= MAX_NARROW_MAIN_ALL_THRESHOLD
          ? MAX_NARROW_MAIN_ALL_THRESHOLD
          : MAX_NARROW_MAIN_FACES
        : ordered.length <= MAX_WIDE_MAIN_ALL_THRESHOLD
          ? MAX_WIDE_MAIN_ALL_THRESHOLD
          : MAX_WIDE_MAIN_FACES
      : MAX_REMOTE_FACES;
    const shownFaces = ordered.slice(0, cap);
    const remaining = ordered.slice(cap);
    // When a computer overflows its face ring, cluster ALL agents on that
    // computer by project so every project has a proportional dot on the inner ring.
    const clusters = remaining.length > 0 ? buildProjectClusters(ordered) : [];
    return {
      machine,
      isLocal,
      totalCount: ordered.length,
      workingCount: ordered.filter((r) => r.stateGroup === "working").length,
      waitingCount: ordered.filter((r) => r.stateGroup === "waiting").length,
      shownFaces,
      clusters,
      hiddenCount: remaining.length,
      hasShowAll: remaining.length > 0,
    };
  });
}

const HARNESS_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
  opencode: "OpenCode",
  hermes: "Hermes",
  pi: "Pi",
};

export function harnessDisplayName(harness: string, fallback: string): string {
  return HARNESS_DISPLAY_NAMES[harness] ?? harnessDescriptor(harness)?.name ?? fallback;
}

function buildUsedHarnesses(
  rows: readonly AgentRosterRowFact[],
): readonly HarnessSummaryFact[] {
  const byHarness = new Map<string, AgentRosterRowFact[]>();
  for (const row of rows) {
    const key = row.harness || "other";
    const bucket = byHarness.get(key);
    if (bucket) bucket.push(row);
    else byHarness.set(key, [row]);
  }

  // Only harnesses with at least one agent appear in Places and the List filter.
  const summaries: HarnessSummaryFact[] = [];
  for (const [harness, items] of byHarness.entries()) {
    if (items.length === 0) continue;
    const support = harnessControlSupport(harness);
    let totalBytes = 0;
    let hasBytes = false;
    let largest: AgentRosterRowFact | null = null;
    for (const item of items) {
      if (typeof item.ramBytes === "number" && Number.isFinite(item.ramBytes)) {
        totalBytes += item.ramBytes;
        hasBytes = true;
        if (!largest || (largest.ramBytes ?? -1) < item.ramBytes) {
          largest = item;
        }
      }
    }
    const hasSupport = (
      pair?: {
        headed: { level: string };
        headless: { level: string };
      } | null,
    ) =>
      Boolean(
        pair &&
          (pair.headed.level !== "unavailable" ||
            pair.headless.level !== "unavailable"),
      );
    summaries.push({
      harness,
      name: harnessDisplayName(harness, items[0]!.harnessName),
      agentCount: items.length,
      workingCount: items.filter((r) => r.stateGroup === "working").length,
      totalRamBytes: hasBytes ? totalBytes : null,
      totalRamLabel: hasBytes ? bytesLabel(totalBytes) : null,
      largestAgentName: largest?.name ?? null,
      largestAgentRamLabel: largest?.ramLabel ?? null,
      supportsModelSwitch: hasSupport(support?.modelSwitch),
      supportsCompact: hasSupport(support?.compact),
      supportsControls: Boolean(support),
    });
  }

  summaries.sort((a, b) => {
    const diff = b.agentCount - a.agentCount;
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
  return summaries;
}

export function selectAgentsPageSummary(
  rows: readonly AgentRosterRowFact[],
  ramUsage: AdminMemory | null,
  filters: AgentsPageFilters,
): AgentsPageSummary {
  const counts: AgentsPageCounts = {
    total: rows.length,
    working: rows.filter((r) => r.stateGroup === "working").length,
    waiting: rows.filter((r) => r.stateGroup === "waiting").length,
    quiet: rows.filter((r) => r.stateGroup === "quiet").length,
    offline: rows.filter((r) => r.stateGroup === "offline").length,
    signInRequired: rows.filter((r) => r.signInRequired).length,
  };

  const usedHarnesses = buildUsedHarnesses(rows);
  const computers = buildComputerPlaces(rows, filters.narrow);

  const normalizedQuery = filters.query.trim().toLowerCase();
  const scoped = rows.filter((row) => {
    if (filters.machine && row.machine !== filters.machine) return false;
    if (filters.harness && row.harness !== filters.harness) return false;
    if (!normalizedQuery) return true;
    const haystack = [
      row.name,
      row.displayName,
      row.roleLabel ?? "",
      row.harness,
      row.harnessName,
      row.project ?? "",
      row.machine,
      row.currentWork ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });

  let searchResults: readonly AgentRosterRowFact[] | null = null;
  let listGroups: readonly AgentsListGroupFact[] = [];

  if (normalizedQuery) {
    // Flat search list with direct name matches ranked first.
    searchResults = [...scoped].sort((a, b) => {
      const aName = a.name.toLowerCase().includes(normalizedQuery) ? 0 : 1;
      const bName = b.name.toLowerCase().includes(normalizedQuery) ? 0 : 1;
      if (aName !== bName) return aName - bName;
      return compareByPriorityThenName(a, b);
    });
  } else {
    const shouldFoldQuiet = scoped.length > LARGE_FLEET_FOLD_THRESHOLD;
    listGroups = AGENT_STATE_GROUP_ORDER.map((group) => {
      const members = scoped
        .filter((r) => r.stateGroup === group)
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
      const fold =
        shouldFoldQuiet &&
        (group === "quiet" || group === "offline") &&
        !filters.expandedGroups[group] &&
        members.length > FOLDED_GROUP_LIMIT;
      return {
        group,
        label: AGENT_STATE_GROUP_LABELS[group],
        totalCount: members.length,
        visibleRows: fold ? members.slice(0, FOLDED_GROUP_LIMIT) : members,
        foldedCount: fold ? members.length - FOLDED_GROUP_LIMIT : 0,
      };
    }).filter((entry) => entry.totalCount > 0);
  }

  const totalBytes = ramUsage?.machine?.currentBytes ?? null;
  const topAgents = [...rows]
    .filter((r) => typeof r.ramBytes === "number" && r.ramBytes > 0)
    .sort((a, b) => (b.ramBytes ?? 0) - (a.ramBytes ?? 0));

  const ramOverview: AgentsRamOverviewFact = {
    available: Boolean(ramUsage?.available),
    totalBytes,
    totalLabel: bytesLabel(totalBytes),
    byHarness: usedHarnesses,
    topAgents,
  };

  return {
    counts,
    usedHarnesses,
    computers,
    listGroups,
    searchResults,
    ramOverview,
  };
}

/**
 * Pure honest headline for the Agent side drawer.
 * Never prints "Nothing to do right now." for a working agent that omits currentWork.
 */
export function resolveAgentDrawerHeadline(input: {
  row: AgentRosterRowFact;
  currentStep: string | null;
  lastUserAsk: string | null;
}): string | null {
  const { row, currentStep, lastUserAsk } = input;
  if (row.stateGroup === "offline") {
    return row.remote
      ? remoteMachineUnreachableLabel(row.node ?? row.machine)
      : "Not running right now.";
  }
  if (row.compacting) {
    return row.waitingCount > 0
      ? `Making room in its conversation. ${row.waitingCount} ${row.waitingCount === 1 ? "message waits" : "messages wait"} and will arrive when it is done.`
      : "Making room in its conversation.";
  }
  if (row.signInRequired) {
    return "Its sign-in has run out. It cannot work until you sign in again.";
  }
  if (row.unreachable) {
    return row.remote
      ? remoteMachineUnreachableLabel(row.node ?? row.machine)
      : "Not responding right now.";
  }
  if (row.currentWork?.trim()) {
    return row.currentWork.trim();
  }
  if (currentStep?.trim()) {
    return currentStep.trim();
  }
  if (row.stateGroup === "working") {
    return lastUserAsk?.trim() || null;
  }
  return "Nothing to do right now.";
}
