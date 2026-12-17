import { describe, expect, it, vi } from "vitest";
import * as transport from "../transports/nativeBackend";
import {
  getAnalyticsAgentUsage,
  getAnalyticsConfig,
  getAnalyticsRequestLog,
  getAnalyticsSummary,
  getAnalyticsTicketUsage,
  setAnalyticsConfig,
  type AnalyticsConfig,
} from "./tauriAnalytics";

describe("tauriAnalytics IPC contract", () => {
  it("invokes analytics.* backend commands and strips nullish optional filters", async () => {
    const spy = vi.spyOn(transport, "invokeBackend").mockResolvedValue({} as never);

    await getAnalyticsSummary({ window: "7d", projectId: "proj_1", agentId: null, role: undefined });
    expect(spy).toHaveBeenLastCalledWith("analytics.summary", { window: "7d", projectId: "proj_1" });

    await getAnalyticsSummary({ window: "90d" });
    expect(spy).toHaveBeenLastCalledWith("analytics.summary", { window: "90d" });

    await getAnalyticsAgentUsage({ agentName: "kernel", window: "24h" });
    expect(spy).toHaveBeenLastCalledWith("analytics.agent_usage", { agentName: "kernel", window: "24h" });

    await getAnalyticsAgentUsage({ agentName: "kernel", window: "90d" });
    expect(spy).toHaveBeenLastCalledWith("analytics.agent_usage", { agentName: "kernel", window: "90d" });

    await getAnalyticsTicketUsage({ ticketRef: "T-1626" });
    expect(spy).toHaveBeenLastCalledWith("analytics.ticket_usage", { ticketRef: "T-1626" });

    await getAnalyticsRequestLog({ window: "7d", statusClass: "error", limit: 50, offset: 0 });
    expect(spy).toHaveBeenLastCalledWith("analytics.request_log", {
      window: "7d",
      statusClass: "error",
      limit: 50,
      offset: 0,
    });

    await getAnalyticsConfig();
    expect(spy).toHaveBeenLastCalledWith("analytics.get_config", {});

    const cfg: AnalyticsConfig = {
      version: 1,
      currency: "USD",
      activeTurnIdleGapMs: 300_000,
      intraTurnCallGapMs: 60_000,
      modelPriceOverrides: {},
      budgets: [],
    };
    await setAnalyticsConfig(cfg);
    expect(spy).toHaveBeenLastCalledWith("analytics.set_config", { config: cfg });

    spy.mockRestore();
  });
});
