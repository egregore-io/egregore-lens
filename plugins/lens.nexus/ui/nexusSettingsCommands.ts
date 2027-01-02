/**
 * Separated side-effect commands for Settings > Nexus.
 *
 * Kept strictly apart from facts/stores so nothing in store state holds a
 * function and every user mutation flows through one auditable command layer.
 */

import { openSettingsLink } from "@/ui/features/app-pages/settings/settingsLinks";
import { openPluginAccessArea } from "@/ui/features/app-pages/plugin-access/pluginAccessStore";
import {
  getAgentRamStore,
  saveAgentRamSettingsCommand,
} from "./agentRamStore";
import {
  fromGbField,
  validateMemoryLimitPair,
  type AgentMemorySettingsResponse,
} from "./memorySettingsApi";
import type { NexusMember } from "./model";
import { getNexusConnectionStore } from "./nexusConnectionStore";
import { getNexusSystemStore } from "./nexusSystemStore";
import { openAgentPage } from "./components/NexusDirectory";
import type { NexusUi } from "./runtime";

export const NEXUS_SETTINGS_PAGE_ID = "plugin:lens.nexus:settings";
export const NEXUS_PROVIDERS_SETTINGS_PAGE_ID = "plugin:lens.nexus:providers";
export const NEXUS_MACHINES_SETTINGS_PAGE_ID = "plugin:lens.nexus:machines-devices";

export type ProviderSettingsIntent = Readonly<{
  initialAccountId?: string | null;
  addAccountRequest?: string;
  reSignInRequest?: Readonly<{
    key: string;
    accountId: string;
    harness: string;
  }>;
}>;

let pendingProviderIntent: ProviderSettingsIntent | null = null;

export function setPendingProviderSettingsIntent(
  intent: ProviderSettingsIntent | null,
): void {
  pendingProviderIntent = intent;
}

export function consumePendingProviderSettingsIntent(): ProviderSettingsIntent | null {
  const current = pendingProviderIntent;
  pendingProviderIntent = null;
  return current;
}

export type MachinesSettingsIntent = Readonly<{
  node: string;
}>;

let pendingMachinesIntent: MachinesSettingsIntent | null = null;
const machinesIntentListeners = new Set<() => void>();

export function setPendingMachinesSettingsIntent(
  intent: MachinesSettingsIntent | null,
): void {
  const node = intent?.node?.trim() ?? "";
  pendingMachinesIntent = node ? { node } : null;
  if (pendingMachinesIntent) {
    for (const listener of machinesIntentListeners) listener();
  }
}

export function consumePendingMachinesSettingsIntent(): MachinesSettingsIntent | null {
  const current = pendingMachinesIntent;
  pendingMachinesIntent = null;
  return current;
}

export function subscribePendingMachinesSettingsIntent(
  listener: () => void,
): () => void {
  machinesIntentListeners.add(listener);
  return () => {
    machinesIntentListeners.delete(listener);
  };
}

/**
 * Saves ONLY the global RAM limits after reading the latest memory settings
 * fresh through `AgentRamStore` so concurrent harness or per-agent edits made
 * elsewhere are never overwritten.
 */
export async function saveNexusGlobalRamLimitsCommand(
  ui: NexusUi,
  currentSettings: AgentMemorySettingsResponse,
  limitsGb: readonly [number, number],
): Promise<void> {
  const high = fromGbField(String(limitsGb[0]), "G");
  const max = fromGbField(String(limitsGb[1]), "G");
  const checked = validateMemoryLimitPair(high, max);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  const fresh = await getAgentRamStore(ui).readFreshSettings();
  const latest = fresh ?? currentSettings;
  await saveAgentRamSettingsCommand(ui, {
    global: {
      memoryHigh: checked.memoryHigh,
      memoryMax: checked.memoryMax,
    },
    harnesses: latest.harnesses,
    agents: latest.agents,
  });
}

export async function testNexusGatewayConnectionCommand(
  ui: NexusUi,
  targetUrl: string,
): Promise<void> {
  const current = ui.store.getSnapshot().status?.gatewayUrl ?? null;
  await getNexusConnectionStore(ui).runProbe(targetUrl, current);
}

export async function saveNexusGatewayAddressCommand(
  ui: NexusUi,
  mode: "auto" | "custom",
  address: string,
): Promise<void> {
  const nextUrl = mode === "auto" ? null : address.trim();
  if (mode === "custom" && !nextUrl) {
    throw new Error("Enter the Gateway address first.");
  }
  await getNexusConnectionStore(ui).saveGatewayUrl(nextUrl);
}

export function openProviderManagementSettingsCommand(ui: NexusUi): void {
  if (openSettingsLink({ pageId: NEXUS_PROVIDERS_SETTINGS_PAGE_ID })) return;
  ui.ctx.nav.openSurface(
    "nexus",
    { view: "manager", section: "accounts" },
    { title: "Provider Management" },
  );
}

export function openMachinesAndDevicesSettingsCommand(ui: NexusUi): void {
  if (openSettingsLink({ pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID })) return;
  ui.ctx.nav.openSurface(
    "nexus",
    { view: "devices" },
    { title: "Machines and Devices" },
  );
}

export type MachineSettingsNavUi = Readonly<{
  ctx?: Readonly<{
    nav?: Readonly<{
      openSurface?: (
        surfaceId: string,
        params?: Record<string, unknown>,
        options?: { title?: string },
      ) => unknown;
    }>;
  }>;
}>;

export function openMachineInSettingsCommand(
  ui: MachineSettingsNavUi | null | undefined,
  node: string | null | undefined,
): void {
  const trimmed = node?.trim() ?? "";
  if (trimmed) {
    setPendingMachinesSettingsIntent({ node: trimmed });
  }
  if (openSettingsLink({ pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID })) return;
  ui?.ctx?.nav?.openSurface?.(
    "nexus",
    trimmed ? { view: "links", node: trimmed } : { view: "links" },
    { title: "Machines and Devices" },
  );
}

export function openAgentsFromNexusSettingsCommand(ui: NexusUi): void {
  ui.ctx.nav.openSurface("nexus-agents", {}, { title: "Agents" });
}

export function openHarnessFromNexusSettingsCommand(
  ui: NexusUi,
  harness: string,
): void {
  ui.ctx.nav.openSurface(
    "nexus",
    { view: "harness-status", harness },
    { title: "Harness" },
  );
}

export type McpAccessSettingsIntent = Readonly<{
  agentId?: string;
  tab?: "global" | "by-agent" | "by-tool" | "history";
  provider?: string;
  gatewayUrl?: string;
  requestKey?: number;
}>;

let pendingMcpAccessIntent: McpAccessSettingsIntent | null = null;
let mcpAccessIntentSeq = 0;
const mcpAccessIntentListeners = new Set<() => void>();

export function setPendingMcpAccessIntent(
  intent: McpAccessSettingsIntent | null,
): void {
  pendingMcpAccessIntent = intent
    ? { ...intent, requestKey: ++mcpAccessIntentSeq }
    : null;
  if (pendingMcpAccessIntent) {
    for (const listener of mcpAccessIntentListeners) listener();
  }
}

export function consumePendingMcpAccessIntent(): McpAccessSettingsIntent | null {
  const current = pendingMcpAccessIntent;
  pendingMcpAccessIntent = null;
  return current;
}

export function subscribePendingMcpAccessIntent(listener: () => void): () => void {
  mcpAccessIntentListeners.add(listener);
  return () => {
    mcpAccessIntentListeners.delete(listener);
  };
}

export function openMcpAccessSettings(
  ui: NexusUi,
  intent: McpAccessSettingsIntent = {},
): void {
  setPendingMcpAccessIntent(intent);
  if (
    openSettingsLink({
      pageId: NEXUS_SETTINGS_PAGE_ID,
      section: "mcp-access",
    })
  ) {
    return;
  }
  ui.ctx.nav.openSurface(
    "nexus",
    {
      view: "mcp-access",
      ...(intent.agentId ? { agentId: intent.agentId } : {}),
      ...(intent.tab ? { tab: intent.tab } : {}),
      ...(intent.provider ? { provider: intent.provider } : {}),
      ...(intent.gatewayUrl ? { gatewayUrl: intent.gatewayUrl } : {}),
    },
    { title: "Nexus" },
  );
}

export function openAgentRamFromNexusSettingsCommand(
  ui: NexusUi,
  member: NexusMember,
): void {
  const gatewayUrl = ui.store.getSnapshot().status?.gatewayUrl;
  if (!gatewayUrl || !member.agentId) {
    openAgentPage(ui, "agent-memory", member);
    return;
  }
  ui.ctx.nav.openSurface(
    "nexus",
    {
      view: "profile",
      tab: "ram",
      gatewayUrl,
      agentId: member.agentId,
      sessionId: member.sessionId,
      ...(member.node ? { node: member.node } : {}),
    },
    { title: "Nexus" },
  );
}

export function openLensPluginsFromNexusSettingsCommand(): void {
  openPluginAccessArea();
  openSettingsLink({ pageId: "plugins" });
}

export async function restartNexusDaemonCommand(ui: NexusUi): Promise<void> {
  const port = getNexusSystemStore(ui).getPort();
  if (!port.restartDaemon) {
    throw new Error("Restarting Nexus from Lens is not available on this version yet.");
  }
  await port.restartDaemon();
  await ui.store.refresh();
}

export async function stopNexusDaemonCommand(ui: NexusUi): Promise<void> {
  const port = getNexusSystemStore(ui).getPort();
  if (!port.stopDaemon) {
    throw new Error("Stopping Nexus from Lens is not available on this version yet.");
  }
  await port.stopDaemon();
  await ui.store.refresh();
}

export async function startNexusDaemonCommand(ui: NexusUi): Promise<void> {
  const port = getNexusSystemStore(ui).getPort();
  if (!port.startDaemon) {
    throw new Error("Starting Nexus from Lens is not available on this version yet.");
  }
  await port.startDaemon();
  await ui.store.refresh();
}

export async function runNexusCheckupCommand(ui: NexusUi): Promise<void> {
  await getNexusSystemStore(ui).runCheckup();
}

export async function retryUndeliveredMessageCommand(
  ui: NexusUi,
  id: string,
): Promise<void> {
  await getNexusSystemStore(ui).retryUndelivered(id);
}

export async function dismissUndeliveredMessageCommand(
  ui: NexusUi,
  id: string,
): Promise<void> {
  await getNexusSystemStore(ui).dismissUndelivered(id);
}

export async function rebuildNexusSearchIndexCommand(ui: NexusUi): Promise<void> {
  const port = getNexusSystemStore(ui).getPort();
  if (!port.rebuildSearchIndex) {
    throw new Error("Rebuilding chat search index is not available on this Nexus yet.");
  }
  await port.rebuildSearchIndex();
}

export async function openNexusLogCommand(ui: NexusUi): Promise<void> {
  const port = getNexusSystemStore(ui).getPort();
  if (port.openLog) {
    await port.openLog();
    return;
  }
  ui.ctx.nav.openSurface("logs", {}, { title: "Logs" });
}

export async function openNexusRecordingsFolderCommand(
  ui: NexusUi,
  folderPath: string,
): Promise<void> {
  const port = getNexusSystemStore(ui).getPort();
  if (!port.openRecordingsFolder) {
    throw new Error("Opening the recording folder is not available on this platform.");
  }
  await port.openRecordingsFolder(folderPath);
}

export async function saveNexusRecordingRootCommand(
  ui: NexusUi,
  root: string | null,
): Promise<void> {
  await getNexusSystemStore(ui).setRecordingRoot(root);
}
