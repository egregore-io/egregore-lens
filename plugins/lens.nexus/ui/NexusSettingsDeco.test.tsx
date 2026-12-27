// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NexusSettingsDeco } from "./NexusSettingsDeco";
import { AgentRamStore, setAgentRamStoreForTest } from "./agentRamStore";
import { AgentAccountStore, setAgentAccountStoreForTest } from "./agentAccountStore";
import { NexusConnectionStore, setNexusConnectionStoreForTest } from "./nexusConnectionStore";
import {
  EMPTY_NEXUS_SYSTEM_DATA,
  NexusSystemStore,
  setNexusSystemStoreForTest,
} from "./nexusSystemStore";
import type { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";

vi.mock("@/ui/design/primitives/display/LineFigure", () => ({
  LineFigure: ({ className, label }: { className?: string; label?: string }) => (
    <div className={className} aria-label={label} data-testid="line-figure" />
  ),
}));

vi.mock("./components/Wizard", () => ({
  Wizard: ({ onDismiss }: { onDismiss: () => void }) => (
    <div data-testid="standalone-signin-wizard">
      <button type="button" onClick={onDismiss}>
        Close sign-in
      </button>
    </div>
  ),
}));

function makeMockUi(overrides: Partial<NexusSnapshot> = {}) {
  const snap: NexusSnapshot = {
    loading: false,
    gatewayOffline: false,
    status: {
      connected: true,
      gatewayUrl: "http://127.0.0.1:4100",
      writeAuthenticated: true,
    } as NexusSnapshot["status"],
    members: [
      {
        name: "Builder",
        kind: "agent",
        agent: "claude",
        agentId: "ag-1",
        sessionId: "sess-1",
        presence: "busy",
      },
      {
        name: "Reviewer",
        kind: "agent",
        agent: "codex",
        agentId: "ag-2",
        sessionId: "sess-2",
        presence: "online",
      },
    ],
    runtimes: [],
    threads: [],
    avatars: new Map(),
    sourceEpoch: 1,
    ...overrides,
  } as NexusSnapshot;

  const openSurface = vi.fn();
  const ui = {
    store: {
      getSnapshot: () => snap,
      subscribe: () => () => {},
      refresh: vi.fn(async () => {}),
      noteAuthorityChange: vi.fn(),
    },
    ctx: {
      backend: { invoke: vi.fn(async () => null) },
      nav: { openSurface },
    },
  } as unknown as NexusUi;

  return { ui, openSurface };
}

describe("NexusSettingsDeco", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    cleanup();
    while (cleanups.length) cleanups.pop()?.();
  });

  function installStores(ui: NexusUi) {
    setAgentRamStoreForTest(
      ui,
      new AgentRamStore({
        readRam: async () => ({
          usage: {
            available: true,
            machine: {
              currentBytes: 4 * 1024 * 1024 * 1024,
              peakBytes: 6 * 1024 * 1024 * 1024,
              limitBytes: null,
              history: [],
            },
            agents: [
              {
                agentId: "ag-1",
                name: "Builder",
                state: "busy",
                currentBytes: 2.5 * 1024 * 1024 * 1024,
                peakBytes: 3 * 1024 * 1024 * 1024,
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
        saveSettings: async (update) => ({
          defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
          global: update.global,
          harnesses: update.harnesses,
          agents: update.agents,
          applyPolicy: "next_natural_restart",
        }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentAccountStoreForTest(
      ui,
      new AgentAccountStore({
        readAccounts: async () => ({ providerAvailable: true, accounts: [] }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setNexusConnectionStoreForTest(
      ui,
      new NexusConnectionStore({
        readLocalMetadata: async () => ({
          localNode: "workstation",
          localNexusVersion: "0.3.3",
        }),
        probeGateway: async () => ({
          reachable: true,
          latencyMs: 4,
          name: "workstation",
          status: "ok",
          error: null,
        }),
        saveGatewayUrl: async () => {},
        subscribeInvalidation: () => () => {},
      }),
    );
    setNexusSystemStoreForTest(
      ui,
      new NexusSystemStore({
        readSystemState: async () => EMPTY_NEXUS_SYSTEM_DATA,
        subscribeInvalidation: () => () => {},
      }),
    );
    cleanups.push(() => {
      setAgentRamStoreForTest(ui, null);
      setAgentAccountStoreForTest(ui, null);
      setNexusConnectionStoreForTest(ui, null);
      setNexusSystemStoreForTest(ui, null);
    });
  }

  it("renders General, RAM, Connection, and honest Plugins tabs while omitting unsupported Records and check-up", async () => {
    const { ui } = makeMockUi();
    installStores(ui);

    await act(async () => {
      render(<NexusSettingsDeco ui={ui} />);
      await Promise.resolve();
    });

    // Records tab is omitted when all records capabilities are false
    expect(screen.getByRole("tab", { name: "General" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "RAM" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Connection" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Plugins" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Records" })).toBeNull();

    // Check-up and daemon buttons are omitted when unsupported
    expect(screen.queryByText("Check-up")).toBeNull();
    expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
    expect(screen.getByText("Nexus is running")).toBeTruthy();

    // Switch to RAM tab
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: "RAM" }));
    });
    expect(screen.getByText("4 GB")).toBeTruthy();
    expect(screen.getByText("Slow down at")).toBeTruthy();

    // Switch to Connection tab and open standalone Sign-in wizard
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: "Connection" }));
    });
    expect(screen.getByText("Find Nexus")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    });
    expect(screen.getByTestId("standalone-signin-wizard")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close sign-in" }));
    });
    expect(screen.queryByTestId("standalone-signin-wizard")).toBeNull();

    // Switch to Plugins tab: Managed by Lens rows show no version, running state, dot, or sheet
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: "Plugins" }));
    });
    expect(screen.getByText("Accounts")).toBeTruthy();
    expect(screen.getByText("Identities")).toBeTruthy();
    expect(screen.getByText("Lens")).toBeTruthy();
    expect(screen.getAllByText("Managed by Lens").length).toBeGreaterThanOrEqual(4);
    expect(screen.queryByText("Running")).toBeNull();
    expect(screen.queryByTestId("nexus-settings-plugin-sheet")).toBeNull();
  });
});
