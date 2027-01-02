// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ProviderManagementDeco } from "./ProviderManagementDeco";
import {
  AgentAccountStore,
  setAgentAccountStoreForTest,
  type AgentAccountAdapter,
} from "./agentAccountStore";
import {
  ProxyActivityStore,
  setProxyActivityStoreForTest,
} from "./proxyActivityStore";
import { resetManagerPreferencesStoreForTest } from "./managerPreferencesStore";
import type { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";

function makeFixtureUi(
  options?: {
    runAgentLifecycleAction?: ReturnType<typeof vi.fn>;
    statusPatch?: Record<string, unknown>;
  },
) {
  const members = [
    {
      name: "Builder",
      agentId: "ag-1",
      kind: "agent",
      agent: "codex",
      presence: "busy",
      currentWork: "Updating release scripts",
      online: true,
    },
    {
      name: "Reviewer",
      agentId: "ag-2",
      kind: "agent",
      agent: "claude",
      presence: "online",
      currentWork: "Checking API contracts",
      online: true,
    },
  ];
  let snap = {
    loading: false,
    gatewayOffline: false,
    status: {
      connected: true,
      gatewayUrl: "http://127.0.0.1:4100",
      writeAuthenticated: true,
      ...(options?.statusPatch ?? {}),
    },
    members,
    runtimes: [],
    threads: [],
    avatars: new Map(),
    sourceEpoch: 1,
  } as unknown as NexusSnapshot;

  const invoke = vi.fn(async (cmd: string) => {
    if (cmd === "account_login_harnesses") {
      return {
        harnesses: [
          { harness: "claude", label: "Claude Code", modes: ["browser"] },
          { harness: "codex", label: "Codex", modes: ["browser"] },
        ],
      };
    }
    return { ok: true };
  });

  const openSurface = vi.fn();
  const runAgentLifecycleAction =
    options?.runAgentLifecycleAction ?? vi.fn(async () => {});
  const storeListeners = new Set<() => void>();

  const ui = {
    store: {
      getSnapshot: () => snap,
      subscribe: (listener: () => void) => {
        storeListeners.add(listener);
        return () => storeListeners.delete(listener);
      },
      refresh: vi.fn(async () => {}),
    },
    ctx: {
      backend: { invoke },
      nav: { openSurface },
    },
    runAgentLifecycleAction,
  } as unknown as NexusUi;

  return {
    ui,
    invoke,
    openSurface,
    runAgentLifecycleAction,
    setStatus(patch: Record<string, unknown>) {
      snap = {
        ...snap,
        status: {
          ...((snap as { status?: Record<string, unknown> }).status ?? {}),
          ...patch,
        },
      } as unknown as NexusSnapshot;
      for (const listener of [...storeListeners]) listener();
    },
  };
}

function makeReadyAccounts() {
  const futureShort = new Date(Date.now() + 95 * 60_000).toISOString();
  const futureWeek = new Date(Date.now() + 40 * 3_600_000).toISOString();
  return {
    providerAvailable: true,
    canRemove: true,
    accounts: [
      {
        id: "acc-codex-tight",
        harness: "codex",
        label: "Personal",
        profileMode: "isolated" as const,
        expectedHandle: "owner@example.com",
        status: "active" as const,
        configVersion: 1,
        configDrifted: false,
        authRevision: 1,
        attachedIdentities: [{ agentId: "ag-1", name: "Builder" }],
        usage: {
          stale: false,
          observedAt: new Date().toISOString(),
          windows: [
            { label: "Week", weekly: true, percentLeft: 8, resetsAt: futureWeek },
            { label: "5 hours", weekly: false, percentLeft: 32, resetsAt: futureShort },
          ],
        },
      },
      {
        id: "acc-codex-spare",
        harness: "codex",
        label: "Studio",
        profileMode: "isolated" as const,
        expectedHandle: "studio@example.com",
        status: "active" as const,
        configVersion: 1,
        configDrifted: false,
        authRevision: 1,
        attachedIdentities: [],
        usage: {
          stale: false,
          observedAt: new Date().toISOString(),
          windows: [
            { label: "Week", weekly: true, percentLeft: 91, resetsAt: futureWeek },
            { label: "5 hours", weekly: false, percentLeft: 100, resetsAt: futureShort },
          ],
        },
      },
      {
        id: "acc-claude-main",
        harness: "claude",
        label: "Primary",
        profileMode: "host_default" as const,
        expectedHandle: "owner@example.com",
        status: "active" as const,
        configVersion: 1,
        configDrifted: false,
        authRevision: 1,
        attachedIdentities: [{ agentId: "ag-2", name: "Reviewer" }],
        usage: {
          stale: false,
          observedAt: new Date().toISOString(),
          windows: [
            { label: "Week", weekly: true, percentLeft: 64, resetsAt: futureWeek },
          ],
        },
      },
    ],
  };
}

describe("ProviderManagementDeco", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    cleanup();
    resetManagerPreferencesStoreForTest();
    while (cleanups.length) cleanups.pop()?.();
  });

  it("renders distinct loading skeleton before accounts load, never empty copy", async () => {
    const { ui } = makeFixtureUi();
    const pendingAdapter: AgentAccountAdapter = {
      readAccounts: () => new Promise(() => {}),
      subscribeInvalidation: () => () => {},
    };
    setAgentAccountStoreForTest(ui, new AgentAccountStore(pendingAdapter));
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

    render(<ProviderManagementDeco ui={ui} />);
    expect(screen.getByTestId("providers-loading")).toBeTruthy();
    expect(screen.queryByText(/No account says how much is left/i)).toBeNull();
  });

  it("renders unavailable state cleanly when accounts provider fails", async () => {
    const { ui } = makeFixtureUi();
    setAgentAccountStoreForTest(
      ui,
      new AgentAccountStore({
        readAccounts: async () => ({ providerAvailable: false, accounts: [] }),
        subscribeInvalidation: () => () => {},
      }),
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

    await act(async () => {
      render(<ProviderManagementDeco ui={ui} />);
      await Promise.resolve();
    });

    expect(screen.getByTestId("providers-unavailable")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("switches between Cards and List, opens Account Detail, moves an agent via shared store, and offers Restart", async () => {
    const runAgentLifecycleAction = vi.fn(async () => {});
    const { ui } = makeFixtureUi({ runAgentLifecycleAction });
    const attachAccount = vi.fn(async () => {});

    setAgentAccountStoreForTest(
      ui,
      new AgentAccountStore({
        readAccounts: async () => makeReadyAccounts(),
        attachAccount,
        subscribeInvalidation: () => () => {},
      }),
    );
    setProxyActivityStoreForTest(
      ui,
      new ProxyActivityStore({
        readProxyActivity: async () => ({
          activity: {
            available: true,
            windowHours: 24,
            bucket: "30m",
            start: null,
            end: null,
            proxyStatus: "active",
            requestsTotal: 120,
            errorsTotal: 2,
            points: [{ start: "2026-01-01T00:00:00Z", count: 120, errors: 2 }],
            routes: [],
          },
          policy: null,
        }),
        subscribeInvalidation: () => () => {},
      }),
    );
    cleanups.push(() => {
      setAgentAccountStoreForTest(ui, null);
      setProxyActivityStoreForTest(ui, null);
    });

    await act(async () => {
      render(<ProviderManagementDeco ui={ui} />);
      await Promise.resolve();
    });

    expect(screen.getByTestId("providers-cards")).toBeTruthy();
    expect(screen.getByText("Codex is at 8%")).toBeTruthy();

    // Open account sheet from Hero Open button
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByTestId("providers-account-sheet")).toBeTruthy();

    // Move Builder to Studio through the shared AgentAccountStore
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    const sheet = screen.getByTestId("providers-account-sheet");
    await act(async () => {
      fireEvent.click(within(sheet).getByRole("button", { name: /Studio/i }));
      await Promise.resolve();
    });

    expect(attachAccount).toHaveBeenCalledWith("ag-1", "acc-codex-spare");
    const notice = screen.getByTestId("providers-notice");
    expect(notice.textContent).toContain("from its next start");
    const restartBtn = screen.getByRole("button", { name: "Restart" });
    await act(async () => {
      fireEvent.click(restartBtn);
      await Promise.resolve();
    });
    expect(runAgentLifecycleAction).toHaveBeenCalledTimes(1);

    // Switch to List view
    fireEvent.click(screen.getByRole("button", { name: "List" }));
    expect(screen.getByTestId("providers-list")).toBeTruthy();
    expect(screen.getByTestId("providers-detail")).toBeTruthy();
  });

  it("opens Side rail and warnings sheet and Requests today sheet from the More menu", async () => {
    const { ui } = makeFixtureUi();
    setAgentAccountStoreForTest(
      ui,
      new AgentAccountStore({
        readAccounts: async () => makeReadyAccounts(),
        subscribeInvalidation: () => () => {},
      }),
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

    await act(async () => {
      render(<ProviderManagementDeco ui={ui} />);
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("button", { name: "Side rail and warnings" }));
    expect(screen.getByTestId("providers-rail-sheet")).toBeTruthy();

    // Escape closes the sheet
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("providers-rail-sheet")).toBeNull();

    // Traffic sheet opens from tile
    fireEvent.click(screen.getByRole("button", { name: /Requests today/i }));
    expect(screen.getByTestId("providers-traffic-sheet")).toBeTruthy();
  });

  it("shows Requests today in bridge mode only with a local Gateway address and follows Gateway on/off while open", async () => {
    const { ui, setStatus } = makeFixtureUi({
      statusPatch: { recordingMode: "bridge", gatewayUrl: "bridge://local", localGatewayUrl: null },
    });
    setAgentAccountStoreForTest(
      ui,
      new AgentAccountStore({
        readAccounts: async () => makeReadyAccounts(),
        subscribeInvalidation: () => () => {},
      }),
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

    await act(async () => {
      render(<ProviderManagementDeco ui={ui} />);
      await Promise.resolve();
    });

    // Bridge without a discovered local Gateway: every traffic surface is hidden.
    expect(screen.queryByRole("button", { name: /Requests today/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.queryByRole("button", { name: /Requests and rules/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More" }));

    // Gateway comes on: tile, menu entry and account settings row appear.
    await act(async () => {
      setStatus({ localGatewayUrl: "http://127.0.0.1:4100" });
      await Promise.resolve();
    });
    expect(await screen.findByRole("button", { name: /Requests today/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("button", { name: /Requests and rules/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(within(screen.getByTestId("providers-account-sheet")).getByText("Requests today")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });

    // Gateway goes off again while Settings stays open: they disappear again.
    await act(async () => {
      setStatus({ localGatewayUrl: null });
      await Promise.resolve();
    });
    expect(screen.queryByRole("button", { name: /Requests today/i })).toBeNull();
  });

  it("shows the experimental note only on provider cards with two or more accounts", async () => {
    const { ui } = makeFixtureUi();
    setAgentAccountStoreForTest(
      ui,
      new AgentAccountStore({
        readAccounts: async () => makeReadyAccounts(),
        subscribeInvalidation: () => () => {},
      }),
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

    await act(async () => {
      render(<ProviderManagementDeco ui={ui} />);
      await Promise.resolve();
    });

    const cards = Array.from(document.querySelectorAll<HTMLElement>(".nx-pm-tile[data-provider]"));
    expect(cards.length).toBeGreaterThan(0);
    for (const card of cards) {
      const accountRows = card.querySelectorAll(".nx-pm-row").length;
      const showAll = card.querySelector(".nx-pm-show-all");
      const hasMultiple = accountRows >= 2 || Boolean(showAll);
      expect(card.textContent?.includes("Several accounts: experimental")).toBe(hasMultiple);
    }
  });

  it("includes unattached antigravity agents and keeps masked proxy passwords display-only", async () => {
    const { ui, invoke } = makeFixtureUi();
    (ui.store.getSnapshot() as unknown as { members: unknown[] }).members.push({
      name: "Scout",
      agentId: "ag-agy",
      kind: "agent",
      agent: "antigravity",
      presence: "online",
      currentWork: "Idle",
      online: true,
    });
    const base = makeReadyAccounts();
    setAgentAccountStoreForTest(
      ui,
      new AgentAccountStore({
        readAccounts: async () => ({
          ...base,
          accounts: [
            {
              ...base.accounts[0],
              proxyUrl: "http://proxy-user:secret-pass@proxy.internal:8080",
            },
            {
              ...base.accounts[1],
              proxyUrl: "http://proxy.internal:8080",
            },
            {
              id: "acc-agy-main",
              harness: "antigravity",
              label: "Workspace",
              profileMode: "host_default" as const,
              expectedHandle: "agy@example.com",
              status: "active" as const,
              configVersion: 1,
              configDrifted: false,
              authRevision: 1,
              attachedIdentities: [],
              usage: { stale: false, observedAt: new Date().toISOString(), windows: [] },
            },
          ],
        }),
        subscribeInvalidation: () => () => {},
      } as unknown as AgentAccountAdapter),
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

    await act(async () => {
      render(<ProviderManagementDeco ui={ui} />);
      await Promise.resolve();
    });

    // Switch to List view
    fireEvent.click(screen.getByRole("button", { name: "List" }));

    // Password-protected proxy: masked in summary, empty in editor, rejects masked paste
    const detail = screen.getByTestId("providers-detail");
    expect(detail.textContent).toMatch(/•••|%E2%80%A2%E2%80%A2%E2%80%A2/i);
    expect(detail.textContent).not.toContain("secret-pass");
    fireEvent.click(within(detail).getByRole("button", { name: "Change" }));
    const input = within(detail).getByLabelText("Address") as HTMLInputElement;
    expect(input.value).toBe("");
    // Untouched blank Save exits without clearing the saved password-protected proxy
    fireEvent.click(within(detail).getByRole("button", { name: "Save" }));
    expect(within(detail).queryByRole("dialog", { name: "Own way to the provider" })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("accounts_set_proxy", expect.anything());

    // Masked paste is rejected
    fireEvent.click(within(detail).getByRole("button", { name: "Change" }));
    const retryInput = within(detail).getByLabelText("Address") as HTMLInputElement;
    fireEvent.change(retryInput, {
      target: { value: "http://proxy-user:•••@proxy.internal:9090" },
    });
    fireEvent.click(within(detail).getByRole("button", { name: "Save" }));
    expect(within(detail).getByRole("alert").textContent).toMatch(/password/i);
    expect(invoke).not.toHaveBeenCalledWith("accounts_set_proxy", expect.anything());

    // Explicit "Use direct" clears the password-protected proxy
    await act(async () => {
      fireEvent.click(within(detail).getByRole("button", { name: "Use direct" }));
      await Promise.resolve();
    });
    expect(invoke).toHaveBeenCalledWith("accounts_set_proxy", {
      id: "acc-codex-tight",
      proxyUrl: null,
    });

    // Passwordless proxy: seeds current URL and saves port-only edit
    fireEvent.click(screen.getByRole("button", { name: /Studio/i }));
    const studioDetail = screen.getByTestId("providers-detail");
    fireEvent.click(within(studioDetail).getByRole("button", { name: "Change" }));
    const studioInput = within(studioDetail).getByLabelText("Address") as HTMLInputElement;
    expect(studioInput.value).toBe("http://proxy.internal:8080");
    fireEvent.change(studioInput, {
      target: { value: "http://proxy.internal:9090" },
    });
    await act(async () => {
      fireEvent.click(within(studioDetail).getByRole("button", { name: "Save" }));
      await Promise.resolve();
    });
    expect(invoke).toHaveBeenCalledWith("accounts_set_proxy", {
      id: "acc-codex-spare",
      proxyUrl: "http://proxy.internal:9090",
    });

    // Unattached antigravity agent appears under "Give it an agent" with "No account"
    fireEvent.click(screen.getByRole("button", { name: /Workspace/i }));
    const agyDetail = screen.getByTestId("providers-detail");
    fireEvent.click(within(agyDetail).getByRole("button", { name: "Give it an agent" }));
    expect(agyDetail.textContent).toContain("Scout");
    expect(agyDetail.textContent).toContain("No account");
  });
});
