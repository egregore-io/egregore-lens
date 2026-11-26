import { describe, expect, it, vi } from "vitest";
import { UsageStore } from "./usageStore";
import type { UsageDashboard, UsageTransport } from "@/runtime/types/usage";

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

  it("retries an uncertain credit spend with the same operation identity", async () => {
    const redeem = vi.fn().mockRejectedValueOnce(new Error("lost")).mockResolvedValue("alreadyRedeemed");
    const store = new UsageStore({ redeem, dashboard: async () => data } as unknown as UsageTransport);
    await expect(store.resetCodex()).rejects.toThrow();
    expect(await store.resetCodex()).toBe("alreadyRedeemed");
    expect(redeem.mock.calls[0]).toEqual(redeem.mock.calls[1]);
  });
});
