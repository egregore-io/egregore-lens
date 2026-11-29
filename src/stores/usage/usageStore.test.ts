import { describe, expect, it, vi } from "vitest";
import { UsageStore } from "./usageStore";
import type { UsageAccount, UsageDashboard, UsageTransport } from "@/runtime/types/usage";

const data: UsageDashboard = { accounts: [], warn: 40, alert: 15 };

it("refuses reset spending on a retained reading after transport failure", async () => {
  const account: UsageAccount = {provider: "codex", slot: 1, enabled: true, connected: true, account_version: "fixture-generation",
    stale: false, auth_state: "ok", windows: [], history: [], observed_at: 100, next_check_at: 400, plan: null,
    reset_credits: { available_count: 1, expires_at: [] }};
  const api = { refresh: vi.fn().mockResolvedValueOnce({...data, accounts: [account]}).mockRejectedValueOnce(new Error("offline")),
    redeemReset: vi.fn() } as unknown as UsageTransport;
  const store = new UsageStore(api);
  await store.refresh(); await store.refresh();
  expect(await store.redeemReset(1, "fixture-generation", "fixture-request")).toBe("refused");
  expect(api.redeemReset).not.toHaveBeenCalled();
});

it("keeps read failure independent of settings revisions while a refresh is in flight", async () => {
  let reject!: (error: Error) => void;
  const api = { refresh: vi.fn(() => new Promise<UsageDashboard>((_, fail) => { reject = fail; })),
    setThresholds: vi.fn(async () => ({...data, warn: 42})) } as unknown as UsageTransport;
  const store = new UsageStore(api);
  const refresh = store.refresh();
  await store.setThresholds(42, 15);
  reject(new Error("offline")); await refresh;
  expect(store.snapshot().readFailed).toBe(true);
  expect(store.snapshot().warn).toBe(42);
});

it("shares one monitor cadence across the dashboard widget, details and monitor host", async () => {
  vi.useFakeTimers();
  try {
    const api = { dashboard: vi.fn(async () => data), refresh: vi.fn(async () => data) } as unknown as UsageTransport;
    const store = new UsageStore(api);
    const cleanup = [store.mount(), store.mount(), store.mount()];
    await vi.advanceTimersByTimeAsync(0);
    expect(api.dashboard).toHaveBeenCalledTimes(1);
    expect(api.refresh).toHaveBeenCalledTimes(1);
    cleanup[0](); cleanup[1]();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.refresh).toHaveBeenCalledTimes(2);
    cleanup[2]();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.refresh).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

describe("usage dashboard", () => {
  it("shares in-flight reads and preserves a newer settings response", async () => {
    let finish!: (result: UsageDashboard) => void;
    const api = {
      dashboard: vi.fn(async () => data),
      refresh: vi.fn(() => new Promise<UsageDashboard>(resolve => { finish = resolve })),
      setThresholds: vi.fn(async () => ({ ...data, warn: 45 })),
    } as unknown as UsageTransport;
    const store = new UsageStore(api);
    const first = store.refresh();
    const second = store.refresh();
    await store.setThresholds(45, 15);
    finish(data);
    await Promise.all([first, second]);
    expect(api.refresh).toHaveBeenCalledTimes(1);
    expect(store.snapshot().warn).toBe(45);
  });

  it("preserves a newer disable when a mounted dashboard read finishes late", async () => {
    const enabled: UsageAccount = {
      provider: "codex", slot: 1, enabled: true, connected: true, account_version: "v1", stale: false, auth_state: "ok", windows: [],
      observed_at: 100, next_check_at: 400, plan: "plus", reset_credits: null, history: [],
    };
    const disabled = { ...data, accounts: [{ ...enabled, enabled: false }] };
    let finish!: (result: UsageDashboard) => void;
    const api = {
      dashboard: () => new Promise<UsageDashboard>(resolve => { finish = resolve; }),
      refresh: vi.fn(async () => disabled),
      setEnabled: vi.fn(async () => disabled),
    } as unknown as UsageTransport;
    const store = new UsageStore(api);
    const unmount = store.mount();
    await store.setEnabled("codex", false);
    unmount();
    finish({ ...data, accounts: [enabled] });
    await Promise.resolve();
    expect(store.snapshot().accounts[0].enabled).toBe(false);
  });
});

it("drops a late reset snapshot after a newer disable without dispatching a second spend", async () => {
  const row: UsageAccount = { provider: "codex", slot: 1, enabled: true, connected: true, account_version: "v1",
    auth_state: "ok", stale: false, windows: [], history: [], plan: null, observed_at: 100, next_check_at: 400,
    reset_credits: {available_count: 2, expires_at: []} };
  const view = {...data, accounts: [row]};
  let finish!: (v: {outcome:"reset";dashboard:UsageDashboard}) => void;
  const api = {refresh: vi.fn(async () => view),
    setEnabled: vi.fn(async () => ({...view, accounts: [{...row, enabled:false}]})),
    redeemReset: vi.fn(() => new Promise<typeof view>(resolve => { finish = resolve as unknown as typeof finish; })),
  } as unknown as UsageTransport;
  const store = new UsageStore(api);
  await store.refresh();
  const spending = store.redeemReset(1, "v1", "request-a");
  await store.setEnabled("codex", false, 1);
  finish({outcome:"reset", dashboard:view});
  await spending;
  expect(store.snapshot().accounts[0].enabled).toBe(false);
  expect(api.redeemReset).toHaveBeenCalledTimes(1);
});

it.each(["key", "browser-start", "browser-complete"])(
  "requests the first gated quota reading after a successful %s connection", async method => {
    const account: UsageAccount = { provider: method === "key" ? "glm" : "codex", slot: 1, enabled: true, connected: true,
      account_version: "new-login", auth_state: "not_seen", stale: false, windows: [], history: [],
      plan: null, observed_at: null, next_check_at: null, reset_credits: null };
    const connected = {...data, accounts: [account]};
    const measured = {...connected, accounts: [{...account, observed_at: 1500, next_check_at: 1800}]};
    const api = {
      dashboard: vi.fn(async () => connected), refresh: vi.fn(async () => measured),
      connectKey: vi.fn(async () => connected), beginSignIn: vi.fn(async () => ({status:"complete"})),
      completeSignIn: vi.fn(async () => ({status:"complete"})),
    } as unknown as UsageTransport;
    const store = new UsageStore(api);
    if (method === "key") await store.connectKey("glm", 1, "fixture");
    else if (method === "browser-start") await store.beginSignIn("codex", 1);
    else await store.completeSignIn("codex", 1, "fixture-attempt");
    await vi.waitFor(() => expect(store.snapshot().accounts[0]?.observed_at).toBe(1500), {timeout: 500});
    expect(api.refresh).toHaveBeenCalledTimes(1);
  }
);

it("requests a post-login reading even if a previous login's refresh is in flight", async () => {
  let finish!: (value: UsageDashboard) => void;
  const refresh = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(data);
  const store = new UsageStore({refresh, connectKey: vi.fn(async () => data)} as unknown as UsageTransport);
  const previous = store.refresh();
  await store.connectKey("glm", 1, "fixture");
  finish(data);
  await previous;
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2), {timeout: 500});
});

it.each([{slot:1, version:"owner-a"}, {slot:2, version:null}])(
  "carries the confirmed owner through a queued removal in slot $slot", async ({slot, version}) => {
    let release!: (dashboard: UsageDashboard) => void;
    const replacement: UsageAccount = {provider:"glm", slot, connected:true, account_version:"owner-b",
      enabled:true, stale:false, auth_state:"ok", windows:[], history:[], observed_at:null,
      next_check_at:null, plan:null, reset_credits:null};
    const api = {
      setThresholds: () => new Promise<UsageDashboard>(resolve => {release = resolve;}),
      dashboard: vi.fn(async () => ({...data, accounts:[replacement]})),
      removeAccount: vi.fn(async () => { throw new Error("Account changed. Confirm removal again."); }),
    } as unknown as UsageTransport;
    const store = new UsageStore(api);
    const blocked = store.setThresholds(42, 15);
    const removal = store.removeAccount("glm", slot, version);
    await Promise.resolve();
    expect(api.removeAccount).not.toHaveBeenCalled();
    release({...data, accounts:[replacement]});
    await blocked;
    await expect(removal).rejects.toThrow("Account changed. Confirm removal again.");
    expect(api.dashboard).toHaveBeenCalledOnce();
    expect(api.removeAccount).toHaveBeenCalledWith("glm", slot, version);
    expect(store.snapshot().accounts[0].account_version).toBe("owner-b");
  }
);

it.each([true, false])("returns cancelSignIn in_flight=%s status from transport", async inFlight => {
  const api = {
    cancelSignIn: vi.fn(async () => ({ status: "cancelled" as const, in_flight: inFlight })),
  } as unknown as UsageTransport;
  const store = new UsageStore(api);
  const result = await store.cancelSignIn("agy", 1, "flow-1");
  expect(result).toEqual({ status: "cancelled", in_flight: inFlight });
  expect(api.cancelSignIn).toHaveBeenCalledWith("agy", 1, "flow-1");
});

it("preserves available vs unavailable active-agent inventory across success, empty, malformed, rejected, and missing transport", async () => {
  const agents = [
    { name: "quartz", agentId: "a_quartz", sessionId: "s_quartz", presence: "online", project: "lens" },
    { name: "sage", agentId: "a_sage", sessionId: "s_sage", presence: "busy", project: "" },
  ];
  const api = {
    listActiveAgents: vi.fn()
      .mockResolvedValueOnce({ status: "available", agents })
      .mockResolvedValueOnce({ status: "available", agents: [] })
      .mockResolvedValueOnce({ status: "unavailable", reason: "gateway_unavailable", agents: [] })
      .mockResolvedValueOnce({ agents: [] })
      .mockRejectedValueOnce(new Error("offline")),
  } as unknown as UsageTransport;
  const store = new UsageStore(api);
  await expect(store.listActiveAgents("claude")).resolves.toEqual({ status: "available", agents });
  expect(api.listActiveAgents).toHaveBeenCalledWith("claude");
  await expect(store.listActiveAgents("claude")).resolves.toEqual({ status: "available", agents: [] });
  await expect(store.listActiveAgents("claude")).resolves.toEqual({
    status: "unavailable",
    reason: "gateway_unavailable",
    agents: [],
  });
  await expect(store.listActiveAgents("claude")).resolves.toEqual({
    status: "unavailable",
    reason: "invalid_response",
    agents: [],
  });
  await expect(store.listActiveAgents("claude")).resolves.toEqual({
    status: "unavailable",
    reason: "request_failed",
    agents: [],
  });

  const unavailableStore = new UsageStore(null);
  await expect(unavailableStore.listActiveAgents("claude")).resolves.toEqual({
    status: "unavailable",
    reason: "port_unavailable",
    agents: [],
  });
});
