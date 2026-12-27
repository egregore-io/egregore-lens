// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from "vitest";
import { act, render, cleanup } from "@testing-library/react";
import { useProviderManagement } from "./useProviderManagement";
import {
  AgentAccountStore,
  setAgentAccountStoreForTest,
  type AgentAccountAdapter,
} from "./agentAccountStore";
import {
  ProxyActivityStore,
  setProxyActivityStoreForTest,
  type ProxyActivityAdapter,
} from "./proxyActivityStore";
import { resetManagerPreferencesStoreForTest } from "./managerPreferencesStore";
import type { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";

function makeMockUi() {
  const snap = {
    loading: false,
    gatewayOffline: false,
    status: {
      connected: true,
      gatewayUrl: "http://127.0.0.1:4100",
      writeAuthenticated: true,
    } as NexusSnapshot["status"],
    members: [],
    runtimes: [],
    threads: [],
    sourceEpoch: 1,
  } as unknown as NexusSnapshot;
  const invoke = vi.fn(async () => ({}));
  const ui = {
    store: {
      getSnapshot: () => snap,
      subscribe: () => () => {},
      refresh: vi.fn(async () => {}),
    },
    ctx: {
      backend: { invoke },
      nav: { openSurface: vi.fn() },
    },
  } as unknown as NexusUi;
  return { ui, invoke };
}

describe("useProviderManagement architecture and shared stores", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    cleanup();
    resetManagerPreferencesStoreForTest();
    while (cleanups.length) cleanups.pop()?.();
  });

  it("reuses the single shared AgentAccountStore and ProxyActivityStore across two mounted viewers", async () => {
    const { ui } = makeMockUi();
    const readAccounts = vi.fn(async () => ({
      providerAvailable: true,
      canRemove: true,
      accounts: [
        {
          id: "acc-1",
          harness: "claude",
          label: "Personal",
          profileMode: "isolated" as const,
          expectedHandle: "person@example.com",
          status: "active" as const,
          configVersion: 1,
          configDrifted: false,
          authRevision: 1,
          attachedIdentities: [],
          usage: {
            stale: false,
            windows: [{ label: "Week", weekly: true, percentLeft: 70 }],
          },
        },
      ],
    }));
    const readProxyActivity = vi.fn(async () => ({
      activity: {
        available: true as const,
        windowHours: 24,
        bucket: "30m",
        start: null,
        end: null,
        proxyStatus: "active" as const,
        requestsTotal: 42,
        errorsTotal: 1,
        points: [{ start: "2026-12-26T00:00:00Z", count: 42, errors: 1 }],
        routes: [],
      },
      policy: {
        available: true as const,
        mode: "strict",
        fallbackMode: null,
        proxyConfigured: true,
        configuredProtocols: ["https"],
        accountRouting: null,
        secretRedaction: { enabled: true, bodyFreeTelemetry: true },
        rules: [{ id: "r1", title: "Session stays on start account", summary: null, readOnly: true }],
      },
    }));

    const accountAdapter: AgentAccountAdapter = {
      readAccounts,
      subscribeInvalidation: () => () => {},
    };
    const proxyAdapter: ProxyActivityAdapter = {
      readProxyActivity,
      subscribeInvalidation: () => () => {},
    };

    setAgentAccountStoreForTest(ui, new AgentAccountStore(accountAdapter));
    setProxyActivityStoreForTest(ui, new ProxyActivityStore(proxyAdapter));
    cleanups.push(() => {
      setAgentAccountStoreForTest(ui, null);
      setProxyActivityStoreForTest(ui, null);
    });

    let hookA: ReturnType<typeof useProviderManagement> | null = null;
    let hookB: ReturnType<typeof useProviderManagement> | null = null;

    function ViewerA() {
      hookA = useProviderManagement(ui);
      return <div>{hookA.state.model.totalCount}</div>;
    }
    function ViewerB() {
      hookB = useProviderManagement(ui);
      return <div>{hookB.state.model.traffic.requestsTotal}</div>;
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

    expect(readAccounts).toHaveBeenCalledTimes(1);
    expect(readProxyActivity).toHaveBeenCalledTimes(1);
    expect(hookA!.state.model.totalCount).toBe(1);
    expect(hookA!.state.model.canRemove).toBe(true);
    expect(hookB!.state.model.traffic.requestsTotal).toBe(42);
    // Data snapshot contains zero functions.
    for (const value of Object.values(hookA!.state.model)) {
      expect(typeof value).not.toBe("function");
    }
  });

  it("refreshes measurements on reopen while keeping old values visible until the new response lands", async () => {
    const { ui } = makeMockUi();
    let resolveSecond: ((value: Awaited<ReturnType<AgentAccountAdapter["readAccounts"]>>) => void) | null = null;
    const readAccounts = vi
      .fn()
      .mockResolvedValueOnce({
        providerAvailable: true,
        accounts: [
          {
            id: "acc-1",
            harness: "claude",
            label: "Personal",
            profileMode: "isolated" as const,
            status: "active" as const,
            configVersion: 1,
            configDrifted: false,
            authRevision: 1,
            attachedIdentities: [],
            usage: { stale: false, windows: [{ label: "Week", weekly: true, percentLeft: 65 }] },
          },
        ],
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    setAgentAccountStoreForTest(
      ui,
      new AgentAccountStore({ readAccounts, subscribeInvalidation: () => () => {} }),
    );
    setProxyActivityStoreForTest(
      ui,
      new ProxyActivityStore({
        readProxyActivity: async () => ({ activity: null, policy: null }),
        subscribeInvalidation: () => () => {},
      }),
    );
    cleanups.push(() => {
      setAgentAccountStoreForTest(ui, null);
      setProxyActivityStoreForTest(ui, null);
    });

    let latest: ReturnType<typeof useProviderManagement> | null = null;
    function Viewer() {
      latest = useProviderManagement(ui);
      return <div>{latest.state.model.accounts[0]?.weeklyPercentLeft ?? ""}</div>;
    }

    let unmount!: () => void;
    await act(async () => {
      ({ unmount } = render(<Viewer />));
      await Promise.resolve();
    });
    expect(latest!.state.model.accounts[0]?.weeklyPercentLeft).toBe(65);

    act(() => unmount());

    await act(async () => {
      render(<Viewer />);
      await Promise.resolve();
    });
    expect(readAccounts).toHaveBeenCalledTimes(2);
    // Previous reading stays standing while refresh is in flight
    expect(latest!.state.model.accounts[0]?.weeklyPercentLeft).toBe(65);

    await act(async () => {
      resolveSecond?.({
        providerAvailable: true,
        accounts: [
          {
            id: "acc-1",
            harness: "claude",
            label: "Personal",
            profileMode: "isolated" as const,
            status: "active" as const,
            configVersion: 1,
            configDrifted: false,
            authRevision: 1,
            attachedIdentities: [],
            usage: { stale: false, windows: [{ label: "Week", weekly: true, percentLeft: 58 }] },
          },
        ],
      });
      await Promise.resolve();
    });
    expect(latest!.state.model.accounts[0]?.weeklyPercentLeft).toBe(58);
  });
});
