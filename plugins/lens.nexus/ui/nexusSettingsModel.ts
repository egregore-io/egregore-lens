/**
 * Pure projection model for Settings > Nexus.
 *
 * Zero React, zero side effects, zero store reads. Projects live NexusStore,
 * AgentRamStore, AgentAccountStore, NexusConnectionStore, and NexusSystemStore
 * snapshots into the five approved Nexus settings tabs: General, RAM,
 * Connection, Plugins (read-only: Managed by Lens + Others), and Records.
 */

import { humanAgentName } from "@/lib/humanLabels";
import type { AgentAccountStoreSnapshot } from "./agentAccountStore";
import type { AgentRamStoreSnapshot } from "./agentRamStore";
import { HARNESS_DESCRIPTORS } from "./harnesses";
import {
  DEFAULT_AGENT_MEMORY_HIGH,
  DEFAULT_AGENT_MEMORY_MAX,
  fromGbField,
  toGbField,
  validateMemoryLimitPair,
} from "./memorySettingsApi";
import {
  agentMembers,
  isLivePresence,
  isRemoteMember,
  type NexusMember,
  type NexusRuntime,
} from "./model";
import type {
  GatewayProbeState,
  NexusConnectionStoreSnapshot,
} from "./nexusConnectionStore";
import type {
  NexusCheckupFinding,
  NexusInstalledPluginFact,
  NexusSystemCapabilities,
  NexusSystemStateData,
  NexusUndeliveredMessage,
} from "./nexusSystemStore";

export type NexusSettingsTabId =
  | "general"
  | "ram"
  | "connection"
  | "plugins"
  | "records";

export type NexusSettingsSectionSpec = Readonly<{
  id: NexusSettingsTabId;
  label: string;
}>;

export const NEXUS_SETTINGS_TABS: readonly NexusSettingsSectionSpec[] = [
  { id: "general", label: "General" },
  { id: "ram", label: "RAM" },
  { id: "connection", label: "Connection" },
  { id: "plugins", label: "Plugins" },
  { id: "records", label: "Records" },
];

export type NormalizedNexusSettingsRoute =
  | Readonly<{ kind: "tab"; tab: NexusSettingsTabId }>
  | Readonly<{ kind: "legacy_devices" }>
  | Readonly<{ kind: "legacy_voice" }>
  | Readonly<{ kind: "unavailable" }>;

/**
 * Normalize a Settings > Nexus route segment, mapping legacy `memory` -> `ram`
 * and `gateway` -> `connection` while keeping `devices` and `voice` explicitly
 * distinguished and unknown segments failing closed as `unavailable`.
 */
export function normalizeNexusSettingsTab(
  raw: unknown,
): NormalizedNexusSettingsRoute {
  if (raw === undefined || raw === null || raw === "") {
    return { kind: "tab", tab: "general" };
  }
  if (raw === "general" || raw === "ram" || raw === "connection" || raw === "plugins" || raw === "records") {
    return { kind: "tab", tab: raw };
  }
  if (raw === "memory") return { kind: "tab", tab: "ram" };
  if (raw === "gateway") return { kind: "tab", tab: "connection" };
  if (raw === "devices") return { kind: "legacy_devices" };
  if (raw === "voice") return { kind: "legacy_voice" };
  return { kind: "unavailable" };
}

export type ManagedNexusPluginSpec = Readonly<{
  id: string;
  name: string;
  icon: "key" | "user" | "layout" | "puzzle";
  description: string;
  capabilities: readonly string[];
}>;

/**
 * Fixed list of Nexus plugins that belong to Lens itself. Always read-only in
 * the UI: Lens installs, updates, and restarts them automatically.
 */
export const LENS_MANAGED_NEXUS_PLUGINS: readonly ManagedNexusPluginSpec[] = [
  {
    id: "accounts",
    name: "Accounts",
    icon: "key",
    description: "Sign-ins of the harnesses, and how much of each is left",
    capabilities: [
      "Reads which accounts there are",
      "Signs in through the harness itself",
      "Pauses starts when an account is paused",
    ],
  },
  {
    id: "identities",
    name: "Identities",
    icon: "user",
    description: "Agents keep their name, inbox and memory after a restart",
    capabilities: [
      "Gives every agent its fixed name",
      "Keeps the inbox of an agent that is away",
    ],
  },
  {
    id: "lens",
    name: "Lens",
    icon: "layout",
    description: "Connects Lens with Nexus",
    capabilities: ["Passes requests between Lens and Nexus"],
  },
  {
    id: "proxy",
    name: "Proxy",
    icon: "puzzle",
    description: "Lets Lens follow an answer while an agent is writing it",
    capabilities: ["Passes on what an agent and its AI say to each other"],
  },
  {
    id: "pact-recorder",
    name: "Recorder",
    icon: "puzzle",
    description: "Keeps the chats of your agents",
    capabilities: ["Writes down every finished answer"],
  },
  {
    id: "mcp-hub",
    name: "Tool hub",
    icon: "puzzle",
    description: "Gives agents the tools they may use",
    capabilities: ["Starts each tool once for all agents", "Knows which agent may use which tool"],
  },
  {
    id: "gateway",
    name: "Gateway",
    icon: "puzzle",
    description: "The way in for your phone and other devices",
    capabilities: ["Passes on what comes from outside this computer"],
  },
];

const MANAGED_PLUGIN_IDS = new Set(
  LENS_MANAGED_NEXUS_PLUGINS.map((spec) => spec.id.toLowerCase()),
);
const MANAGED_PLUGIN_NAMES = new Set(
  LENS_MANAGED_NEXUS_PLUGINS.map((spec) => spec.name.toLowerCase()),
);

export function isLensManagedNexusPlugin(
  plugin: Pick<NexusInstalledPluginFact, "id" | "name">,
): boolean {
  return (
    MANAGED_PLUGIN_IDS.has(plugin.id.trim().toLowerCase()) ||
    MANAGED_PLUGIN_NAMES.has(plugin.name.trim().toLowerCase())
  );
}

export type NexusGeneralViewModel = Readonly<{
  running: boolean;
  connecting: boolean;
  headline: string;
  summaryLine: string;
  version: string | null;
  localAgentCount: number;
  workingAgentCount: number;
  daemonControlSupported: boolean;
  startWithComputerSupported: boolean;
  startWithComputer: boolean | null;
  updatesSupported: boolean;
  autoCheckUpdates: boolean | null;
  availableUpdateVersion: string | null;
  availableUpdateNotes: string | null;
  checkupSupported: boolean;
  checkupCheckedAt: number | null;
  checkupFindings: readonly NexusCheckupFinding[];
  undeliveredSupported: boolean;
  undeliveredActionsSupported: boolean;
  undelivered: readonly NexusUndeliveredMessage[];
  hasAttentionDot: boolean;
}>;

export type NexusRamOverrideRow = Readonly<{
  kind: "harness" | "agent";
  id: string;
  label: string;
  limitsText: string;
  harnessKind?: string;
  member?: NexusMember;
}>;

export type NexusRamConsumerRow = Readonly<{
  agentId: string;
  name: string;
  bytes: number;
  gbLabel: string;
  barPercent: number;
  member: NexusMember | null;
}>;

export type NexusRamViewModel = Readonly<{
  available: boolean;
  loading: boolean;
  totalBytes: number | null;
  totalGbLabel: string;
  localAgentCount: number;
  machineTotalGbLabel: string | null;
  restartsLastDay: number | null;
  summarySentence: string;
  historyValues: readonly number[];
  limitsAvailable: boolean;
  savedHighGb: number;
  savedMaxGb: number;
  draftHighGb: number;
  draftMaxGb: number;
  limitsDirty: boolean;
  limitsError: string | null;
  overrides: readonly NexusRamOverrideRow[];
  topConsumers: readonly NexusRamConsumerRow[];
  observedAt: number | null;
}>;

export type NexusConnectionViewModel = Readonly<{
  connected: boolean;
  connecting: boolean;
  local: boolean;
  currentAddress: string | null;
  mode: "auto" | "custom";
  draftAddress: string;
  targetAddress: string;
  canTest: boolean;
  canSave: boolean;
  dirty: boolean;
  testing: boolean;
  probeText: string;
  probeTone: "neutral" | "good" | "warn" | "error";
  webConsoleSupported: boolean;
  webConsoleEnabled: boolean;
  webConsoleUrl: string | null;
}>;

export type NexusPluginRowModel = Readonly<{
  id: string;
  name: string;
  icon: "key" | "user" | "layout" | "puzzle";
  version: string | null;
  description: string;
  running: boolean;
  stateLabel: string;
  error: string | null;
  managedByLens: boolean;
  capabilities: readonly string[];
}>;

export type NexusPluginsViewModel = Readonly<{
  managedByLens: readonly NexusPluginRowModel[];
  others: readonly NexusPluginRowModel[];
  liveInventorySupported: boolean;
  hasAttentionDot: boolean;
}>;

export type NexusRecordsViewModel = Readonly<{
  logsSupported: boolean;
  logSubtitle: string;
  retentionLabel: string;
  reportBundleSupported: boolean;
  recordingsPath: string | null;
  recordingsConfigured: boolean;
  recordingsDefaultPath: string | null;
  recordingsExists: boolean;
  recordingsError: string | null;
  recordingsSizeLabel: string | null;
  recordingsFolderSupported: boolean;
  searchIndexSizeLabel: string | null;
  rebuildSearchIndexSupported: boolean;
}>;

export type NexusSettingsViewModel = Readonly<{
  running: boolean;
  capabilities: NexusSystemCapabilities;
  visibleTabs: readonly NexusSettingsSectionSpec[];
  general: NexusGeneralViewModel;
  ram: NexusRamViewModel;
  connection: NexusConnectionViewModel;
  plugins: NexusPluginsViewModel;
  records: NexusRecordsViewModel;
  tabAttention: Readonly<Record<NexusSettingsTabId, boolean>>;
}>;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLocalGatewayAddress(url: string | null | undefined): boolean {
  if (!url) return true;
  const normalized = url.trim().replace(/\/+$/, "").toLowerCase();
  if (normalized === "bridge://local") return true;
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function formatGbValue(gb: number): string {
  const rounded = Math.round(gb * 10) / 10;
  return `${rounded.toFixed(1).replace(/\.0$/, "")} GB`;
}

export function formatBytesAsGb(bytes: number | null | undefined): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb < 0.05) {
    const mb = Math.round(bytes / (1024 * 1024));
    return `${mb} MB`;
  }
  return formatGbValue(gb);
}

function parseGbNumber(raw: string | null | undefined, fallback: string): number {
  const text = toGbField(raw?.trim() || fallback);
  const parsed = Number.parseFloat(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : Number.parseFloat(toGbField(fallback)) || 6;
}

function clampLimitGb(value: number): number {
  const snapped = Math.round(value * 2) / 2;
  return Math.max(0.5, Math.min(512, snapped));
}

export function stepRamLimitsPair(
  current: readonly [number, number],
  which: 0 | 1,
  deltaGb: number,
): readonly [number, number] {
  const next: [number, number] = [current[0], current[1]];
  next[which] = clampLimitGb(next[which] + deltaGb);
  if (next[0] > next[1]) {
    next[1 - which] = next[which];
  }
  return next;
}

function formatStartedLabel(startedAt: number | null, now: number): string | null {
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt <= 0) {
    return null;
  }
  const then = new Date(startedAt);
  const today = new Date(now);
  const hh = String(then.getHours()).padStart(2, "0");
  const mm = String(then.getMinutes()).padStart(2, "0");
  if (then.toDateString() === today.toDateString()) {
    return `since ${hh}:${mm}`;
  }
  const yesterday = new Date(now - 86_400_000);
  if (then.toDateString() === yesterday.toDateString()) {
    return `since yesterday ${hh}:${mm}`;
  }
  return `since ${then.toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${hh}:${mm}`;
}

function harnessDisplayName(key: string): string {
  const lower = key.trim().toLowerCase();
  const match = HARNESS_DESCRIPTORS.find(
    (item) =>
      item.id.toLowerCase() === lower ||
      (lower === "antigravity" && item.id === "agy"),
  );
  return match?.name ?? key;
}

export function formatProbeFeedback(probe: GatewayProbeState): {
  text: string;
  tone: "neutral" | "good" | "warn" | "error";
} {
  if (probe.kind === "idle") {
    return { text: "Nothing changes when you test.", tone: "neutral" };
  }
  if (probe.kind === "testing") {
    return { text: "Checking the address…", tone: "neutral" };
  }
  if (probe.kind === "unavailable") {
    return {
      text: "This Nexus cannot be tested without saving yet. Save tries the address before using it.",
      tone: "neutral",
    };
  }
  if (probe.kind === "failed") {
    return { text: probe.message, tone: "error" };
  }
  if (!probe.probe.reachable) {
    return {
      text: probe.probe.error
        ? `No answer. ${probe.probe.error}`
        : "No answer at this address.",
      tone: "error",
    };
  }
  const latencySuffix =
    typeof probe.probe.latencyMs === "number"
      ? ` Nexus answered in ${Math.round(probe.probe.latencyMs)} ms.`
      : "";
  if (probe.probe.status === "degraded") {
    return {
      text: `It answers, but something is wrong with it.${latencySuffix}`,
      tone: "warn",
    };
  }
  return {
    text: `It works.${latencySuffix}`,
    tone: "good",
  };
}

export type BuildNexusSettingsModelInput = Readonly<{
  connected: boolean;
  connecting: boolean;
  gatewayOffline: boolean;
  gatewayUrl: string | null;
  members: readonly NexusMember[];
  runtimes: readonly NexusRuntime[];
  ram: AgentRamStoreSnapshot;
  accounts: AgentAccountStoreSnapshot;
  connection: NexusConnectionStoreSnapshot;
  system: NexusSystemStateData;
  limitsDraft: readonly [number, number] | null;
  connectionMode: "auto" | "custom";
  addressDraft: string;
  connectionTouched: boolean;
  busyLabel?: string | null;
  now?: number;
}>;

export function buildNexusSettingsViewModel(
  input: BuildNexusSettingsModelInput,
): NexusSettingsViewModel {
  const now = input.now ?? Date.now();
  const running = input.connected && !input.gatewayOffline;
  const allAgents = agentMembers(input.members, input.runtimes);
  const localAgents = allAgents.filter((member) => !isRemoteMember(member));
  const liveLocalAgents = localAgents.filter((member) =>
    isLivePresence(member.presence),
  );
  const workingLocalAgents = localAgents.filter(
    (member) => member.presence === "busy",
  );
  const version = input.connection.localNexusVersion;
  const started = formatStartedLabel(input.system.startedAt, now);

  const generalSummary = running
    ? [
        version ? `Version ${version}` : null,
        started,
        `${liveLocalAgents.length} ${liveLocalAgents.length === 1 ? "agent" : "agents"}, ${workingLocalAgents.length} at work.`,
      ]
        .filter(Boolean)
        .join(version && started ? ", " : ". ")
        .replace(", ", version && started ? ", " : ". ")
    : "Your agents are stopped. What was said is kept, and messages wait.";

  const general: NexusGeneralViewModel = {
    running,
    connecting: input.connecting && !running,
    headline:
      input.busyLabel?.trim() ||
      (running
        ? "Nexus is running"
        : input.connecting
          ? "Connecting to Nexus…"
          : "Nexus is not running"),
    summaryLine: generalSummary,
    version,
    localAgentCount: liveLocalAgents.length,
    workingAgentCount: workingLocalAgents.length,
    daemonControlSupported: input.system.capabilities.daemonControl,
    startWithComputerSupported: input.system.capabilities.startWithComputer,
    startWithComputer: input.system.startWithComputer,
    updatesSupported: input.system.capabilities.updates,
    autoCheckUpdates: input.system.autoCheckUpdates,
    availableUpdateVersion: input.system.availableUpdateVersion,
    availableUpdateNotes: input.system.availableUpdateNotes,
    checkupSupported: input.system.capabilities.checkup,
    checkupCheckedAt: input.system.checkupCheckedAt,
    checkupFindings: input.system.checkupFindings,
    undeliveredSupported: input.system.capabilities.undelivered,
    undeliveredActionsSupported: input.system.capabilities.undeliveredActions,
    undelivered: input.system.undelivered,
    hasAttentionDot: Boolean(
      input.system.availableUpdateVersion ||
        input.system.undelivered.length > 0 ||
        input.system.checkupFindings.length > 0,
    ),
  };

  // RAM section
  const usage = input.ram.usage;
  const settings = input.ram.settings;
  const savedHighGb = parseGbNumber(
    settings?.global.memoryHigh ?? settings?.defaults.memoryHigh,
    DEFAULT_AGENT_MEMORY_HIGH,
  );
  const savedMaxGb = parseGbNumber(
    settings?.global.memoryMax ?? settings?.defaults.memoryMax,
    DEFAULT_AGENT_MEMORY_MAX,
  );
  const draftHighGb = input.limitsDraft ? input.limitsDraft[0] : savedHighGb;
  const draftMaxGb = input.limitsDraft ? input.limitsDraft[1] : savedMaxGb;
  const limitsDirty =
    settings !== null &&
    (Math.abs(draftHighGb - savedHighGb) > 0.01 ||
      Math.abs(draftMaxGb - savedMaxGb) > 0.01);
  const validation = validateMemoryLimitPair(
    fromGbField(String(draftHighGb), "G"),
    fromGbField(String(draftMaxGb), "G"),
  );
  const limitsError = validation.ok ? null : validation.error;

  const totalBytes =
    usage && Number.isFinite(usage.machine.currentBytes)
      ? usage.machine.currentBytes
      : null;
  const totalGbLabel = formatBytesAsGb(totalBytes) ?? "No reading";
  const machineTotalGbLabel = formatBytesAsGb(
    input.system.machineTotalMemoryBytes,
  );
  const dayAgo = now - 24 * 3_600_000;
  const restartsLastDay = usage
    ? usage.restarts.filter((item) => Date.parse(item.at) >= dayAgo).length
    : null;

  const summaryParts: string[] = [];
  if (totalBytes !== null) {
    summaryParts.push(
      `in use by ${liveLocalAgents.length} ${liveLocalAgents.length === 1 ? "agent" : "agents"}.`,
    );
  } else {
    summaryParts.push(
      liveLocalAgents.length === 0
        ? "No agents running."
        : `${liveLocalAgents.length} ${liveLocalAgents.length === 1 ? "agent" : "agents"} running.`,
    );
  }
  if (machineTotalGbLabel) {
    summaryParts.push(`The computer has ${machineTotalGbLabel}.`);
  }
  if (restartsLastDay !== null) {
    summaryParts.push(
      restartsLastDay === 0
        ? "No restarts since yesterday."
        : restartsLastDay === 1
          ? "One restart since yesterday."
          : `${restartsLastDay} restarts since yesterday.`,
    );
  }

  const overrides: NexusRamOverrideRow[] = [];
  if (settings) {
    for (const [harnessKey, override] of Object.entries(settings.harnesses)) {
      if (!override.memoryHigh && !override.memoryMax) continue;
      const high = override.memoryHigh
        ? formatGbValue(parseGbNumber(override.memoryHigh, DEFAULT_AGENT_MEMORY_HIGH))
        : formatGbValue(savedHighGb);
      const max = override.memoryMax
        ? formatGbValue(parseGbNumber(override.memoryMax, DEFAULT_AGENT_MEMORY_MAX))
        : formatGbValue(savedMaxGb);
      overrides.push({
        kind: "harness",
        id: harnessKey,
        label: harnessDisplayName(harnessKey),
        limitsText: `${high} and ${max}`,
        harnessKind: harnessKey,
      });
    }
    const memberByAgentId = new Map<string, NexusMember>();
    for (const member of localAgents) {
      if (member.agentId) memberByAgentId.set(member.agentId, member);
    }
    for (const [agentId, override] of Object.entries(settings.agents)) {
      if (!override.memoryHigh && !override.memoryMax) continue;
      const member = memberByAgentId.get(agentId);
      const high = override.memoryHigh
        ? formatGbValue(parseGbNumber(override.memoryHigh, DEFAULT_AGENT_MEMORY_HIGH))
        : formatGbValue(savedHighGb);
      const max = override.memoryMax
        ? formatGbValue(parseGbNumber(override.memoryMax, DEFAULT_AGENT_MEMORY_MAX))
        : formatGbValue(savedMaxGb);
      overrides.push({
        kind: "agent",
        id: agentId,
        label: humanAgentName(member?.name, agentId),
        limitsText: `${high} and ${max}`,
        ...(member ? { member } : {}),
      });
    }
  }

  const memberById = new Map<string, NexusMember>();
  for (const member of localAgents) {
    if (member.agentId) memberById.set(member.agentId, member);
  }
  const sortedConsumers = (usage?.agents ?? [])
    .filter(
      (row): row is typeof row & { currentBytes: number } =>
        typeof row.currentBytes === "number" &&
        Number.isFinite(row.currentBytes) &&
        row.currentBytes > 0,
    )
    .slice()
    .sort((a, b) => b.currentBytes - a.currentBytes)
    .slice(0, 5);
  const topBytes = sortedConsumers[0]?.currentBytes ?? 0;
  const topConsumers: NexusRamConsumerRow[] = sortedConsumers.map((row) => {
    const member = memberById.get(row.agentId) ?? null;
    const bytes = row.currentBytes;
    return {
      agentId: row.agentId,
      name: humanAgentName(member?.name ?? row.name, row.agentId),
      bytes,
      gbLabel: formatBytesAsGb(bytes) ?? "0 MB",
      barPercent: topBytes > 0 ? Math.max(4, Math.round((bytes / topBytes) * 100)) : 0,
      member,
    };
  });

  const ram: NexusRamViewModel = {
    available: usage !== null || settings !== null,
    loading: input.ram.status === "loading" || input.ram.status === "idle",
    totalBytes,
    totalGbLabel,
    localAgentCount: liveLocalAgents.length,
    machineTotalGbLabel,
    restartsLastDay,
    summarySentence: summaryParts.join(" "),
    historyValues: (usage?.machine.history ?? [])
      .map((point) => point.bytes)
      .filter((value) => Number.isFinite(value) && value >= 0),
    limitsAvailable: settings !== null,
    savedHighGb,
    savedMaxGb,
    draftHighGb,
    draftMaxGb,
    limitsDirty,
    limitsError,
    overrides,
    topConsumers,
    observedAt: input.ram.observedAt,
  };

  // Connection section
  const currentAddress = input.gatewayUrl?.trim() || null;
  const targetAddress =
    input.connectionMode === "auto"
      ? (currentAddress ?? "")
      : input.addressDraft.trim();
  const probeFeedback = formatProbeFeedback(input.connection.probe);
  const connection: NexusConnectionViewModel = {
    connected: running,
    connecting: input.connecting && !running,
    local: isLocalGatewayAddress(currentAddress),
    currentAddress,
    mode: input.connectionMode,
    draftAddress: input.addressDraft,
    targetAddress,
    canTest: Boolean(targetAddress) && input.connection.probe.kind !== "testing",
    canSave:
      input.connectionTouched &&
      (input.connectionMode === "auto" || Boolean(input.addressDraft.trim())),
    dirty: input.connectionTouched,
    testing: input.connection.probe.kind === "testing",
    probeText: probeFeedback.text,
    probeTone: probeFeedback.tone,
    webConsoleSupported: input.system.capabilities.webConsole,
    webConsoleEnabled: input.system.webConsoleEnabled === true,
    webConsoleUrl: input.system.webConsoleUrl,
  };

  // Plugins section (read-only: Managed by Lens vs Others).
  // While `pluginsList` is false, Lens does not know whether Accounts,
  // Identities, or Lens run or which version they have — report only their
  // purpose and "Managed by Lens", with no version, running status, or dot.
  const liveByKey = new Map<string, NexusInstalledPluginFact>();
  for (const item of input.system.plugins) {
    liveByKey.set(item.id.trim().toLowerCase(), item);
    liveByKey.set(item.name.trim().toLowerCase(), item);
  }
  const liveInventorySupported = input.system.capabilities.pluginsList;
  const managedByLens: NexusPluginRowModel[] = LENS_MANAGED_NEXUS_PLUGINS.map(
    (spec) => {
      if (!liveInventorySupported) {
        return {
          id: spec.id,
          name: spec.name,
          icon: spec.icon,
          version: null,
          description: spec.description,
          running: false,
          stateLabel: "Managed by Lens",
          error: null,
          managedByLens: true,
          capabilities: spec.capabilities,
        };
      }
      const live =
        liveByKey.get(spec.id.toLowerCase()) ??
        liveByKey.get(spec.name.toLowerCase());
      if (live) {
        return {
          id: spec.id,
          name: spec.name,
          icon: spec.icon,
          version: live.version,
          description: live.description || spec.description,
          running: live.running,
          stateLabel: live.running ? "Runs" : "Does not run",
          error: live.error,
          managedByLens: true,
          capabilities: live.capabilities.length
            ? live.capabilities
            : spec.capabilities,
        };
      }
      return {
        id: spec.id,
        name: spec.name,
        icon: spec.icon,
        version: null,
        description: spec.description,
        running: false,
        stateLabel: "Managed by Lens",
        error: null,
        managedByLens: true,
        capabilities: spec.capabilities,
      };
    },
  );
  const others: NexusPluginRowModel[] = liveInventorySupported
    ? input.system.plugins
        .filter((item) => !isLensManagedNexusPlugin(item))
        .map((item) => ({
          id: item.id,
          name: item.name,
          icon: "puzzle",
          version: item.version,
          description: item.description,
          running: item.running,
          stateLabel: item.running ? "Runs" : "Does not run",
          error: item.error,
          managedByLens: false,
          capabilities: item.capabilities,
        }))
    : [];

  const plugins: NexusPluginsViewModel = {
    managedByLens,
    others,
    liveInventorySupported,
    hasAttentionDot: [...managedByLens, ...others].some(
      (item) => Boolean(item.error),
    ),
  };

  // Records section
  const warnings = input.system.logWarningsToday;
  const logSubtitle =
    typeof warnings === "number"
      ? `What Nexus and its plugins did, with search. ${
          warnings === 0
            ? "No warnings today."
            : warnings === 1
              ? "1 warning today."
              : `${warnings} warnings today.`
        }`
      : "What Nexus and its plugins did, with search.";
  const retentionDays = input.system.logRetentionDays;
  const records: NexusRecordsViewModel = {
    logsSupported: input.system.capabilities.logs,
    logSubtitle,
    retentionLabel:
      typeof retentionDays === "number" && retentionDays > 0
        ? `${retentionDays} ${retentionDays === 1 ? "day" : "days"}`
        : "Not reported",
    reportBundleSupported: input.system.capabilities.reportBundle,
    recordingsPath: input.system.recordingsPath ?? null,
    recordingsConfigured: input.system.recordingsConfigured === true,
    recordingsDefaultPath: input.system.recordingsDefaultPath ?? null,
    recordingsExists: input.system.recordingsExists === true,
    recordingsError: input.system.recordingsError ?? null,
    recordingsSizeLabel: formatBytesAsGb(input.system.recordingsBytes),
    recordingsFolderSupported: input.system.capabilities.recordingsFolder,
    searchIndexSizeLabel: formatBytesAsGb(input.system.searchIndexBytes),
    rebuildSearchIndexSupported: input.system.capabilities.rebuildSearchIndex,
  };

  const hasAnyRecords =
    records.logsSupported ||
    records.reportBundleSupported ||
    records.recordingsFolderSupported ||
    records.rebuildSearchIndexSupported;
  const visibleTabs = NEXUS_SETTINGS_TABS.filter(
    (item) => item.id !== "records" || hasAnyRecords,
  );

  return {
    running,
    capabilities: input.system.capabilities,
    visibleTabs,
    general,
    ram,
    connection,
    plugins,
    records,
    tabAttention: {
      general: general.hasAttentionDot,
      ram: false,
      connection: false,
      plugins: plugins.hasAttentionDot,
      records: Boolean(records.recordingsError),
    },
  };
}
