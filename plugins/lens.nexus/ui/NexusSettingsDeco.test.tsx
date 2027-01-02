// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NexusSettingsDeco } from "./NexusSettingsDeco";
import { DetailSheet } from "./DetailSheet";
import { AgentRamStore, setAgentRamStoreForTest } from "./agentRamStore";
import { AgentAccountStore, setAgentAccountStoreForTest } from "./agentAccountStore";
import { NexusConnectionStore, setNexusConnectionStoreForTest } from "./nexusConnectionStore";
import {
  createLegacyNexusSystemAdapter,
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

  it("renders live plugins, check-up findings, undelivered messages sheet, and Records with nexus.toml recording folder", async () => {
    const { ui } = makeMockUi();
    installStores(ui);

    const retried: string[] = [];
    const dismissed: string[] = [];
    const openedFolders: string[] = [];
    const savedRoots: Array<string | null> = [];
    let openedLog = false;

    setNexusSystemStoreForTest(
      ui,
      new NexusSystemStore({
        readSystemState: async () => ({
          ...EMPTY_NEXUS_SYSTEM_DATA,
          capabilities: {
            ...EMPTY_NEXUS_SYSTEM_DATA.capabilities,
            checkup: true,
            undelivered: true,
            undeliveredActions: true,
            pluginsList: true,
            logs: true,
            recordingsFolder: true,
          },
          plugins: [
            {
              id: "proxy",
              name: "Proxy",
              version: "0.3.9",
              description: "Streams answers live",
              running: true,
              error: null,
              capabilities: ["proxy.stream"],
            },
            {
              id: "weather",
              name: "Weather",
              version: "1.0.0",
              description: "External plugin",
              running: false,
              error: "Missing configuration",
              capabilities: ["weather.read"],
            },
          ],
          undelivered: [
            {
              id: "dlq_1",
              from: "operator",
              to: "helper",
              body: "Check the nightly log",
              reason: "Agent stopped",
              at: 1_798_000_000_000,
            },
          ],
          logWarningsToday: 2,
          logRetentionDays: 3,
          recordingsPath: "/home/user/.nexus/recordings",
          recordingsConfigured: false,
          recordingsDefaultPath: "/home/user/.nexus/recordings",
          recordingsExists: true,
          recordingsBytes: 512 * 1024 * 1024,
          recordingsError: null,
        }),
        runCheckup: async () => [
          {
            id: "plugin:weather",
            title: "Weather plugin is not running",
            detail: "Missing configuration",
            actionLabel: null,
            actionTarget: null,
          },
        ],
        retryUndelivered: async (id) => {
          retried.push(id);
        },
        dismissUndelivered: async (id) => {
          dismissed.push(id);
        },
        openLog: async () => {
          openedLog = true;
        },
        openRecordingsFolder: async (folderPath) => {
          openedFolders.push(folderPath);
        },
        setRecordingRoot: async (root) => {
          savedRoots.push(root);
          return {
            path: root ?? "/home/user/.nexus/recordings",
            configured: Boolean(root),
            defaultPath: "/home/user/.nexus/recordings",
            exists: true,
            bytes: 0,
            error: null,
          };
        },
        subscribeInvalidation: () => () => {},
      }),
    );

    await act(async () => {
      render(<NexusSettingsDeco ui={ui} />);
      await Promise.resolve();
    });

    // General: Check-up renders real findings and Undelivered opens side sheet with Send again / Let it go.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check now" }));
      await Promise.resolve();
    });
    expect(screen.getByText("Weather plugin is not running")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "See 1" }));
    });
    expect(screen.getByTestId("nexus-settings-undelivered-sheet")).toBeTruthy();
    expect(screen.getByText("Check the nightly log")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Requeue" }));
      await Promise.resolve();
    });
    expect(retried).toEqual(["dlq_1"]);
    expect(
      screen.getByTestId("nexus-settings-undelivered-sheet").textContent,
    ).toContain("Requeued for delivery.");
    expect(
      screen.getByTestId("nexus-settings-undelivered-sheet").textContent,
    ).toContain("Nothing waits. Every message has arrived.");
    expect(
      screen.getAllByText("Nothing waits. Every message has arrived.").length,
    ).toBe(2);

    // Close undelivered sheet via Escape
    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(screen.queryByTestId("nexus-settings-undelivered-sheet")).toBeNull();

    // Plugins tab: live inventory shows Managed by Lens + Others and opens detail sheet.
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: /Plugins/i }));
    });
    expect(screen.getByText("Others")).toBeTruthy();
    expect(screen.getByText("Weather")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByText("Weather"));
    });
    expect(screen.getByTestId("nexus-settings-plugin-sheet")).toBeTruthy();
    expect(screen.getByText("weather.read")).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });

    // Records tab: Log opens logs surface, Recordings shows path + opens folder + edits nexus.toml root.
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: /^Records/i }));
    });
    expect(screen.getByText("/home/user/.nexus/recordings")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByText("Open the log"));
      await Promise.resolve();
    });
    expect(openedLog).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open folder" }));
      await Promise.resolve();
    });
    expect(openedFolders).toEqual(["/home/user/.nexus/recordings"]);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Change folder" }));
    });
    const input = screen.getByLabelText(/Recording folder in nexus\.toml/i) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "/srv/nexus-recordings" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(savedRoots).toEqual(["/srv/nexus-recordings"]);
    expect(screen.getByText("/srv/nexus-recordings")).toBeTruthy();
    expect(dismissed).toEqual([]);
  });

  it("omits local DLQ mutations when unsupported and retains missing configured recording folder with Reset and no Open button", async () => {
    const { ui } = makeMockUi();
    installStores(ui);
    const resetCalls: Array<string | null> = [];

    setNexusSystemStoreForTest(
      ui,
      new NexusSystemStore({
        readSystemState: async () => ({
          ...EMPTY_NEXUS_SYSTEM_DATA,
          capabilities: {
            ...EMPTY_NEXUS_SYSTEM_DATA.capabilities,
            undelivered: true,
            undeliveredActions: false,
            recordingsFolder: true,
          },
          undelivered: [
            {
              id: "dlq_local",
              from: "operator",
              to: "helper",
              body: "Queued locally",
              reason: "Agent stopped",
              at: 1_798_000_000_000,
            },
          ],
          recordingsPath: "/srv/moved-recordings",
          recordingsConfigured: true,
          recordingsDefaultPath: "/home/user/.nexus/recordings",
          recordingsExists: false,
          recordingsBytes: null,
          recordingsError: "The configured recording folder does not exist.",
        }),
        setRecordingRoot: async (root) => {
          resetCalls.push(root);
          return {
            path: "/home/user/.nexus/recordings",
            configured: false,
            defaultPath: "/home/user/.nexus/recordings",
            exists: false,
            bytes: null,
            error: null,
          };
        },
        subscribeInvalidation: () => () => {},
      }),
    );

    await act(async () => {
      render(<NexusSettingsDeco ui={ui} />);
      await Promise.resolve();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "See 1" }));
    });
    expect(screen.getByText("Queued locally")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Requeue" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Let it go" })).toBeNull();

    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: /^Records/i }));
    });
    expect(screen.getByText("/srv/moved-recordings")).toBeTruthy();
    expect(screen.getByText("The configured recording folder does not exist.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open folder" })).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reset to default" }));
      await Promise.resolve();
    });
    expect(resetCalls).toEqual([null]);
  });

  it("clears stale rows on gateway switch, ignores late prior responses, enforces count=1, and listens on bridgeLive.onEvent", async () => {
    let sourceEpoch = 1;
    let gatewayUrl = "http://gateway-a.local";
    const storeListeners = new Set<() => void>();
    const invokeCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
    let resolveA!: (val: Record<string, unknown>) => void;
    let resolveB!: (val: Record<string, unknown>) => void;
    let dlqReply: Record<string, unknown> = { count: 0 };

    const ui = {
      store: {
        getSnapshot: () => ({
          sourceEpoch,
          status: { gatewayUrl },
        }),
        subscribe: (fn: () => void) => {
          storeListeners.add(fn);
          return () => storeListeners.delete(fn);
        },
      },
      ctx: {
        backend: {
          invoke: async (cmd: string, args: Record<string, unknown>) => {
            invokeCalls.push({ cmd, args });
            if (cmd === "system_status") {
              if (args.expectedGatewayUrl === "http://gateway-a.local") {
                return await new Promise<Record<string, unknown>>((resolve) => {
                  resolveA = resolve;
                });
              }
              return await new Promise<Record<string, unknown>>((resolve) => {
                resolveB = resolve;
              });
            }
            if (cmd === "system_dlq_retry") {
              return dlqReply;
            }
            return {};
          },
        },
      },
    } as unknown as NexusUi;

    // Verify real Electron preload shape: window.lensElectron.bridgeLive.onEvent
    const bridgeListeners: Array<(event: { type?: string; event?: string }) => void> = [];
    const prevElectron = (window as { lensElectron?: unknown }).lensElectron;
    const unsubSpy = vi.fn();
    (window as { lensElectron?: unknown }).lensElectron = {
      bridgeLive: {
        onEvent: (cb: (event: { type?: string; event?: string }) => void) => {
          bridgeListeners.push(cb);
          return unsubSpy;
        },
      },
    };

    const adapter = createLegacyNexusSystemAdapter(ui);
    const store = new NexusSystemStore(adapter);
    const unsub = store.subscribe(() => {});

    try {
      store.ensureLoaded();
      expect(invokeCalls.length).toBe(1);
      expect(bridgeListeners.length).toBe(1);

      // Switch from A -> B while A's readSystemState is still in flight.
      gatewayUrl = "http://gateway-b.local";
      sourceEpoch = 2;
      for (const fn of [...storeListeners]) fn();

      // Snapshot cleared immediately while B is loading; actions are rejected before invoke.
      expect(store.getSnapshot().status).toBe("loading");
      expect(store.getSnapshot().data.undelivered).toEqual([]);
      await expect(store.retryUndelivered("dlq_a")).rejects.toThrow(/reloading/i);

      // Late response from A must be ignored and must not leak A's rows or scope into B.
      resolveA({
        gatewayUrl: "http://gateway-a.local",
        sourceGeneration: "gen-a",
        capabilities: { undelivered: true, undeliveredActions: true },
        undelivered: [{ id: "dlq_a", from: "a", to: "b", body: "stale", reason: "err", at: 1 }],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(store.getSnapshot().status).toBe("loading");
      expect(store.getSnapshot().data.undelivered).toEqual([]);

      // B resolves cleanly with its own row and scope.
      resolveB({
        gatewayUrl: "http://gateway-b.local",
        sourceGeneration: "gen-b",
        capabilities: { undelivered: true, undeliveredActions: true },
        undelivered: [{ id: "dlq_b", from: "x", to: "y", body: "live-b", reason: "err", at: 2 }],
      });
      await waitFor(() => expect(store.getSnapshot().status).toBe("ready"));
      expect(store.getSnapshot().data.undelivered.map((u) => u.id)).toEqual(["dlq_b"]);

      // count=0 must reject and keep row in store; count=1 removes it with B's pinned scope.
      dlqReply = { count: 0 };
      await expect(store.retryUndelivered("dlq_b")).rejects.toThrow(/no longer waiting/i);
      expect(store.getSnapshot().data.undelivered.map((u) => u.id)).toEqual(["dlq_b"]);

      dlqReply = { count: 1 };
      await store.retryUndelivered("dlq_b");
      expect(store.getSnapshot().data.undelivered).toEqual([]);
      const retryCall = invokeCalls.filter((c) => c.cmd === "system_dlq_retry").at(-1);
      expect(retryCall?.args).toEqual({
        inFlightId: "dlq_b",
        expectedGatewayUrl: "http://gateway-b.local",
        expectedSourceGeneration: "gen-b",
      });

      // bridgeLive.onEvent live.plugins triggers a refresh.
      const beforeCount = invokeCalls.filter((c) => c.cmd === "system_status").length;
      bridgeListeners[0]({ type: "event", event: "live.plugins" });
      expect(invokeCalls.filter((c) => c.cmd === "system_status").length).toBe(beforeCount + 1);
    } finally {
      unsub();
      store.dispose();
      expect(unsubSpy).toHaveBeenCalledTimes(1);
      (window as { lensElectron?: unknown }).lensElectron = prevElectron;
    }
  });
});

describe("More in Nexus settings routing and reactive MCP targeting", () => {
  it("declares every More in Nexus section in lens-plugin.json so resolveSettingsTarget never drops them", async () => {
    const manifest = (await import("../lens-plugin.json")).default;
    const { registerSettingsContribution, unregisterSettingsContribution } = await import(
      "@/ui/features/app-pages/settings/settingsContribution"
    );
    const { resolveSettingsTarget } = await import(
      "@/ui/features/app-pages/settings/settingsNavigation"
    );
    const settingsContribution = manifest.contributes.settings[0]!;
    const pageId = "plugin:lens.nexus:settings";
    unregisterSettingsContribution(pageId);
    registerSettingsContribution({
      id: pageId,
      owner: "plugin:lens.nexus",
      title: settingsContribution.title,
      description: settingsContribution.description,
      category: "Plugins",
      route: { pageId },
      rail: { label: "Nexus", icon: "plugin", group: "Plugins", order: 15 },
      dataBoundary: { kind: "plugin" },
      render: { surfaceId: "extension:lens.nexus:nexus-settings" },
      sections: settingsContribution.sections,
    });
    try {
      const expected = [
        "mcp-access",
        "sessions",
        "activity",
        "archived-threads",
        "voice",
        "memory-limits",
        "secrets",
        "opencode-keys",
      ];
      for (const section of expected) {
        const resolved = resolveSettingsTarget({ pageId, section });
        expect(resolved?.section, section).toBe(section);
      }
    } finally {
      unregisterSettingsContribution(pageId);
    }
  });

  it("renders McpAccessView in classic mode, resets A -> B -> A via requestKey, and sends Back to gateway", async () => {
    const settingsLinks = await import("@/ui/features/app-pages/settings/settingsLinks");
    const openLinkSpy = vi.spyOn(settingsLinks, "openSettingsLink").mockReturnValue(true);
    const { makeNexusSettings } = await import("./components/NexusSettingsSurface");
    const { setPendingMcpAccessIntent } = await import("./nexusSettingsCommands");
    const { ui } = makeMockUi();
    (ui.store.getSnapshot() as unknown as { members: unknown[] }).members = [
      { agentId: "a_one", name: "Alpha", sessionId: "s_1", agent: "codex", presence: "online" },
      { agentId: "a_two", name: "Beta", sessionId: "s_2", agent: "claude", presence: "online" },
    ];
    const origInvoke = ui.ctx.backend.invoke as ReturnType<typeof vi.fn>;
    origInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mcp_grants_list") {
        return { revision: 1, defaultPolicy: "allow", enforceDenyAll: false, grants: [], providers: [] };
      }
      if (cmd === "mcp_grants_global") {
        return { revision: 1, defaultPolicy: "allow", enforceDenyAll: false, switches: [] };
      }
      if (cmd === "mcp_grants_effective") {
        return { revision: 1, allowed: true, reason: "default", overrides: [] };
      }
      if (cmd === "mcp_grants_audit") return { entries: [] };
      return {};
    });

    try {
      const Surface = makeNexusSettings(ui);
      setPendingMcpAccessIntent({ agentId: "a_one", tab: "by-agent", provider: "prov_a" });
      await act(async () => {
        render(
          <Surface
            params={{ pageId: "plugin:lens.nexus:settings", sectionId: "mcp-access" }}
            updateParams={vi.fn()}
            active
          />,
        );
        await Promise.resolve();
      });
      expect(screen.getByTestId("nexus-mcp-access-view")).toBeTruthy();
      expect((screen.getByLabelText("Select agent") as HTMLSelectElement).value).toBe("a_one");

      // User manually switches agent to B and tab to By tool
      await act(async () => {
        fireEvent.change(screen.getByLabelText("Select agent"), { target: { value: "a_two" } });
        fireEvent.click(screen.getByRole("button", { name: "By tool" }));
        await Promise.resolve();
      });
      expect(screen.getByRole("button", { name: "By tool" }).getAttribute("aria-current")).toBe("page");
      expect(screen.getByTestId("nexus-mcp-by-tool")).toBeTruthy();

      // Re-request A with identical props while mounted — requestKey must reset tab and agent back to A
      await act(async () => {
        setPendingMcpAccessIntent({ agentId: "a_one", tab: "by-agent", provider: "prov_a" });
        await Promise.resolve();
      });
      expect(screen.getByRole("button", { name: "By agent" }).getAttribute("aria-current")).toBe("page");
      expect((screen.getByLabelText("Select agent") as HTMLSelectElement).value).toBe("a_one");

      // Back in Classic mode targets valid Classic section "gateway", never "general"
      fireEvent.click(screen.getByRole("button", { name: "Nexus" }));
      expect(openLinkSpy).toHaveBeenCalledWith({
        pageId: "plugin:lens.nexus:settings",
        section: "gateway",
      });

      // Back in Deco mode targets "general"
      openLinkSpy.mockClear();
      cleanup();
      document.documentElement.dataset.lensLayout = "quiet";
      try {
        await act(async () => {
          render(
            <Surface
              params={{ pageId: "plugin:lens.nexus:settings", sectionId: "mcp-access" }}
              updateParams={vi.fn()}
              active
            />,
          );
          await Promise.resolve();
        });
        fireEvent.click(screen.getByRole("button", { name: "Nexus" }));
        expect(openLinkSpy).toHaveBeenCalledWith({
          pageId: "plugin:lens.nexus:settings",
          section: "general",
        });
      } finally {
        delete document.documentElement.dataset.lensLayout;
      }
    } finally {
      openLinkSpy.mockRestore();
    }
  });

  it("mounts all six More in Nexus sections in Classic mode without hitting unavailable", async () => {
    const { makeNexusSettings } = await import("./components/NexusSettingsSurface");
    const { ui } = makeMockUi();
    (ui as unknown as { archivedThreadNames: () => string[]; onArchiveChange: () => () => void }).archivedThreadNames = () => [];
    (ui as unknown as { archivedThreadNames: () => string[]; onArchiveChange: () => () => void }).onArchiveChange = () => () => {};
    const Surface = makeNexusSettings(ui);

    const cases: Array<{ sectionId: string; testId?: string; text?: RegExp }> = [
      { sectionId: "sessions", text: /sessions/i },
      { sectionId: "activity", text: /activity|delegat/i },
      { sectionId: "archived-threads", testId: "nexus-archived-threads" },
      { sectionId: "memory-limits", testId: "nexus-settings-memory" },
      { sectionId: "secrets", testId: "nexus-settings-secrets" },
      { sectionId: "opencode-keys", testId: "nexus-settings-opencode-keys" },
    ];

    for (const c of cases) {
      cleanup();
      await act(async () => {
        render(
          <Surface
            params={{ pageId: "plugin:lens.nexus:settings", sectionId: c.sectionId }}
            updateParams={vi.fn()}
            active
          />,
        );
        await Promise.resolve();
      });
      if (c.testId) {
        expect(screen.getByTestId(c.testId), c.sectionId).toBeTruthy();
      } else if (c.text) {
        expect(document.body.textContent, c.sectionId).toMatch(c.text);
      }
      expect(document.body.textContent, c.sectionId).not.toMatch(/not available in this build/i);
    }
  });

  it("DetailSheet sets aria-modal, ignores IME Escape, closes on Escape, and restores focus", () => {
    const onClose = vi.fn();
    const opener = document.createElement("button");
    opener.textContent = "Open sheet";
    document.body.appendChild(opener);
    opener.focus();
    const { unmount } = render(
      <DetailSheet of="nx-ns" label="Plugin details" testid="detail-sheet-test" onClose={onClose}>
        <p>Body</p>
      </DetailSheet>,
    );
    const dialog = screen.getByRole("dialog", { name: "Plugin details" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));

    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});
