// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LensAnalyticsRuntime } from "@/runtime";
import { AnalyticsChecker } from "./AnalyticsChecker";
import { createFixtureAnalytics, fixtureSummary } from "./analyticsFixtures";
import { openAnalytics } from "./analyticsLink";
import { formatTokens, formatUsd } from "./analyticsFormat";
import { REQUEST_LOG_PAGE } from "./RequestLog";

vi.mock("@/ui/workbench/routing/paneActivation", () => ({ requestPaneActivation: vi.fn() }));

afterEach(cleanup);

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
  it("switches the window and keeps 90d visible but disabled until the engine supports it", async () => {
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
    expect(ninety.disabled).toBe(true);
    expect(ninety.title).toBe("Needs a newer analytics engine");
    const calls = vi.mocked(api.summary).mock.calls.length;
    fireEvent.click(ninety);
    expect(vi.mocked(api.summary).mock.calls.length).toBe(calls);
    expect(vi.mocked(api.summary).mock.calls.some(([args]) => (args?.window as string) === "90d")).toBe(false);
  });

  it("shows a dash, never $0.00, for unpriced usage", async () => {
    const api = spied();
    render(<AnalyticsChecker api={api} onSource={vi.fn()} initialFocus={{ agentId: "a_prism", agentName: "prism" }} />);
    await waitFor(() => expect(within(metric("tokens")).getByText("1.02M")).toBeTruthy());
    expect(api.summary).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "a_prism" }));
    expect(within(metric("est-spend")).getByText("—")).toBeTruthy();
    expect(within(metric("est-spend")).getByText("No price")).toBeTruthy();
    expect(screen.getByText(/No model price set/)).toBeTruthy();
    expect(screen.queryByText("$0.00")).toBeNull();
    // Clearing the agent chip reads the whole fleet again.
    fireEvent.click(screen.getByRole("button", { name: "Clear filter prism" }));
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
    fireEvent.click(screen.getByRole("tab", { name: "Work" }));
    await screen.findByText(/Action Board unavailable: tickets and review rounds/);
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
    const researcher = screen.getAllByTestId("an-log-row").find((row) => row.textContent?.includes("prism"))!;
    expect(researcher.textContent).toContain("—");
  });

  it("saves prices and budgets through set_config and refuses a bad amount", async () => {
    const api = spied();
    render(<AnalyticsChecker api={api} onSource={vi.fn()} />);
    await screen.findByText("50M");
    fireEvent.click(screen.getByRole("button", { name: "Prices and budgets" }));
    await screen.findByText("Prices · USD per 1M tokens");
    expect(api.getConfig).toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Limit for runner"), { target: { value: "-4" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Enter a positive amount")).toBeTruthy();
    expect(api.setConfig).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Limit for runner"), { target: { value: "30" } });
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
      ["runner", 30, 75],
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

  it("renders budgets, alerts and the Work breakdown without ticket numbers", async () => {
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

    fireEvent.click(screen.getByRole("tab", { name: "Work" }));
    expect(screen.getByText("Per-agent and per-ticket analytics from proxy usage")).toBeTruthy();
    expect(screen.getByText("Unattributed")).toBeTruthy();
    expect(screen.getByLabelText("2 held, 1 passed")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/T-\d+/);
    fireEvent.click(screen.getByRole("button", { name: "Review rounds" }));
    expect(screen.getByText("18 rounds · 12 passed · 6 held")).toBeTruthy();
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
