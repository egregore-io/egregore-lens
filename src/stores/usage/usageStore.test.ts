import { describe, expect, it, vi } from "vitest";
import { UsageStore } from "./usageStore";
import type { UsageAccount, UsageDashboard, UsageTransport } from "@/runtime/types/usage";

const data: UsageDashboard = { accounts: [], warn: 40, alert: 15 };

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
      provider: "codex", slot: 1, enabled: true, stale: false, auth_state: "ok", windows: [],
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
    expect(store).not.toHaveProperty("resetCodex");
  });
});
