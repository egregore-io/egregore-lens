import { describe, expect, it } from "vitest";
import {
  buildNexusSettingsViewModel,
  formatBytesAsGb,
  formatProbeFeedback,
  isLensManagedNexusPlugin,
  isLocalGatewayAddress,
  normalizeNexusSettingsTab,
  stepRamLimitsPair,
} from "./nexusSettingsModel";
import { EMPTY_NEXUS_SYSTEM_DATA } from "./nexusSystemStore";
import type { AgentRamStoreSnapshot } from "./agentRamStore";
import type { AgentAccountStoreSnapshot } from "./agentAccountStore";
import type { NexusConnectionStoreSnapshot } from "./nexusConnectionStore";
import type { NexusMember } from "./model";

const IDLE_RAM: AgentRamStoreSnapshot = {
  status: "idle",
  usage: null,
  settings: null,
  observedAt: null,
  revision: 0,
};

const IDLE_ACCOUNTS: AgentAccountStoreSnapshot = {
  status: "ready",
  accounts: [],
  observedAt: 1_000,
  revision: 1,
};

const IDLE_CONNECTION: NexusConnectionStoreSnapshot = {
  metadataStatus: "ready",
  localNode: "workstation",
  localNexusVersion: "0.3.3",
  lastKnownLatencyMs: null,
  probe: { kind: "idle" },
  revision: 1,
};

function makeMember(
  name: string,
  agentId: string,
  presence: NexusMember["presence"],
  extra?: Partial<NexusMember>,
): NexusMember {
  return {
    name,
    kind: "agent",
    agent: "claude",
    agentId,
    sessionId: `sess-${agentId}`,
    role: null,
    currentWork: null,
    presence,
    ...extra,
  };
}

describe("nexusSettingsModel", () => {
  it("normalizes Nexus settings tabs including legacy aliases and unknown failure closed", () => {
    expect(normalizeNexusSettingsTab(undefined)).toEqual({
      kind: "tab",
      tab: "general",
    });
    expect(normalizeNexusSettingsTab("memory")).toEqual({
      kind: "tab",
      tab: "ram",
    });
    expect(normalizeNexusSettingsTab("gateway")).toEqual({
      kind: "tab",
      tab: "connection",
    });
    expect(normalizeNexusSettingsTab("plugins")).toEqual({
      kind: "tab",
      tab: "plugins",
    });
    expect(normalizeNexusSettingsTab("records")).toEqual({
      kind: "tab",
      tab: "records",
    });
    expect(normalizeNexusSettingsTab("devices")).toEqual({
      kind: "legacy_devices",
    });
    expect(normalizeNexusSettingsTab("voice")).toEqual({
      kind: "legacy_voice",
    });
    expect(normalizeNexusSettingsTab("not-a-section")).toEqual({
      kind: "unavailable",
    });
  });

  it("identifies local gateway addresses and formats byte sizes cleanly", () => {
    expect(isLocalGatewayAddress("http://127.0.0.1:4100")).toBe(true);
    expect(isLocalGatewayAddress("http://localhost:4100")).toBe(true);
    expect(isLocalGatewayAddress("bridge://local")).toBe(true);
    expect(isLocalGatewayAddress("bridge://other")).toBe(false);
    expect(isLocalGatewayAddress("bridge://local/extra")).toBe(false);
    expect(isLocalGatewayAddress("https://node.example.com")).toBe(false);
    expect(formatBytesAsGb(2 * 1024 * 1024 * 1024)).toBe("2 GB");
    expect(formatBytesAsGb(1.5 * 1024 * 1024 * 1024)).toBe("1.5 GB");
    expect(formatBytesAsGb(24 * 1024 * 1024)).toBe("24 MB");
    expect(formatBytesAsGb(null)).toBeNull();
  });

  it("keeps Slow down at <= Stop at when stepping RAM limits", () => {
    expect(stepRamLimitsPair([6, 8], 0, 0.5)).toEqual([6.5, 8]);
    expect(stepRamLimitsPair([8, 8], 0, 0.5)).toEqual([8.5, 8.5]);
    expect(stepRamLimitsPair([6, 6], 1, -0.5)).toEqual([5.5, 5.5]);
    expect(stepRamLimitsPair([0.5, 1], 0, -1)).toEqual([0.5, 1]);
  });

  it("separates Lens-managed plugins from third-party plugins strictly read-only", () => {
    expect(isLensManagedNexusPlugin({ id: "accounts", name: "Accounts" })).toBe(true);
    expect(isLensManagedNexusPlugin({ id: "identities", name: "Identities" })).toBe(true);
    expect(isLensManagedNexusPlugin({ id: "lens", name: "Lens" })).toBe(true);
    expect(isLensManagedNexusPlugin({ id: "weather", name: "Weather check" })).toBe(false);

    const model = buildNexusSettingsViewModel({
      connected: true,
      connecting: false,
      gatewayOffline: false,
      gatewayUrl: "http://127.0.0.1:4100",
      members: [makeMember("Builder", "ag-1", "busy")],
      runtimes: [],
      ram: IDLE_RAM,
      accounts: IDLE_ACCOUNTS,
      connection: IDLE_CONNECTION,
      system: {
        ...EMPTY_NEXUS_SYSTEM_DATA,
        capabilities: { ...EMPTY_NEXUS_SYSTEM_DATA.capabilities, pluginsList: true },
        plugins: [
          {
            id: "accounts",
            name: "Accounts",
            version: "0.3.3",
            description: "Sign-ins of the harnesses",
            running: true,
            error: null,
            capabilities: ["Reads which accounts there are"],
          },
          {
            id: "weather-check",
            name: "Weather check",
            version: "0.1.0",
            description: "Added outside Lens",
            running: false,
            error: "It did not start: its settings are missing.",
            capabilities: ["Sends messages to agents"],
          },
        ],
      },
      limitsDraft: null,
      connectionMode: "auto",
      addressDraft: "http://127.0.0.1:4100",
      connectionTouched: false,
    });

    expect(model.plugins.managedByLens.map((p) => p.name)).toEqual([
      "Accounts",
      "Identities",
      "Lens",
      "Proxy",
      "Recorder",
      "Tool hub",
      "Gateway",
    ]);
    expect(model.plugins.others.map((p) => p.name)).toEqual(["Weather check"]);
    expect(model.plugins.others[0]?.stateLabel).toBe("Does not run");
    expect(model.plugins.hasAttentionDot).toBe(true);
    expect(model.tabAttention.plugins).toBe(true);
  });

  it("keeps logRetentionDays null, omits Records when unsupported, and reports Managed by Lens rows honestly without pluginsList", () => {
    expect(EMPTY_NEXUS_SYSTEM_DATA.logRetentionDays).toBeNull();

    const model = buildNexusSettingsViewModel({
      connected: true,
      connecting: false,
      gatewayOffline: false,
      gatewayUrl: "http://127.0.0.1:4100",
      members: [makeMember("Builder", "ag-1", "busy")],
      runtimes: [],
      ram: IDLE_RAM,
      accounts: IDLE_ACCOUNTS,
      connection: IDLE_CONNECTION,
      system: EMPTY_NEXUS_SYSTEM_DATA,
      limitsDraft: null,
      connectionMode: "auto",
      addressDraft: "http://127.0.0.1:4100",
      connectionTouched: false,
    });

    expect(model.visibleTabs.map((t) => t.id)).toEqual([
      "general",
      "ram",
      "connection",
      "plugins",
    ]);
    expect(model.plugins.liveInventorySupported).toBe(false);
    expect(model.plugins.managedByLens).toHaveLength(7);
    for (const row of model.plugins.managedByLens) {
      expect(row.version).toBeNull();
      expect(row.running).toBe(false);
      expect(row.stateLabel).toBe("Managed by Lens");
    }
    expect(model.plugins.others).toHaveLength(0);
  });

  it("projects RAM overrides, top consumers, and dirty limit state accurately", () => {
    const now = Date.UTC(2026, 11, 26, 12, 0, 0);
    const localA = makeMember("Alpha", "ag-a", "busy");
    const localB = makeMember("Beta", "ag-b", "online");
    const remoteC = makeMember("Remote", "ag-c", "online", {
      node: "builder",
      remote: true,
    });

    const ram: AgentRamStoreSnapshot = {
      status: "ready",
      observedAt: now,
      revision: 2,
      usage: {
        available: true,
        machine: {
          currentBytes: 5 * 1024 * 1024 * 1024,
          peakBytes: 6 * 1024 * 1024 * 1024,
          limitBytes: null,
          history: [
            { at: new Date(now - 3600_000).toISOString(), bytes: 4 * 1024 * 1024 * 1024 },
            { at: new Date(now).toISOString(), bytes: 5 * 1024 * 1024 * 1024 },
          ],
        },
        agents: [
          {
            agentId: "ag-b",
            name: "Beta",
            state: "idle",
            currentBytes: 1.5 * 1024 * 1024 * 1024,
            peakBytes: 2 * 1024 * 1024 * 1024,
            limitBytes: null,
          },
          {
            agentId: "ag-a",
            name: "Alpha",
            state: "busy",
            currentBytes: 3.5 * 1024 * 1024 * 1024,
            peakBytes: 4 * 1024 * 1024 * 1024,
            limitBytes: null,
          },
        ],
        restarts: [
          {
            at: new Date(now - 2 * 3600_000).toISOString(),
            agentId: "ag-a",
            trigger: "memory",
            reason: "memory",
            actor: null,
          },
        ],
      },
      settings: {
        defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
        global: { memoryHigh: "6G", memoryMax: "8G" },
        harnesses: {
          agy: { memoryHigh: "4G", memoryMax: "6G" },
        },
        agents: {
          "ag-a": { memoryHigh: "7G", memoryMax: "9G" },
        },
        applyPolicy: "next_natural_restart",
      },
    };

    const model = buildNexusSettingsViewModel({
      connected: true,
      connecting: false,
      gatewayOffline: false,
      gatewayUrl: "http://127.0.0.1:4100",
      members: [localA, localB, remoteC],
      runtimes: [],
      ram,
      accounts: IDLE_ACCOUNTS,
      connection: IDLE_CONNECTION,
      system: EMPTY_NEXUS_SYSTEM_DATA,
      limitsDraft: [6.5, 8],
      connectionMode: "auto",
      addressDraft: "http://127.0.0.1:4100",
      connectionTouched: false,
      now,
    });

    expect(model.general.localAgentCount).toBe(2);
    expect(model.general.workingAgentCount).toBe(1);
    expect(model.ram.totalGbLabel).toBe("5 GB");
    expect(model.ram.restartsLastDay).toBe(1);
    expect(model.ram.limitsDirty).toBe(true);
    expect(model.ram.limitsError).toBeNull();
    expect(model.ram.overrides).toHaveLength(2);
    expect(model.ram.overrides[0]?.label).toBe("Antigravity");
    expect(model.ram.overrides[0]?.limitsText).toBe("4 GB and 6 GB");
    expect(model.ram.overrides[1]?.label).toBe("Alpha");
    expect(model.ram.overrides[1]?.limitsText).toBe("7 GB and 9 GB");
    expect(model.ram.topConsumers.map((c) => c.name)).toEqual(["Alpha", "Beta"]);
    expect(model.ram.topConsumers[0]?.barPercent).toBe(100);
  });

  it("formats gateway probe feedback for every state", () => {
    expect(formatProbeFeedback({ kind: "idle" }).tone).toBe("neutral");
    expect(
      formatProbeFeedback({
        kind: "done",
        targetUrl: "http://127.0.0.1:4100",
        probe: { reachable: true, latencyMs: 4.2, name: null, status: "ok", error: null },
      }),
    ).toEqual({
      text: "It works. Nexus answered in 4 ms.",
      tone: "good",
    });
    expect(
      formatProbeFeedback({
        kind: "done",
        targetUrl: "http://127.0.0.1:4100",
        probe: { reachable: false, latencyMs: null, name: null, status: null, error: "refused" },
      }),
    ).toEqual({
      text: "No answer. refused",
      tone: "error",
    });
  });
});
