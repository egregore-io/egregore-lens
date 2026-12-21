// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnalyticsRequestLogResult, AnalyticsSummaryResult, LensAnalyticsRuntime } from "@/runtime";
import { AnalyticsChecker } from "./AnalyticsChecker";
import { createFixtureAnalytics, fixtureRequestLog, fixtureSummary } from "./analyticsFixtures";
import { formatTokens } from "./analyticsFormat";
import {
  ANALYTICS_CACHE_STORAGE_KEY,
  invalidateAnalyticsCache,
  markPersistentAnalyticsApi,
} from "./useAnalytics";

vi.mock("@/ui/workbench/routing/paneActivation", () => ({ requestPaneActivation: vi.fn() }));

beforeEach(() => {
  window.localStorage.removeItem(ANALYTICS_CACHE_STORAGE_KEY);
});

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(ANALYTICS_CACHE_STORAGE_KEY);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockApi(overrides: Partial<LensAnalyticsRuntime> = {}): LensAnalyticsRuntime {
  const base = createFixtureAnalytics();
  return {
    summary: vi.fn(overrides.summary ?? base.summary),
    agentUsage: vi.fn(overrides.agentUsage ?? base.agentUsage),
    ticketUsage: vi.fn(overrides.ticketUsage ?? base.ticketUsage),
    requestLog: vi.fn(overrides.requestLog ?? base.requestLog),
    getConfig: vi.fn(overrides.getConfig ?? base.getConfig),
    setConfig: vi.fn(overrides.setConfig ?? base.setConfig),
  };
}

describe("Analytics SWR cache", () => {
  it("shows cached summary on frame 1 with Updating badge on reopen, then reconciles fresh data", async () => {
    const first = fixtureSummary({ window: "7d" });
    const updated: AnalyticsSummaryResult = {
      ...first,
      totals: { ...first.totals, totalTokens: 77_000_000, requests: first.totals.requests + 12 },
    };

    const secondLoad = deferred<AnalyticsSummaryResult>();
    let call = 0;
    const api = makeMockApi({
      summary: async () => {
        call += 1;
        return call === 1 ? first : secondLoad.promise;
      },
    });

    // First open populates the derived cache.
    const { unmount } = render(<AnalyticsChecker api={api} onSource={vi.fn()} />);
    await screen.findByText(formatTokens(first.totals.totalTokens));
    expect(screen.queryByTestId("an-updating-badge")).toBeNull();
    unmount();

    // Reopen while live refresh is still in flight: cached numbers appear synchronously on frame 1!
    render(<AnalyticsChecker api={api} onSource={vi.fn()} />);
    expect(within(screen.getByTestId("an-metric-tokens")).getByText(formatTokens(first.totals.totalTokens))).toBeTruthy();
    expect(screen.getByTestId("an-updating-badge").textContent).toBe("Updating…");

    // When background refresh completes, numbers update and Updating… clears.
    await act(async () => {
      secondLoad.resolve(updated);
    });
    await waitFor(() =>
      expect(within(screen.getByTestId("an-metric-tokens")).getByText(formatTokens(updated.totals.totalTokens))).toBeTruthy(),
    );
    expect(screen.queryByTestId("an-updating-badge")).toBeNull();
  });

  it("hydrates synchronously from localStorage across a simulated restart and recovers from corrupt storage", async () => {
    const first = fixtureSummary({ window: "7d" });
    const api1 = makeMockApi({ summary: async () => first });
    markPersistentAnalyticsApi(api1);

    const { unmount } = render(<AnalyticsChecker api={api1} onSource={vi.fn()} />);
    await screen.findByText(formatTokens(first.totals.totalTokens));
    expect(window.localStorage.getItem(ANALYTICS_CACHE_STORAGE_KEY)).toBeTruthy();
    unmount();

    // Brand-new API instance (simulates full Lens restart) with pending live read.
    const pending = deferred<AnalyticsSummaryResult>();
    const api2 = makeMockApi({ summary: () => pending.promise });
    markPersistentAnalyticsApi(api2);

    const secondResult = render(<AnalyticsChecker api={api2} onSource={vi.fn()} />);
    expect(within(screen.getByTestId("an-metric-tokens")).getByText(formatTokens(first.totals.totalTokens))).toBeTruthy();
    expect(screen.getByTestId("an-updating-badge")).toBeTruthy();
    secondResult.unmount();

    // Corrupt localStorage payload recovers cleanly without throwing.
    window.localStorage.setItem(ANALYTICS_CACHE_STORAGE_KEY, "{broken json");
    const api3 = makeMockApi({ summary: async () => first });
    markPersistentAnalyticsApi(api3);
    render(<AnalyticsChecker api={api3} onSource={vi.fn()} />);
    await screen.findByText(formatTokens(first.totals.totalTokens));
    expect(window.localStorage.getItem(ANALYTICS_CACHE_STORAGE_KEY)).toContain('"v":1');
  });

  it("reopens Request log synchronously from cache with Updating badge while refreshing", async () => {
    const firstLog: AnalyticsRequestLogResult = {
      ...fixtureRequestLog({ window: "7d", limit: 25, offset: 0 }),
      totalCount: 30,
    };
    const refreshedLog: AnalyticsRequestLogResult = { ...firstLog, totalCount: 35 };
    const secondLog = deferred<AnalyticsRequestLogResult>();
    let logCalls = 0;

    const api = makeMockApi({
      requestLog: async () => {
        logCalls += 1;
        return logCalls === 1 ? firstLog : secondLog.promise;
      },
    });

    const { unmount } = render(<AnalyticsChecker api={api} onSource={vi.fn()} initialFocus={{ tab: "requests" }} />);
    await waitFor(() => expect(screen.getByTestId("an-log-range").textContent).toBe("1–25 of 30"));
    unmount();

    // Reopen directly on Request log: rows paint on frame 1 with Updating…
    render(<AnalyticsChecker api={api} onSource={vi.fn()} initialFocus={{ tab: "requests" }} />);
    expect(screen.getByTestId("an-log-range").textContent).toBe("1–25 of 30");
    expect(screen.getByTestId("an-log-updating").textContent).toBe("Updating…");

    await act(async () => {
      secondLog.resolve(refreshedLog);
    });
    await waitFor(() => expect(screen.getByTestId("an-log-range").textContent).toBe("1–25 of 35"));
    expect(screen.queryByTestId("an-log-updating")).toBeNull();
  });

  it("invalidates both memory and persistent cache when config is saved", async () => {
    const first = fixtureSummary({ window: "7d" });
    const api = makeMockApi({ summary: async () => first });
    markPersistentAnalyticsApi(api);

    render(<AnalyticsChecker api={api} onSource={vi.fn()} />);
    await screen.findByText(formatTokens(first.totals.totalTokens));
    expect(window.localStorage.getItem(ANALYTICS_CACHE_STORAGE_KEY)).toBeTruthy();

    invalidateAnalyticsCache(api);
    expect(window.localStorage.getItem(ANALYTICS_CACHE_STORAGE_KEY)).toBeNull();
  });
});
