// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { buildFeatures } = vi.hoisted(() => ({
  buildFeatures: { egregoreChatEnabled: true, paneSplittingEnabled: true },
}));
vi.mock("@/lib/buildFeatures", () => buildFeatures);

import type { LensAnalyticsRuntime } from "@/runtime";
import { AnalyticsChecker, trendRows } from "./AnalyticsChecker";
import { createFixtureAnalytics, fixtureSummary } from "./analyticsFixtures";
import { openAnalytics } from "./analyticsLink";
import { formatTokens, formatUsd } from "./analyticsFormat";
import { REQUEST_LOG_PAGE } from "./RequestLog";

vi.mock("@/ui/workbench/routing/paneActivation", () => ({ requestPaneActivation: vi.fn() }));

afterEach(() => {
  cleanup();
  buildFeatures.egregoreChatEnabled = true;
});

function spied(opts: Parameters<typeof createFixtureAnalytics>[0] = {}) {
  const base = createFixtureAnalytics(opts);
  const api: LensAnalyticsRuntime = {
    summary: vi.fn(base.summary),
    agentUsage: vi.fn(base.agentUsage),
    ticketUsage: vi.fn(base.ticketUsage),
    requestLog: vi.fn(base.requestLog),
    getConfig: vi.fn(base.getConfig),
    setConfig: vi.fn(base.setConfig),
  };
  return api;
}

const metric = (name: string) => screen.getByTestId(`an-metric-${name}`);

describe("Analytics Checker", () => {
  it("switches the window, including 90d as weekly buckets", async () => {
    const api = spied();
    render(<AnalyticsChecker api={api} onSource={vi.fn()} />);
    await screen.findByText("50M");
    expect(api.summary).toHaveBeenLastCalledWith(expect.objectContaining({ window: "7d" }));

    const range = screen.getByRole("group", { name: "Range" });
    fireEvent.click(within(range).getByRole("button", { name: "30d" }));
    await waitFor(() => expect(api.summary).toHaveBeenLastCalledWith(expect.objectContaining({ window: "30d" })));
    const month = formatTokens(fixtureSummary({ window: "30d" }).totals.totalTokens);
    await waitFor(() => expect(within(metric("tokens")).getByText(month)).toBeTruthy());

    fireEvent.click(within(range).getByRole("button", { name: "24h" }));
    await waitFor(() => expect(api.summary).toHaveBeenLastCalledWith(expect.objectContaining({ window: "24h" })));

    const ninety = within(range).getByRole("button", { name: "90d" }) as HTMLButtonElement;
    expect(ninety.disabled).toBe(false);
    expect(ninety.title).toBe("");
    fireEvent.click(ninety);
    await waitFor(() => expect(api.summary).toHaveBeenLastCalledWith(expect.objectContaining({ window: "90d" })));
    const quarter = fixtureSummary({ window: "90d" });
    await waitFor(() => expect(within(metric("tokens")).getByText(formatTokens(quarter.totals.totalTokens))).toBeTruthy());
    expect(screen.getByRole("heading", { name: "Tokens · Weekly" })).toBeTruthy();
  });

  it("labels 90d buckets by week start, with the week's days on hover", () => {
    const series = fixtureSummary({ window: "90d" }).series;
    expect(series).toHaveLength(13);
    const rows = trendRows(series, "90d", false);
    const first = new Date(series[0].bucketStartMs);
    const short = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
    expect(rows[0].label).toBe(short(first));
    const end = new Date(series[0].bucketStartMs + 6 * 86_400_000);
    expect(rows[0].title?.split("\n")[0]).toBe(`${short(first)} – ${short(end)}`);
    expect(rows[12].title).not.toMatch(/today, partial/);
  });

  it("shows a dash, never $0.00, for unpriced usage", async () => {
    const api = spied();
    render(<AnalyticsChecker api={api} onSource={vi.fn()} initialFocus={{ agentId: "a_proctor", agentName: "proctor" }} />);
    await waitFor(() => expect(within(metric("tokens")).getByText("1.02M")).toBeTruthy());
    expect(api.summary).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "a_proctor" }));
    expect(within(metric("est-spend")).getByText("—")).toBeTruthy();
    expect(within(metric("est-spend")).getByText("No price")).toBeTruthy();
    expect(screen.getByText(/No model price set/)).toBeTruthy();
    expect(screen.queryByText("$0.00")).toBeNull();
    // Clearing the agent chip reads the whole fleet again.
    fireEvent.click(screen.getByRole("button", { name: "Clear filter proctor" }));
    await waitFor(() => expect(api.summary).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: null })));
  });

  it("tells a missing proxy log apart from an empty one", async () => {
    render(<AnalyticsChecker api={spied({ proxyMissing: true })} onSource={vi.fn()} />);
    await screen.findByText("Proxy log unavailable");
    expect(screen.getByText("Proxy unavailable")).toBeTruthy();
    cleanup();

    render(<AnalyticsChecker api={spied({ empty: true })} onSource={vi.fn()} />);
    await screen.findByText("No proxy usage yet");
    expect(screen.queryByText("Proxy log unavailable")).toBeNull();
    expect(within(screen.getByLabelText("Sources")).getByText("Proxy")).toBeTruthy();
    cleanup();

    render(<AnalyticsChecker api={spied({ boardMissing: true })} onSource={vi.fn()} />);
    await screen.findByText("Action Board unavailable");
  });

  it("pages the body-free request log", async () => {
    const api = spied({ logRows: 60 });
    render(<AnalyticsChecker api={api} onSource={vi.fn()} />);
    await screen.findByText("50M");
    fireEvent.click(screen.getByRole("tab", { name: "Request log" }));
    await waitFor(() => expect(screen.getAllByTestId("an-log-row")).toHaveLength(REQUEST_LOG_PAGE));
    expect(screen.getByTestId("an-log-range").textContent).toBe("1–25 of 60");
    expect(screen.queryByRole("group", { name: "Range" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Older/ }));
    await waitFor(() => expect(screen.getByTestId("an-log-range").textContent).toBe("26–50 of 60"));
    expect(api.requestLog).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 25, limit: 25 }));
    fireEvent.click(screen.getByRole("button", { name: /Older/ }));
    await waitFor(() => expect(screen.getByTestId("an-log-range").textContent).toBe("51–60 of 60"));
    expect(screen.queryByRole("button", { name: /Older/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Newer/ }));
    await waitFor(() => expect(screen.getByTestId("an-log-range").textContent).toBe("26–50 of 60"));

    // A filter starts again from the newest page.
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "error" } });
    await waitFor(() =>
      expect(api.requestLog).toHaveBeenLastCalledWith(expect.objectContaining({ statusClass: "error", offset: 0 })),
    );
    // The unpriced request shows a dash.
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "all" } });
    await waitFor(() => expect(screen.getAllByTestId("an-log-row").length).toBe(25));
    const researcher = screen.getAllByTestId("an-log-row").find((row) => row.textContent?.includes("proctor"))!;
    expect(researcher.textContent).toContain("—");
  });

  it("saves prices and budgets through set_config and refuses a bad amount", async () => {
    const api = spied();
    render(<AnalyticsChecker api={api} onSource={vi.fn()} />);
    await screen.findByText("50M");
    fireEvent.click(screen.getByRole("button", { name: "Prices and budgets" }));
    await screen.findByText("Prices · USD per 1M tokens");
    expect(api.getConfig).toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Limit for smith"), { target: { value: "-4" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Enter a positive amount")).toBeTruthy();
    expect(api.setConfig).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Limit for smith"), { target: { value: "30" } });
    fireEvent.change(screen.getByLabelText("Input price for qwen3-coder"), { target: { value: "0.4" } });
    fireEvent.change(screen.getByLabelText("Output price for qwen3-coder"), { target: { value: "1.2" } });
    fireEvent.change(screen.getByLabelText("Alert percent"), { target: { value: "75" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove Egregore Lens" }));
    const summaryCalls = vi.mocked(api.summary).mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    await screen.findByText("Saved");
    expect(api.setConfig).toHaveBeenCalledTimes(1);
    const saved = vi.mocked(api.setConfig).mock.calls[0][0];
    expect(saved.budgets.map((b) => [b.label, b.limitUsd, b.warnAtPct])).toEqual([
      ["Lens UI", 120, 75],
      ["smith", 30, 75],
    ]);
    // Unchanged built-in prices carry no override; the newly priced local model does.
    expect(saved.modelPriceOverrides).toEqual({
      "qwen3-coder": {
        inputPerMillionUsd: 0.4,
        outputPerMillionUsd: 1.2,
        cacheReadPerMillionUsd: 0,
        cacheCreationPerMillionUsd: 0,
        source: "custom",
      },
    });
    // The checker reads the summary again with the new settings.
    await waitFor(() => expect(vi.mocked(api.summary).mock.calls.length).toBeGreaterThan(summaryCalls));
  });

  it("renders budgets and alerts, with no Work tab or ticket grouping", async () => {
    render(<AnalyticsChecker api={spied()} onSource={vi.fn()} />);
    await screen.findByText("50M");
    // Alerts strip on the overview: Over and the warning.
    const strip = screen.getByRole("list", { name: "Budget alerts" });
    expect(within(strip).getByText("Over")).toBeTruthy();
    expect(within(strip).getByText(`${formatUsd(135)} / ${formatUsd(120)}`)).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Budgets" }));
    expect(screen.getAllByTestId("an-budget-row")).toHaveLength(5);
    expect(screen.getByText("Alert line at 80%")).toBeTruthy();
    expect(screen.getByText(/crossed weekly budget/)).toBeTruthy();

    // Nexus is the broker: model and agent usage only.
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Overview", "Spend", "Budgets", "Request log"]);
    expect(screen.queryByRole("tab", { name: "Work" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Spend" }));
    const groups = within(screen.getByRole("group", { name: "Group by" })).getAllByRole("button");
    expect(groups.map((b) => b.textContent)).toEqual(["Model", "Agent"]);
    expect(document.body.textContent).not.toMatch(/Per-agent and per-ticket analytics|Review rounds|Episode/);
  });

  it("lands an old Work focus on Overview and drops the ticket", async () => {
    const api = spied();
    render(<AnalyticsChecker api={api} onSource={vi.fn()} initialFocus={{ tab: "work", group: "Ticket", ticketRef: "T-1626" } as never} />);
    await screen.findByText("50M");
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    expect(api.summary).toHaveBeenLastCalledWith(expect.not.objectContaining({ ticketRef: "T-1626" }));
    expect(screen.queryByRole("button", { name: /Clear filter/ })).toBeNull();

    // A held or late deep link to the old tab does the same.
    fireEvent.click(screen.getByRole("tab", { name: "Spend" }));
    act(() => openAnalytics({ tab: "work", group: "Review rounds", ticketRef: "T-1580" } as never));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true"));
    expect(screen.queryByRole("button", { name: /Clear filter/ })).toBeNull();
  });

  it("follows a deep link from usage elsewhere", async () => {
    const api = spied();
    const onSource = vi.fn();
    render(<AnalyticsChecker api={api} onSource={onSource} />);
    await screen.findByText("50M");
    act(() => openAnalytics({ tab: "spend", group: "Agent", projectId: "p_lens", projectName: "Egregore Lens" }));
    await waitFor(() => expect(api.summary).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: "p_lens" })));
    expect(screen.getByRole("button", { name: "Clear filter Egregore Lens" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Spend" }).getAttribute("aria-selected")).toBe("true");
    expect(within(screen.getByRole("group", { name: "Group by" })).getByRole("button", { name: "Agent" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Egregore Context" }));
    expect(onSource).toHaveBeenCalledWith("egregore");
  });

  it("hides the legacy source choice when the switch is off while keeping Analytics", async () => {
    buildFeatures.egregoreChatEnabled = false;
    const api = spied();
    render(<AnalyticsChecker api={api} onSource={vi.fn()} />);
    await screen.findByText("50M");
    expect(screen.getByRole("button", { name: "Analytics (Proxy + All)" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Egregore Context" })).toBeNull();

    cleanup();
    render(<AnalyticsChecker api={null} onSource={vi.fn()} />);
    expect(screen.getByText("Analytics isn't available here")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Egregore Context" })).toBeNull();
  });

  it("is honest when the runtime has no analytics", () => {
    render(<AnalyticsChecker api={null} onSource={vi.fn()} />);
    expect(screen.getByText("Analytics isn't available here")).toBeTruthy();
  });

  it("uses only real summary fields for the totals", async () => {
    const summary = fixtureSummary({ window: "7d" });
    render(<AnalyticsChecker api={spied()} onSource={vi.fn()} />);
    await screen.findByText("50M");
    expect(within(metric("requests")).getByText(summary.totals.requests.toLocaleString("en-US"))).toBeTruthy();
    expect(within(metric("est-spend")).getByText(formatUsd(summary.totals.costUsd))).toBeTruthy();
    expect(within(metric("est-spend")).getByText("Some requests unpriced")).toBeTruthy();
    expect(within(metric("active-time")).getByText("Across active turns")).toBeTruthy();
  });
});
