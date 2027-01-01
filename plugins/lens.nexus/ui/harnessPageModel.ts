/**
 * Pure model and selectors for the redesigned Harness page (one program with
 * its settings, capabilities, accounts, RAM, and agents).
 *
 * Strictly side-effect-free: no React, no backend calls, no DOM, no functions
 * inside returned data snapshots. Never fabricates versions, permissions,
 * defaults, or account limits that Nexus does not report.
 */

import { sameHarness } from "./accountSignIn";
import type { AgentAccountStoreSnapshot } from "./agentAccountStore";
import type { AgentActivityEntrySnapshot } from "./agentActivityStore";
import type { AgentRamStoreSnapshot } from "./agentRamStore";
import { agentKeyForMember } from "./agentsPageCommands";
import { harnessDisplayName } from "./agentsPageModel";
import { ACTIVITY_BUCKETS } from "./components/AgentActivityBars";
import { findExactRuntimeForMember } from "./components/CompactingStrip";
import { memberProject } from "./components/NexusDirectory";
import type {
  HarnessAvailabilitySnapshot,
  HarnessModelsEntrySnapshot,
} from "./harnessInventoryStore";
import {
  HARNESS_CONTROL_SUPPORT,
  HARNESS_DESCRIPTORS,
  NO_COMPACTION_SIGNAL_HARNESSES,
  supportsSteer,
  type ControlSupportLevel,
} from "./harnesses";
import {
  DEFAULT_AGENT_MEMORY_HIGH,
  DEFAULT_AGENT_MEMORY_MAX,
  DEFAULT_AGY_GOGC,
  DEFAULT_AGY_GOMEMLIMIT,
  toGbField,
} from "./memorySettingsApi";
import {
  agentMembers,
  harnessKind,
  isLivePresence,
  isRemoteMember,
  memberShortName,
  remoteNodeOf,
  type HarnessKind,
  type HarnessModel,
  type LaunchableHarness,
  type NexusMember,
} from "./model";
import { avatarForMember, type NexusSnapshot } from "./store";

export type HarnessSectionId =
  | "start"
  | "ask"
  | "read"
  | "bring"
  | "hooks"
  | "ver"
  | "ram"
  | "acc"
  | "files"
  | "can"
  | "agents";

export type HarnessSectionGroup = Readonly<{
  id: string;
  title: string;
  items: readonly Readonly<{
    id: HarnessSectionId;
    label: string;
  }>[];
}>;

export const HARNESS_SECTION_GROUPS: readonly HarnessSectionGroup[] = [
  {
    id: "how-start",
    title: "How its agents start",
    items: [
      { id: "start", label: "Model and start" },
      { id: "ask", label: "What it asks you" },
      { id: "read", label: "What all read first" },
    ],
  },
  {
    id: "what-get",
    title: "What they get from it",
    items: [
      { id: "bring", label: "Skills and MCPs" },
      { id: "hooks", label: "Runs by itself" },
    ],
  },
  {
    id: "the-program",
    title: "The program",
    items: [
      { id: "ver", label: "Version" },
      { id: "ram", label: "RAM" },
      { id: "acc", label: "Accounts" },
      { id: "files", label: "Its own files" },
      { id: "can", label: "What works with it" },
    ],
  },
  {
    id: "on-it",
    title: "On it",
    items: [{ id: "agents", label: "Agents" }],
  },
];

export type HarnessSwitchItem = Readonly<{
  id: HarnessKind;
  name: string;
  installed: boolean | null;
  agentCount: number;
  workingCount: number;
  active: boolean;
}>;

export type HarnessCapabilityRow = Readonly<{
  id: "model-switch" | "compact" | "steer" | "compaction-signal";
  label: string;
  supported: boolean;
  summary: string;
  headedLabel: string;
  headedLevel: ControlSupportLevel;
  headedDetail: string;
  headlessLabel: string;
  headlessLevel: ControlSupportLevel;
  headlessDetail: string;
}>;

export type HarnessAccountRow = Readonly<{
  id: string;
  label: string;
  email: string | null;
  status: string;
  remainingPercent: number | null;
  limitNote: string;
  attachedAgentCount: number;
}>;

export type HarnessAgentRow = Readonly<{
  agentKey: string;
  agentId: string | null;
  name: string;
  avatarSeed: string;
  status: "working" | "waiting" | "idle" | "offline";
  statusLabel: string;
  workLine: string | null;
  transportLabel: string | null;
  project: string | null;
  remoteNode: string | null;
  ramGb: number | null;
}>;

export type HarnessRamModel = Readonly<{
  status: AgentRamStoreSnapshot["status"];
  observedAt: number | null;
  usedGb: number | null;
  biggestGb: number | null;
  measuredAgentCount: number;
  hasOwnLimits: boolean;
  highGb: number;
  maxGb: number;
  globalHighGb: number;
  globalMaxGb: number;
  isAntigravity: boolean;
  agyCapGb: number | null;
  agyGogc: "50" | "100";
  canEditLimits: boolean;
}>;

export type HarnessModelsSection = Readonly<{
  status: HarnessModelsEntrySnapshot["status"];
  models: readonly HarnessModel[];
  defaultModelId: string | null;
  suggestedModelId: string | null;
  defaultEffort: string | null;
  refreshing: boolean;
  observedAt: number | null;
}>;

export type HarnessPageModelInput = Readonly<{
  harness: HarnessKind;
  snapshot: NexusSnapshot;
  availability: HarnessAvailabilitySnapshot;
  models: HarnessModelsEntrySnapshot;
  ram: AgentRamStoreSnapshot;
  accounts: AgentAccountStoreSnapshot;
  activityByAgentId: ReadonlyMap<string, AgentActivityEntrySnapshot>;
  activeSection: HarnessSectionId;
  showAllAgents: boolean;
}>;

export type HarnessPageModel = Readonly<{
  harness: HarnessKind;
  launchableKind: LaunchableHarness | null;
  name: string;
  offline: boolean;
  installed: boolean | null;
  signedInState: "signed_in" | "signed_out" | "unknown";
  launchable: Readonly<{ headed: boolean; headless: boolean }> | null;
  versionLabel: string | null;
  statusTone: "working" | "waiting" | "quiet" | "idle" | "uninstalled";
  statusLabel: string;
  summaryHeadline: string;
  switchers: readonly HarnessSwitchItem[];
  activeSection: HarnessSectionId;
  activityPoints: readonly number[];
  activityAvailable: boolean;
  activityObservedAt: number | null;
  modelsSection: HarnessModelsSection;
  capabilities: readonly HarnessCapabilityRow[];
  ram: HarnessRamModel;
  accountsStatus: AgentAccountStoreSnapshot["status"];
  accounts: readonly HarnessAccountRow[];
  totalAgentCount: number;
  visibleAgents: readonly HarnessAgentRow[];
  hiddenAgentCount: number;
  workingCount: number;
  waitingCount: number;
}>;

const LAUNCHABLE_SET: ReadonlySet<string> = new Set<LaunchableHarness>([
  "claude",
  "codex",
  "agy",
  "opencode",
  "hermes",
]);

const AGENTS_PREVIEW_CAP = 30;

export function toLaunchableHarness(kind: HarnessKind): LaunchableHarness | null {
  return LAUNCHABLE_SET.has(kind) ? (kind as LaunchableHarness) : null;
}

function parseGb(raw: string | null | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseFloat(toGbField(raw));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function bytesToGb(bytes: number | null | undefined): number | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  return Math.round((bytes / 1_073_741_824) * 10) / 10;
}

function memberStatus(
  member: NexusMember,
  offline: boolean,
): { status: HarnessAgentRow["status"]; label: string } {
  if (offline || !isLivePresence(member.presence)) {
    return { status: "offline", label: "Offline" };
  }
  if (member.presence === "needs_attention") {
    return { status: "waiting", label: "Needs input" };
  }
  if (member.presence === "busy") {
    return { status: "working", label: "Working" };
  }
  return { status: "idle", label: "Quiet" };
}

function cleanWorkLine(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (/^(working\.?|idle\.?|online\.?|available\.?)$/i.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function selectHarnessCapabilities(
  kind: HarnessKind,
): readonly HarnessCapabilityRow[] {
  const support = HARNESS_CONTROL_SUPPORT[kind];
  const modelHeaded = support?.modelSwitch.headed ?? {
    level: "unsupported" as const,
    label: "Unsupported",
    detail: "Not reported for this harness",
  };
  const modelHeadless = support?.modelSwitch.headless ?? {
    level: "unsupported" as const,
    label: "Unsupported",
    detail: "Not reported for this harness",
  };
  const compactHeaded = support?.compact.headed ?? {
    level: "unsupported" as const,
    label: "Unsupported",
    detail: "Not reported for this harness",
  };
  const compactHeadless = support?.compact.headless ?? {
    level: "unsupported" as const,
    label: "Unsupported",
    detail: "Not reported for this harness",
  };

  const canSteer = supportsSteer(kind);
  const reportsCompaction = !NO_COMPACTION_SIGNAL_HARNESSES.has(kind);

  const summarizeLevels = (
    headed: ControlSupportLevel,
    headless: ControlSupportLevel,
  ): { supported: boolean; summary: string } => {
    if (headed === "supported" && headless === "supported") {
      return { supported: true, summary: "Yes, headed and headless" };
    }
    if (headed !== "unsupported" && headless !== "unsupported") {
      return { supported: true, summary: "When offered by the session" };
    }
    if (headless !== "unsupported") {
      return { supported: true, summary: "Headless sessions only" };
    }
    if (headed !== "unsupported") {
      return { supported: true, summary: "Headed sessions only" };
    }
    return { supported: false, summary: "Not supported" };
  };

  const modelSummary = summarizeLevels(modelHeaded.level, modelHeadless.level);
  const compactSummary = summarizeLevels(compactHeaded.level, compactHeadless.level);

  return [
    {
      id: "model-switch",
      label: "Change the model while it runs",
      supported: modelSummary.supported,
      summary: modelSummary.summary,
      headedLabel: modelHeaded.label,
      headedLevel: modelHeaded.level,
      headedDetail: modelHeaded.detail,
      headlessLabel: modelHeadless.label,
      headlessLevel: modelHeadless.level,
      headlessDetail: modelHeadless.detail,
    },
    {
      id: "compact",
      label: "Make room in a long chat",
      supported: compactSummary.supported,
      summary: compactSummary.summary,
      headedLabel: compactHeaded.label,
      headedLevel: compactHeaded.level,
      headedDetail: compactHeaded.detail,
      headlessLabel: compactHeadless.label,
      headlessLevel: compactHeadless.level,
      headlessDetail: compactHeadless.detail,
    },
    {
      id: "steer",
      label: "Take a message in the middle of its work",
      supported: canSteer,
      summary: canSteer ? "Yes" : "Waits until the current turn finishes",
      headedLabel: canSteer ? "Supported" : "Unsupported",
      headedLevel: canSteer ? "supported" : "unsupported",
      headedDetail: canSteer
        ? "Delivers messages into the running turn"
        : "Messages queue until the turn completes",
      headlessLabel: canSteer ? "Supported" : "Unsupported",
      headlessLevel: canSteer ? "supported" : "unsupported",
      headlessDetail: canSteer
        ? "Delivers messages into the running turn"
        : "Messages queue until the turn completes",
    },
    {
      id: "compaction-signal",
      label: "Say when it makes room",
      supported: reportsCompaction,
      summary: reportsCompaction
        ? "Reports live compaction state"
        : "Does not report live compaction",
      headedLabel: reportsCompaction ? "Supported" : "Unsupported",
      headedLevel: reportsCompaction ? "supported" : "unsupported",
      headedDetail: reportsCompaction
        ? "Signals when compaction starts and finishes"
        : "No live compaction start/end signal",
      headlessLabel: reportsCompaction ? "Supported" : "Unsupported",
      headlessLevel: reportsCompaction ? "supported" : "unsupported",
      headlessDetail: reportsCompaction
        ? "Signals when compaction starts and finishes"
        : "No live compaction start/end signal",
    },
  ];
}

export function selectHarnessPageModel(
  input: HarnessPageModelInput,
): HarnessPageModel {
  const { harness, snapshot, availability, models, ram, accounts } = input;
  const offline = Boolean(snapshot.gatewayOffline);
  const allAgents = agentMembers(snapshot.members, snapshot.runtimes);

  const availByKind = new Map(
    availability.harnesses.map((entry) => [entry.kind, entry]),
  );

  const switchers: HarnessSwitchItem[] = HARNESS_DESCRIPTORS.map((descriptor) => {
    const membersForKind = allAgents.filter(
      (member) => harnessKind(member.agent) === descriptor.id,
    );
    const workingForKind = offline
      ? 0
      : membersForKind.filter((member) => member.presence === "busy").length;
    const avail = availByKind.get(descriptor.id as LaunchableHarness);
    return {
      id: descriptor.id,
      name: harnessDisplayName(descriptor.id, descriptor.name),
      installed: avail ? avail.installed : null,
      agentCount: membersForKind.length,
      workingCount: workingForKind,
      active: descriptor.id === harness,
    };
  });

  const currentAvail = availByKind.get(harness as LaunchableHarness) ?? null;
  const installed = currentAvail ? currentAvail.installed : null;
  const versionLabel =
    currentAvail?.version && currentAvail.version.trim()
      ? currentAvail.version.trim()
      : null;

  const harnessAgents = allAgents.filter(
    (member) => harnessKind(member.agent) === harness,
  );
  const workingCount = offline
    ? 0
    : harnessAgents.filter((member) => member.presence === "busy").length;
  const waitingCount = offline
    ? 0
    : harnessAgents.filter((member) => member.presence === "needs_attention")
        .length;

  let statusTone: HarnessPageModel["statusTone"];
  let statusLabel: string;
  if (installed === false) {
    statusTone = "uninstalled";
    statusLabel = "Not installed";
  } else if (waitingCount > 0) {
    statusTone = "waiting";
    statusLabel =
      waitingCount === 1 ? "1 waits for you" : `${waitingCount} wait for you`;
  } else if (workingCount > 0) {
    statusTone = "working";
    statusLabel = `${workingCount} working now`;
  } else if (harnessAgents.length > 0) {
    statusTone = "quiet";
    statusLabel = "Quiet";
  } else {
    statusTone = "idle";
    statusLabel = "Nobody uses it yet";
  }

  let summaryHeadline: string;
  if (installed === false) {
    summaryHeadline = `${harnessDisplayName(harness, harness)} is not on this computer yet`;
  } else if (harnessAgents.length === 0) {
    summaryHeadline = "Ready for its first agent";
  } else if (waitingCount > 0) {
    summaryHeadline = `${harnessAgents.length} agent${harnessAgents.length === 1 ? "" : "s"} ${harnessAgents.length === 1 ? "runs" : "run"} on it, ${waitingCount} wait${waitingCount === 1 ? "s" : ""} for you`;
  } else {
    summaryHeadline = `${harnessAgents.length} agent${harnessAgents.length === 1 ? "" : "s"} ${harnessAgents.length === 1 ? "runs" : "run"} on it`;
  }

  // Sum real 42h activity across local agents on this harness (never fabricated)
  const activitySums = new Array<number>(ACTIVITY_BUCKETS).fill(0);
  let activityAvailable = false;
  let activityObservedAt: number | null = null;
  for (const member of harnessAgents) {
    if (!member.agentId || isRemoteMember(member)) continue;
    const entry = input.activityByAgentId.get(member.agentId);
    if (!entry || entry.status !== "ready" || entry.points.length === 0) continue;
    activityAvailable = true;
    if (
      entry.observedAt !== null &&
      (activityObservedAt === null || entry.observedAt < activityObservedAt)
    ) {
      activityObservedAt = entry.observedAt;
    }
    const len = Math.min(ACTIVITY_BUCKETS, entry.points.length);
    for (let i = 0; i < len; i += 1) {
      activitySums[i] = (activitySums[i] ?? 0) + (entry.points[i]?.count ?? 0);
    }
  }

  // RAM usage & limits for this harness
  const localAgentIds = new Set(
    harnessAgents
      .filter((member) => member.agentId && !isRemoteMember(member))
      .map((member) => member.agentId!),
  );
  const ramByAgentId = new Map<string, number>();
  let totalBytes = 0;
  let biggestBytes = 0;
  let measuredAgentCount = 0;
  if (ram.usage) {
    for (const reading of ram.usage.agents) {
      if (!localAgentIds.has(reading.agentId)) continue;
      const bytes = Math.max(0, reading.currentBytes ?? 0);
      ramByAgentId.set(reading.agentId, bytes);
      totalBytes += bytes;
      if (bytes > biggestBytes) biggestBytes = bytes;
      measuredAgentCount += 1;
    }
  }
  const settings = ram.settings;
  const globalHighGb = parseGb(
    settings?.global.memoryHigh ?? settings?.defaults.memoryHigh,
    parseGb(DEFAULT_AGENT_MEMORY_HIGH, 6),
  );
  const globalMaxGb = parseGb(
    settings?.global.memoryMax ?? settings?.defaults.memoryMax,
    parseGb(DEFAULT_AGENT_MEMORY_MAX, 8),
  );
  const harnessOverride = settings?.harnesses[harness];
  const hasOwnLimits = Boolean(
    harnessOverride?.memoryHigh || harnessOverride?.memoryMax,
  );
  const highGb = parseGb(harnessOverride?.memoryHigh, globalHighGb);
  const maxGb = parseGb(harnessOverride?.memoryMax, globalMaxGb);
  const isAntigravity = harness === "agy";
  const agyEnv =
    settings?.harnesses.agy?.env ?? settings?.defaults.harnesses.agy?.env ?? {};
  const agyCapGb = isAntigravity
    ? parseGb(agyEnv.GOMEMLIMIT ?? DEFAULT_AGY_GOMEMLIMIT, 4)
    : null;
  const agyGogc: "50" | "100" =
    (agyEnv.GOGC ?? DEFAULT_AGY_GOGC) === "100" ? "100" : "50";

  const ramModel: HarnessRamModel = {
    status: ram.status,
    observedAt: ram.observedAt,
    usedGb: ram.usage ? bytesToGb(totalBytes) : null,
    biggestGb: ram.usage && measuredAgentCount > 0 ? bytesToGb(biggestBytes) : null,
    measuredAgentCount,
    hasOwnLimits,
    highGb,
    maxGb,
    globalHighGb,
    globalMaxGb,
    isAntigravity,
    agyCapGb,
    agyGogc,
    canEditLimits: Boolean(settings && !offline),
  };

  // Accounts for this harness from shared AgentAccountStore
  const matchingAccounts: HarnessAccountRow[] =
    accounts.status === "ready"
      ? accounts.accounts
          .filter(
            (account) =>
              sameHarness(account.harness, harness) &&
              account.status !== "archived",
          )
          .map((account) => {
            const windows = account.usage?.windows ?? [];
            const weekly =
              windows.find((w) => /week/i.test(w.label ?? "")) ?? windows[0];
            const remaining =
              weekly && typeof weekly.percentLeft === "number"
                ? Math.max(0, Math.min(100, Math.round(weekly.percentLeft)))
                : null;
            return {
              id: account.id,
              label: account.label?.trim() || account.expectedHandle?.trim() || "Account",
              email: account.expectedHandle?.trim() || null,
              status: account.status,
              remainingPercent: remaining,
              limitNote:
                remaining !== null
                  ? `${remaining}% left`
                  : "No limit reported",
              attachedAgentCount: account.attachedIdentities?.length ?? 0,
            };
          })
      : [];

  // Agents list on this harness (sorted: waiting -> working -> idle -> offline)
  const statusRank: Record<HarnessAgentRow["status"], number> = {
    waiting: 0,
    working: 1,
    idle: 2,
    offline: 3,
  };
  const sortedAgentRows: HarnessAgentRow[] = harnessAgents
    .map((member) => {
      const st = memberStatus(member, offline);
      const runtime = findExactRuntimeForMember(snapshot.runtimes, member);
      const transportLabel =
        runtime?.transport === "headed" || runtime?.transport === "pty"
          ? "Terminal"
          : runtime?.transport === "headless" || runtime?.transport === "acp"
            ? "No terminal"
            : null;
      const bytes = member.agentId ? ramByAgentId.get(member.agentId) : undefined;
      return {
        agentKey: agentKeyForMember(member),
        agentId: member.agentId ?? null,
        name: memberShortName(member),
        avatarSeed: avatarForMember(member, snapshot.avatars).seed,
        status: st.status,
        statusLabel: st.label,
        workLine: cleanWorkLine(member.currentWork),
        transportLabel,
        project: memberProject(member),
        remoteNode: isRemoteMember(member) ? (remoteNodeOf(member) ?? "remote") : null,
        ramGb: bytes !== undefined ? bytesToGb(bytes) : null,
      };
    })
    .sort(
      (a, b) =>
        statusRank[a.status] - statusRank[b.status] ||
        a.name.localeCompare(b.name),
    );

  const visibleAgents =
    input.showAllAgents || sortedAgentRows.length <= AGENTS_PREVIEW_CAP
      ? sortedAgentRows
      : sortedAgentRows.slice(0, AGENTS_PREVIEW_CAP);

  const modelsSection: HarnessModelsSection = {
    status: models.status,
    models: models.catalog?.models ?? [],
    defaultModelId: models.catalog?.defaultModel ?? null,
    suggestedModelId: models.catalog?.suggestedModel ?? null,
    defaultEffort: models.catalog?.defaultEffort ?? null,
    refreshing: Boolean(models.catalog?.refreshing),
    observedAt: models.observedAt,
  };

  return {
    harness,
    launchableKind: toLaunchableHarness(harness),
    name: harnessDisplayName(harness, harness),
    offline,
    installed,
    signedInState: currentAvail?.signedInState ?? "unknown",
    launchable: currentAvail?.launchable ?? null,
    versionLabel,
    statusTone,
    statusLabel,
    summaryHeadline,
    switchers,
    activeSection: input.activeSection,
    activityPoints: activitySums,
    activityAvailable,
    activityObservedAt,
    modelsSection,
    capabilities: selectHarnessCapabilities(harness),
    ram: ramModel,
    accountsStatus: accounts.status,
    accounts: matchingAccounts,
    totalAgentCount: sortedAgentRows.length,
    visibleAgents,
    hiddenAgentCount: sortedAgentRows.length - visibleAgents.length,
    workingCount,
    waitingCount,
  };
}
