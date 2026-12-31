// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from "vitest";
import { act, render, cleanup } from "@testing-library/react";
import { useNexusSettings } from "./useNexusSettings";
import {
  AgentRamStore,
  setAgentRamStoreForTest,
  type AgentRamAdapter,
} from "./agentRamStore";
import {
  AgentAccountStore,
  setAgentAccountStoreForTest,
  type AgentAccountAdapter,
} from "./agentAccountStore";
import {
  NexusConnectionStore,
  setNexusConnectionStoreForTest,
  type NexusConnectionAdapter,
} from "./nexusConnectionStore";
import {
  EMPTY_NEXUS_SYSTEM_DATA,
  NexusSystemStore,
  setNexusSystemStoreForTest,
  type NexusSystemPort,
} from "./nexusSystemStore";
import type { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";

function makeMockUi(initial: Partial<NexusSnapshot> = {}) {
  let snap: NexusSnapshot = {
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
    ],
    runtimes: [],
    threads: [],
    sourceEpoch: 1,
    ...initial,
  } as NexusSnapshot;
  const listeners = new Set<() => void>();
  const openSurface = vi.fn();
  const ui = {
    store: {
      getSnapshot: () => snap,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      refresh: vi.fn(async () => {}),
      noteAuthorityChange: vi.fn(),
    },
    ctx: {
      backend: { invoke: vi.fn() },
      nav: { openSurface },
    },
  } as unknown as NexusUi;

  return {
    ui,
    openSurface,
    bumpEpoch(next: Partial<NexusSnapshot> = {}) {
      snap = { ...snap, ...next, sourceEpoch: (snap.sourceEpoch ?? 0) + 1 };
      for (const listener of [...listeners]) listener();
    },
  };
}

describe("useNexusSettings architecture and shared stores", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    cleanup();
    while (cleanups.length) cleanups.pop()?.();
  });

  it("shares one read across two mounted viewers for RAM, accounts, connection, and system stores", async () => {
    const { ui } = makeMockUi();

    const readRam = vi.fn(async () => ({
      usage: {
        available: true as const,
        machine: {
          currentBytes: 2 * 1024 * 1024 * 1024,
          peakBytes: 3 * 1024 * 1024 * 1024,
          limitBytes: null,
          history: [],
        },
        agents: [],
        restarts: [],
      },
      settings: {
        defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
        global: { memoryHigh: "6G", memoryMax: "8G" },
        harnesses: {},
        agents: {},
        applyPolicy: "next_natural_restart",
      },
    }));
    const ramAdapter: AgentRamAdapter = {
      readRam,
      saveSettings: vi.fn(async (update) => ({
        defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
        global: update.global,
        harnesses: update.harnesses,
        agents: update.agents,
        applyPolicy: "next_natural_restart",
      })),
      subscribeInvalidation: () => () => {},
    };
    const readAccounts = vi.fn(async () => ({ providerAvailable: true, accounts: [] }));
    const accountAdapter: AgentAccountAdapter = {
      readAccounts,
      subscribeInvalidation: () => () => {},
    };
    const readLocalMetadata = vi.fn(async () => ({
      localNode: "workstation",
      localNexusVersion: "0.3.3",
    }));
    const probeGateway = vi.fn(async () => ({
      reachable: true,
      latencyMs: 5,
      name: "workstation",
      status: "ok" as const,
      error: null,
    }));
    const saveGatewayUrl = vi.fn(async () => {});
    const connectionAdapter: NexusConnectionAdapter = {
      readLocalMetadata,
      probeGateway,
      saveGatewayUrl,
      subscribeInvalidation: () => () => {},
    };
    const readSystemState = vi.fn(async () => EMPTY_NEXUS_SYSTEM_DATA);
    const systemPort: NexusSystemPort = {
      readSystemState,
      subscribeInvalidation: () => () => {},
    };

    setAgentRamStoreForTest(ui, new AgentRamStore(ramAdapter));
    setAgentAccountStoreForTest(ui, new AgentAccountStore(accountAdapter));
    setNexusConnectionStoreForTest(ui, new NexusConnectionStore(connectionAdapter));
    setNexusSystemStoreForTest(ui, new NexusSystemStore(systemPort));
    cleanups.push(() => {
      setAgentRamStoreForTest(ui, null);
      setAgentAccountStoreForTest(ui, null);
      setNexusConnectionStoreForTest(ui, null);
      setNexusSystemStoreForTest(ui, null);
    });

    let latestA: ReturnType<typeof useNexusSettings> | null = null;
    let latestB: ReturnType<typeof useNexusSettings> | null = null;

    function ViewerA() {
      latestA = useNexusSettings(ui);
      return <div>{latestA.state.model.ram.totalGbLabel}</div>;
    }
    function ViewerB() {
      latestB = useNexusSettings(ui);
      return <div>{latestB.state.model.general.version ?? ""}</div>;
    }

    await act(async () => {
      render(
        <>
          <ViewerA />
          <ViewerB />
        </>,
      );
      await Promise.resolve();
    });

    expect(readRam).toHaveBeenCalledTimes(1);
    expect(readAccounts).toHaveBeenCalledTimes(1);
    expect(readLocalMetadata).toHaveBeenCalledTimes(1);
    expect(readSystemState).toHaveBeenCalledTimes(1);
    expect(latestA!.state.model.ram.totalGbLabel).toBe("2 GB");
    expect(latestB!.state.model.general.version).toBe("0.3.3");
    // Data snapshot contains zero functions (commands are strictly separate).
    for (const value of Object.values(latestA!.state.model.general)) {
      expect(typeof value).not.toBe("function");
    }
    for (const value of Object.values(latestA!.state.model.connection)) {
      expect(typeof value).not.toBe("function");
    }
  });

  it("runs gateway probe and saves global RAM limits through separated commands", async () => {
    const { ui } = makeMockUi();

    const saveSettings = vi.fn(async (update) => ({
      defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
      global: update.global,
      harnesses: update.harnesses,
      agents: update.agents,
      applyPolicy: "next_natural_restart",
    }));
    const ramAdapter: AgentRamAdapter = {
      readRam: vi.fn(async () => ({
        usage: null,
        settings: {
          defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
          global: { memoryHigh: "6G", memoryMax: "8G" },
          harnesses: {},
          agents: {},
          applyPolicy: "next_natural_restart",
        },
      })),
      saveSettings,
      subscribeInvalidation: () => () => {},
    };
    const probeGateway = vi.fn(async () => ({
      reachable: true,
      latencyMs: 7,
      name: "local",
      status: "ok" as const,
      error: null,
    }));
    const connectionAdapter: NexusConnectionAdapter = {
      readLocalMetadata: vi.fn(async () => ({ localNode: "local", localNexusVersion: "0.3.3" })),
      probeGateway,
      saveGatewayUrl: vi.fn(async () => {}),
      subscribeInvalidation: () => () => {},
    };

    setAgentRamStoreForTest(ui, new AgentRamStore(ramAdapter));
    setAgentAccountStoreForTest(
      ui,
      new AgentAccountStore({
        readAccounts: async () => ({ providerAvailable: true, accounts: [] }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setNexusConnectionStoreForTest(ui, new NexusConnectionStore(connectionAdapter));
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

    let hook: ReturnType<typeof useNexusSettings> | null = null;
    function Harness() {
      hook = useNexusSettings(ui);
      return null;
    }

    await act(async () => {
      render(<Harness />);
      await Promise.resolve();
    });

    await act(async () => {
      hook!.actions.stepLimit(0, 1);
    });
    expect(hook!.state.model.ram.draftHighGb).toBe(7);
    expect(hook!.state.model.ram.limitsDirty).toBe(true);

    await act(async () => {
      await hook!.actions.saveLimits();
    });
    expect(saveSettings).toHaveBeenCalledTimes(1);
    expect(saveSettings).toHaveBeenCalledWith({
      global: { memoryHigh: "7G", memoryMax: "8G" },
      harnesses: {},
      agents: {},
    });
    expect(hook!.state.ramNotice?.tone).toBe("good");

    await act(async () => {
      await hook!.actions.testConnection();
    });
    expect(probeGateway).toHaveBeenCalledWith("http://127.0.0.1:4100");
    expect(hook!.state.model.connection.probeText).toBe(
      "It works. Nexus answered in 7 ms.",
    );

    // Sign-in opens standalone wizard state without redirecting to old dashboard
    expect(hook!.state.signInOpen).toBe(false);
    await act(async () => {
      hook!.actions.openSignIn();
    });
    expect(hook!.state.signInOpen).toBe(true);
    expect(ui.ctx.nav.openSurface).not.toHaveBeenCalled();
    await act(async () => {
      hook!.actions.closeSignIn();
    });
    expect(hook!.state.signInOpen).toBe(false);
  });

  it("reads the latest memory settings fresh before saving global RAM limits so concurrent overrides are preserved", async () => {
    const { ui } = makeMockUi();

    const readRam = vi
      .fn()
      .mockResolvedValueOnce({
        usage: null,
        settings: {
          defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
          global: { memoryHigh: "6G", memoryMax: "8G" },
          harnesses: {},
          agents: {},
          applyPolicy: "next_natural_restart",
        },
      })
      .mockResolvedValueOnce({
        usage: null,
        settings: {
          defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
          global: { memoryHigh: "6G", memoryMax: "8G" },
          harnesses: { codex: { memoryHigh: "5G", memoryMax: "7G" } },
          agents: { "ag-9": { memoryHigh: "3G", memoryMax: "4G" } },
          applyPolicy: "next_natural_restart",
        },
      });

    const saveSettings = vi.fn(async (update) => ({
      defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
      global: update.global,
      harnesses: update.harnesses,
      agents: update.agents,
      applyPolicy: "next_natural_restart",
    }));

    setAgentRamStoreForTest(
      ui,
      new AgentRamStore({
        readRam,
        saveSettings,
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
        readLocalMetadata: async () => ({ localNode: "local", localNexusVersion: "0.3.3" }),
        probeGateway: async () => ({
          reachable: true,
          latencyMs: 3,
          name: "local",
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

    let hook: ReturnType<typeof useNexusSettings> | null = null;
    function Harness() {
      hook = useNexusSettings(ui);
      return null;
    }

    await act(async () => {
      render(<Harness />);
      await Promise.resolve();
    });

    await act(async () => {
      hook!.actions.stepLimit(0, 0.5);
    });
    await act(async () => {
      await hook!.actions.saveLimits();
    });

    expect(saveSettings).toHaveBeenCalledWith({
      global: { memoryHigh: "6.5G", memoryMax: "8G" },
      harnesses: { codex: { memoryHigh: "5G", memoryMax: "7G" } },
      agents: { "ag-9": { memoryHigh: "3G", memoryMax: "4G" } },
    });
  });

  it("invalidates connection metadata when the Gateway source epoch changes", async () => {
    const { ui, bumpEpoch } = makeMockUi();
    let invalidateConn: (() => void) | null = null;
    const readLocalMetadata = vi
      .fn()
      .mockResolvedValueOnce({ localNode: "first", localNexusVersion: "0.3.2" })
      .mockResolvedValueOnce({ localNode: "second", localNexusVersion: "0.3.3" });

    setAgentRamStoreForTest(
      ui,
      new AgentRamStore({
        readRam: async () => ({ usage: null, settings: null }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentAccountStoreForTest(
      ui,
      new AgentAccountStore({
        readAccounts: async () => ({ providerAvailable: false, accounts: [] }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setNexusConnectionStoreForTest(
      ui,
      new NexusConnectionStore({
        readLocalMetadata,
        probeGateway: async () => ({
          reachable: false,
          latencyMs: null,
          name: null,
          status: null,
          error: null,
        }),
        saveGatewayUrl: async () => {},
        subscribeInvalidation: (listener) => {
          invalidateConn = listener;
          return () => {
            invalidateConn = null;
          };
        },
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

    let hook: ReturnType<typeof useNexusSettings> | null = null;
    function Harness() {
      hook = useNexusSettings(ui);
      return null;
    }

    await act(async () => {
      render(<Harness />);
      await Promise.resolve();
    });
    expect(hook!.state.model.general.version).toBe("0.3.2");

    await act(async () => {
      bumpEpoch();
      invalidateConn?.();
      await Promise.resolve();
    });
    expect(readLocalMetadata).toHaveBeenCalledTimes(2);
    expect(hook!.state.model.general.version).toBe("0.3.3");

    const offline = (offlineGatewayUrl: string) => bumpEpoch({
      localOwnerNotice: "Local owner notice",
      status: { connected: false, offlineGatewayUrl } as NexusSnapshot["status"],
    });
    await act(async () => offline("https://remote.example"));
    expect(hook!.state.ownerNotice).toBeNull();
    await act(async () => offline("http://127.0.0.1:4100"));
    expect(hook!.state.ownerNotice).toBe("Local owner notice");
  });
});
