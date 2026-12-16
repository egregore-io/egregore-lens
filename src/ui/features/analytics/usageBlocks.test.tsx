// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LensAnalyticsRuntime } from "@/runtime";
import { AgentUsageCard } from "./AgentUsageCard";
import { TicketUsageFold } from "./TicketUsageFold";
import { ProjectModelUsage } from "./ProjectModelUsage";
import { TeamUsageCells, teamUsageFrom } from "./TeamUsage";
import { createFixtureAnalytics, fixtureSummary } from "./analyticsFixtures";
import { requestPaneActivation } from "@/ui/workbench/routing/paneActivation";

vi.mock("@/ui/workbench/routing/paneActivation", () => ({ requestPaneActivation: vi.fn() }));

afterEach(cleanup);

function spied(opts: Parameters<typeof createFixtureAnalytics>[0] = {}): LensAnalyticsRuntime {
  const base = createFixtureAnalytics(opts);
  return {
    summary: vi.fn(base.summary),
    agentUsage: vi.fn(base.agentUsage),
    ticketUsage: vi.fn(base.ticketUsage),
    requestLog: vi.fn(base.requestLog),
    getConfig: vi.fn(base.getConfig),
    setConfig: vi.fn(base.setConfig),
  };
}

describe("Ticket details · Usage fold", () => {
  it("shows the ticket's totals, review rounds and per-agent split", async () => {
    const api = spied();
    render(<TicketUsageFold api={api} ticketRef="T-1626" ticketTitle="Per-agent analytics" />);
    await screen.findByTestId("tu-tokens");
    expect(api.ticketUsage).toHaveBeenCalledWith(expect.objectContaining({ ticketRef: "T-1626" }));
    expect(screen.getByTestId("tu-tokens").textContent).toBe("Tokens6.8M");
    expect(screen.getByTestId("tu-cost").textContent).toBe("Est. cost$58.10");
    expect(screen.getByTestId("tu-active").textContent).toBe("Active turn time7h 50m");
    expect(screen.getByTestId("tu-rounds").textContent).toBe("Review rounds2 1 held");
    // Rounds in order, whatever order the timeline arrives in.
    expect(screen.getAllByText(/^Round \d/).map((el) => el.textContent)).toEqual(["Round 1 · Held", "Round 2 · Passed"]);
    const agents = screen.getAllByTestId("tu-agent");
    expect(agents.map((a) => a.textContent)).toEqual([
      "kernelBuilder4.1M · 4h 46m$39.202 models",
      "runnerReviewer1.9M · 1h 58m$12.602 review verdicts",
      "OrbitUI builder800K · 1h 06m$6.301 model",
    ]);
    // Summary count and no ticket number anywhere.
    expect(screen.getAllByText("6.8M")).toHaveLength(2);
    expect(document.body.textContent).not.toContain("T-1626");

    fireEvent.click(screen.getByRole("button", { name: /View in analytics/ }));
    expect(requestPaneActivation).toHaveBeenCalledWith("context_explorer");
  });

  it("says when the ticket has no usage or the proxy log is missing", async () => {
    render(<TicketUsageFold api={spied({ empty: true })} ticketRef="T-1" />);
    await screen.findByText("No proxy usage recorded on this ticket yet.");
    cleanup();
    render(<TicketUsageFold api={spied({ proxyMissing: true })} ticketRef="T-1" />);
    await screen.findByText(/Proxy log unavailable/);
    cleanup();
    const { container } = render(<TicketUsageFold api={null} ticketRef="T-1" />);
    expect(container.textContent).toBe("");
  });
});

describe("Project team usage", () => {
  it("draws each row's sparkline from dailyTokens and matches agents by id, then name", () => {
    const summary = fixtureSummary({ window: "7d", projectId: "p_lens" });
    const team = teamUsageFrom(summary.byAgent);
    const analyst = summary.byAgent.find((a) => a.agentName === "kernel")!;
    expect(team.forAgent("a_kernel", null)).toEqual(expect.objectContaining({ dailyTokens: analyst.dailyTokens }));
    expect(team.forAgent("unknown-target", "Kernel")?.tokens).toBe(analyst.totals.totalTokens);
    // An unknown agent reads as no usage, not missing.
    expect(team.forAgent("x", "y")).toEqual(expect.objectContaining({ tokens: 0 }));
    expect(team.forAgent("x", "y")).toBe(team.forAgent("z", "w"));

    render(<TeamUsageCells usage={team.forAgent("a_kernel", null)!} name="kernel" />);
    const cells = screen.getByTestId("team-usage-cells");
    const spark = within(cells).getByRole("img", { name: "kernel tokens per day, last 7 days" });
    expect(spark.getAttribute("data-points")).toBe(analyst.dailyTokens.join(","));
    expect(analyst.dailyTokens).toHaveLength(7);
    expect(cells.textContent).toBe("12.7M11h 05m");
  });
});

describe("Project Statistics · Model usage", () => {
  it("reads project-attributed usage for the statistics period", async () => {
    const api = spied();
    render(<ProjectModelUsage api={api} projectId="p_lens" projectName="Egregore Lens" days={14} timezone="UTC" />);
    await screen.findByLabelText("Tokens per day");
    expect(api.summary).toHaveBeenCalledWith(expect.objectContaining({ window: "14d", projectId: "p_lens" }));
    const summary = fixtureSummary({ window: "14d", projectId: "p_lens" });
    const card = screen.getByTestId("project-model-usage");
    expect(within(card).getByText(summary.totals.requests.toLocaleString("en-US"))).toBeTruthy();
    expect(within(screen.getByLabelText("Tokens per day")).getAllByTitle(/tokens$/)).toHaveLength(14);
    expect(within(card).getByText("Unattributed usage")).toBeTruthy();
  });

  it("separates a missing proxy log from a project with no usage", async () => {
    render(<ProjectModelUsage api={spied({ proxyMissing: true })} projectId="p" projectName="Atlas" days={7} timezone="UTC" />);
    await screen.findByText(/Proxy log unavailable/);
    cleanup();
    render(<ProjectModelUsage api={spied({ empty: true })} projectId="p" projectName="Atlas" days={7} timezone="UTC" />);
    await screen.findByText("No proxy requests attributed to Atlas in this period.");
  });
});

describe("Session Brief usage card", () => {
  it("switches range, disables 90d and shows the agent's daily budget", async () => {
    const api = spied();
    render(<AgentUsageCard api={api} agentId="a_orbit" agentName="Orbit" />);
    await screen.findByText("Hourly");
    expect(api.agentUsage).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "a_orbit", window: "24h" }));
    expect(screen.getByText("1.72M")).toBeTruthy();
    expect(screen.getByText("56% of daily")).toBeTruthy();
    const range = screen.getByRole("group", { name: "Range" });
    expect((within(range).getByRole("button", { name: "90d" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(range).getByRole("button", { name: "7d" }));
    await screen.findByText("Daily");
    expect(api.agentUsage).toHaveBeenLastCalledWith(expect.objectContaining({ window: "7d" }));
    expect(screen.getByText("11.1M")).toBeTruthy();
    // No Nexus role on the brief.
    expect(screen.queryByText("UI builder")).toBeNull();
  });

  it("shows a dash and No price for an unpriced agent", async () => {
    render(<AgentUsageCard api={spied()} agentId="a_prism" agentName="prism" initialWindow="7d" />);
    await screen.findByText("Daily");
    expect(screen.getByTestId("agent-usage-spend").textContent).toBe("Est. spend—");
    expect(screen.getByText("No price")).toBeTruthy();
  });

  it("deep-links to the checker filtered to the agent", async () => {
    render(<AgentUsageCard api={spied()} agentId="a_orbit" agentName="Orbit" />);
    await screen.findByText("Hourly");
    fireEvent.click(screen.getByRole("button", { name: /View in analytics/ }));
    await waitFor(() => expect(requestPaneActivation).toHaveBeenCalledWith("context_explorer"));
  });
});
