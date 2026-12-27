import { describe, expect, it } from "vitest";
import type { AgentAccountStoreSnapshot } from "./agentAccountStore";
import type { AgentActivityEntrySnapshot } from "./agentActivityStore";
import type { AgentRamStoreSnapshot } from "./agentRamStore";
import type {
  HarnessAvailabilitySnapshot,
  HarnessModelsEntrySnapshot,
} from "./harnessInventoryStore";
import {
  HARNESS_SECTION_GROUPS,
  selectHarnessCapabilities,
  selectHarnessPageModel,
} from "./harnessPageModel";
import type { NexusMember, NexusRuntime } from "./model";
import type { NexusSnapshot } from "./store";

function makeSnapshot(over: Partial<NexusSnapshot> = {}): NexusSnapshot {
  const members: NexusMember[] = [
    {
      agentId: "agent-alpha",
      name: "Alpha",
      agent: "claude",
      sessionId: "sess-alpha",
      presence: "busy",
      role: null,
      currentWork: "Refactoring the sidebar",
      project: "Lens",
    },
    {
      agentId: "agent-beta",
      name: "Beta",
      agent: "claude",
      sessionId: "sess-beta",
      presence: "needs_attention",
      role: null,
      currentWork: "Working.",
      project: "Nexus",
    },
    {
      agentId: "agent-gamma",
      name: "Gamma@remote-box",
      agent: "codex",
      sessionId: "sess-gamma",
      presence: "idle",
      role: null,
      currentWork: null,
      remote: true,
      node: "remote-box",
    },
  ];
  const runtimes: NexusRuntime[] = [
    {
      agentId: "agent-alpha",
      runtimeId: "sess-alpha",
      harness: "claude",
      active: true,
      transport: "pty",
    } as NexusRuntime,
    {
      agentId: "agent-beta",
      runtimeId: "sess-beta",
      harness: "claude",
      active: true,
      transport: "headless",
    } as NexusRuntime,
  ];
  return {
    status: { connected: true, gatewayUrl: "http://local-test" } as NexusSnapshot["status"],
    gatewayOffline: false,
    sourceEpoch: 1,
    threads: [],
    members,
    runtimes,
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    ...over,
  };
}

describe("harnessPageModel", () => {
  it("projects 4 section groups, honest availability, combined 42h activity, RAM, accounts, and agents", () => {
    expect(HARNESS_SECTION_GROUPS.map((g) => g.title)).toEqual([
      "How its agents start",
      "What they get from it",
      "The program",
      "On it",
    ]);

    const availability: HarnessAvailabilitySnapshot = {
      status: "ready",
      checkedAtMs: 1000,
      harnesses: [
        {
          kind: "claude",
          installed: true,
          launchable: { headed: true, headless: true },
          signedInState: "signed_in",
          version: null,
        },
        {
          kind: "codex",
          installed: false,
          launchable: { headed: false, headless: false },
          signedInState: "signed_out",
        },
      ],
      observedAt: 2000,
      revision: 1,
    };

    const models: HarnessModelsEntrySnapshot = {
      status: "ready",
      catalog: {
        kind: "claude",
        status: "ok",
        models: [
          {
            id: "claude-opus-4-6",
            label: "Opus 4.6",
            efforts: ["low", "medium", "high"],
            defaultEffort: "high",
            free: false,
          },
        ],
        defaultModel: "claude-opus-4-6",
        suggestedModel: "claude-opus-4-6",
        defaultEffort: "high",
        refreshing: false,
      } as unknown as HarnessModelsEntrySnapshot["catalog"],
      observedAt: 2000,
      revision: 1,
    };

    const ram: AgentRamStoreSnapshot = {
      status: "ready",
      usage: {
        available: true,
        machine: { currentBytes: 5 * 1024 ** 3, peakBytes: 6 * 1024 ** 3, limitBytes: null, history: [] },
        agents: [
          {
            agentId: "agent-alpha",
            name: "Alpha",
            state: "running",
            currentBytes: 2.5 * 1024 ** 3,
            peakBytes: 3 * 1024 ** 3,
            limitBytes: null,
          },
          {
            agentId: "agent-beta",
            name: "Beta",
            state: "running",
            currentBytes: 1.5 * 1024 ** 3,
            peakBytes: 2 * 1024 ** 3,
            limitBytes: null,
          },
        ],
        restarts: [],
      },
      settings: {
        defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
        global: { memoryHigh: "6G", memoryMax: "8G" },
        harnesses: { claude: { memoryHigh: "5G", memoryMax: "7G" } },
        agents: {},
      } as never,
      observedAt: 2500,
      revision: 1,
    };

    const accounts: AgentAccountStoreSnapshot = {
      status: "ready",
      accounts: [
        {
          id: "acc-1",
          harness: "claude",
          label: "Work",
          expectedHandle: "work@example.com",
          status: "active",
          attachedIdentities: [{ agentId: "agent-alpha", name: "Alpha" }],
          usage: { windows: [{ label: "Weekly", weekly: true, percentLeft: 62 }], stale: false },
        } as never,
        {
          id: "acc-2",
          harness: "codex",
          label: "Codex account",
          expectedHandle: null,
          status: "active",
          attachedIdentities: [],
          usage: { windows: [], stale: false },
        } as never,
      ],
      observedAt: 2600,
      revision: 1,
    };

    const activityByAgentId = new Map<string, AgentActivityEntrySnapshot>([
      [
        "agent-alpha",
        {
          status: "ready",
          points: Array.from({ length: 42 }, (_, i) => ({
            start: `2026-01-01T${String(i % 24).padStart(2, "0")}:00:00Z`,
            count: i === 41 ? 5 : 1,
          })),
          observedAt: 2400,
          revision: 1,
        },
      ],
      [
        "agent-beta",
        {
          status: "ready",
          points: Array.from({ length: 42 }, (_, i) => ({
            start: `2026-01-01T${String(i % 24).padStart(2, "0")}:00:00Z`,
            count: i === 41 ? 3 : 0,
          })),
          observedAt: 2300,
          revision: 1,
        },
      ],
    ]);

    const model = selectHarnessPageModel({
      harness: "claude",
      snapshot: makeSnapshot(),
      availability,
      models,
      ram,
      accounts,
      activityByAgentId,
      activeSection: "ram",
      showAllAgents: false,
    });

    expect(model.name).toBe("Claude Code");
    expect(model.installed).toBe(true);
    expect(model.versionLabel).toBeNull();
    expect(model.statusTone).toBe("waiting");
    expect(model.statusLabel).toBe("1 waits for you");
    expect(model.summaryHeadline).toBe("2 agents run on it, 1 waits for you");
    expect(model.activityAvailable).toBe(true);
    expect(model.activityPoints[41]).toBe(8);
    expect(model.activityObservedAt).toBe(2300);

    // RAM totals summed across local Claude agents
    expect(model.ram.usedGb).toBe(4);
    expect(model.ram.biggestGb).toBe(2.5);
    expect(model.ram.hasOwnLimits).toBe(true);
    expect(model.ram.highGb).toBe(5);
    expect(model.ram.maxGb).toBe(7);

    // Accounts filtered strictly to Claude
    expect(model.accounts).toHaveLength(1);
    expect(model.accounts[0]!.label).toBe("Work");
    expect(model.accounts[0]!.limitNote).toBe("62% left");

    // Filler work string "Working." stripped honestly
    const beta = model.visibleAgents.find((a) => a.agentId === "agent-beta")!;
    expect(beta.workLine).toBeNull();
    expect(beta.transportLabel).toBe("No terminal");

    // Uninstalled harness state
    const codex = selectHarnessPageModel({
      harness: "codex",
      snapshot: makeSnapshot(),
      availability,
      models: { status: "idle", catalog: null, observedAt: null, revision: 0 },
      ram,
      accounts,
      activityByAgentId: new Map(),
      activeSection: "start",
      showAllAgents: false,
    });
    expect(codex.installed).toBe(false);
    expect(codex.statusTone).toBe("uninstalled");
    expect(codex.statusLabel).toBe("Not installed");
    expect(codex.summaryHeadline).toBe("Codex is not on this computer yet");
  });

  it("exposes accurate capability rows for Claude vs Hermes", () => {
    const claudeCaps = selectHarnessCapabilities("claude");
    expect(claudeCaps).toHaveLength(4);
    expect(claudeCaps.find((c) => c.id === "steer")?.supported).toBe(true);
    expect(claudeCaps.find((c) => c.id === "compaction-signal")?.supported).toBe(true);

    const hermesCaps = selectHarnessCapabilities("hermes");
    expect(hermesCaps.find((c) => c.id === "steer")?.supported).toBe(false);
    expect(hermesCaps.find((c) => c.id === "compaction-signal")?.supported).toBe(false);
  });
});
