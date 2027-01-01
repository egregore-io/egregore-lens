// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HarnessPageDeco } from "./HarnessPageDeco";
import {
  AgentAccountStore,
  setAgentAccountStoreForTest,
} from "./agentAccountStore";
import {
  AgentActivityStore,
  setAgentActivityStoreForTest,
} from "./agentActivityStore";
import { AgentRamStore, setAgentRamStoreForTest } from "./agentRamStore";
import {
  HarnessInventoryStore,
  setHarnessInventoryStoreForTest,
} from "./harnessInventoryStore";
import type { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";

const cleanupUis = new Set<NexusUi>();

function makeUi(options: {
  installed?: boolean;
  onSaveRam?: (payload: unknown) => Promise<void>;
} = {}) {
  const openSurface = vi.fn();
  const openConversation = vi.fn();
  const snapshot: NexusSnapshot = {
    status: { connected: true, gatewayUrl: "http://127.0.0.1:4100", me: "operator" },
    members: [
      {
        agentId: "a_harbor",
        name: "Harbor",
        agent: "claude",
        presence: "busy",
        currentWork: "Checking queue",
        role: "Builder",
        sessionId: "s_1",
      },
    ],
    runtimes: [
      {
        agentId: "a_harbor",
        name: "Harbor",
        agent: "claude",
        sessionId: "s_1",
        transport: "headed",
        startedAt: "2026-12-26T08:00:00Z",
      },
    ],
    threads: [],
    avatars: new Map(),
    loading: false,
    gatewayOffline: false,
    sourceEpoch: 1,
  } as unknown as NexusSnapshot;

  const invoke = vi.fn(async (command: string, args?: unknown) => {
    if (command === "agent_memory_settings_save") {
      await options.onSaveRam?.(args);
      return { ok: true };
    }
    return {};
  });

  const ui = {
    openConversation,
    ctx: {
      backend: { invoke },
      nav: { openSurface },
    },
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: vi.fn(),
    },
  } as unknown as NexusUi;

  setHarnessInventoryStoreForTest(
    ui,
    new HarnessInventoryStore({
      readAvailability: async () => ({
        harnesses: [
          {
            kind: "claude",
            installed: options.installed ?? true,
            signedInState: "signed_in",
            version: "2.1.357",
            launchable: { headed: true, headless: true },
          },
          {
            kind: "codex",
            installed: true,
            signedInState: "signed_in",
            version: "0.180.0",
            launchable: { headed: true, headless: true },
          },
        ],
      }),
      readModels: async () => ({
        kind: "claude",
        status: "ok",
        refreshing: false,
        models: [
          {
            id: "claude-opus-4-6",
            name: "Opus 4.6",
            free: false,
            requiresSignIn: true,
            efforts: ["low", "medium", "high"],
          },
          {
            id: "claude-sonnet-4-6",
            name: "Sonnet 4.6",
            free: false,
            requiresSignIn: true,
            efforts: ["low", "medium", "high"],
          },
        ],
        defaultModelId: "claude-opus-4-6",
        suggestedModelId: "claude-opus-4-6",
        defaultEffort: "High",
      }),
      subscribeInvalidation: () => () => {},
    }),
  );

  setAgentRamStoreForTest(
    ui,
    new AgentRamStore({
      readRam: async () => ({
        usage: {
          available: true,
          machine: {
            currentBytes: 2_147_483_648,
            peakBytes: 3_221_225_472,
            limitBytes: null,
            history: [],
          },
          agents: [
            {
              agentId: "a_harbor",
              name: "Harbor",
              state: "busy",
              currentBytes: 2_147_483_648,
              peakBytes: 3_221_225_472,
              limitBytes: null,
            },
          ],
          restarts: [],
        },
        settings: {
          defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
          global: { memoryHigh: "6G", memoryMax: "8G" },
          harnesses: {},
          agents: {},
          applyPolicy: "next_natural_restart",
        },
      }),
      saveSettings: async (update) => {
        await options.onSaveRam?.(update);
        return {
          defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
          global: update.global,
          harnesses: update.harnesses,
          agents: update.agents,
          applyPolicy: "next_natural_restart",
        };
      },
      subscribeInvalidation: () => () => {},
    }),
  );

  setAgentAccountStoreForTest(
    ui,
    new AgentAccountStore({
      readAccounts: async () => ({
        providerAvailable: true,
        accounts: [
          {
            id: "acc_1",
            harness: "claude",
            label: "Personal",
            email: "team@example.com",
            status: "active",
            attachedIdentities: ["a_harbor"],
            usage: {
              windows: [{ label: "Weekly", remainingPercent: 62 }],
            },
          },
        ] as never,
      }),
      subscribeInvalidation: () => () => {},
    }),
  );

  setAgentActivityStoreForTest(
    ui,
    new AgentActivityStore({
      readActivity: async () => ({
        available: true,
        points: Array.from({ length: 42 }, (_, idx) => ({
          hour: idx,
          count: idx % 6 === 0 ? 3 : 1,
        })) as never,
      }),
      subscribeInvalidation: () => () => {},
    }),
  );

  cleanupUis.add(ui);
  return { ui, invoke, openSurface, openConversation };
}

beforeEach(() => {
  cleanupUis.clear();
});

afterEach(() => {
  cleanup();
  for (const ui of cleanupUis) {
    setHarnessInventoryStoreForTest(ui, null);
    setAgentRamStoreForTest(ui, null);
    setAgentAccountStoreForTest(ui, null);
    setAgentActivityStoreForTest(ui, null);
  }
  cleanupUis.clear();
  vi.restoreAllMocks();
});

describe("HarnessPageDeco", () => {
  it("renders portrait, bottom harness switcher, 42h activity, sections, and saves own RAM limits", async () => {
    const saved: unknown[] = [];
    const { ui, openConversation } = makeUi({
      onSaveRam: async (payload) => {
        saved.push(payload);
      },
    });

    render(<HarnessPageDeco ui={ui} harness="claude" />);

    expect(screen.getByTestId("nexus-harness-status")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Claude Code" })).toBeTruthy();
    expect(screen.getByTestId("harness-switch-codex")).toBeTruthy();

    // Open RAM section and toggle own limits
    fireEvent.click(screen.getByTestId("harness-sec-ram"));
    await screen.findByTestId("harness-detail-ram");
    const ownSwitch = screen.getByRole("switch", {
      name: "Own limits for Claude Code",
    });
    fireEvent.click(ownSwitch);

    await waitFor(() => expect(saved).toHaveLength(1));
    await screen.findByText(/Saved\. Counts from the next start/i);

    // Open Capabilities section
    fireEvent.click(screen.getByTestId("harness-sec-can"));
    expect(screen.getByTestId("harness-detail-can")).toBeTruthy();

    // Open Agents section and click Harbor
    fireEvent.click(screen.getByTestId("harness-sec-agents"));
    const agentsDetail = await screen.findByTestId("harness-detail-agents");
    const harborBtn = await within(agentsDetail).findByRole("button", { name: /Harbor/i });
    fireEvent.click(harborBtn);
    expect(openConversation).toHaveBeenCalledWith("session", "Harbor", expect.objectContaining({ agentId: "a_harbor" }));

    // Escape closes open detail pane unless already prevented
    const prevented = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    prevented.preventDefault();
    window.dispatchEvent(prevented);
    expect(screen.getByTestId("harness-detail-pane")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("harness-detail-pane")).toBeNull();
  });

  it("renders clean not-installed state when harness is absent", async () => {
    const { ui } = makeUi({ installed: false });
    render(<HarnessPageDeco ui={ui} harness="claude" />);

    await screen.findByTestId("harness-not-installed");
    expect(screen.getByText(/is not on this computer yet/i)).toBeTruthy();
  });
});
