// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LensAnalyticsRuntime } from "@/runtime";
import { AgentUsageCard } from "./AgentUsageCard";
import { TicketAnalyticsLink } from "./TicketAnalyticsLink";
import { ProjectModelUsage } from "./ProjectModelUsage";
import { TeamUsageCells, teamUsageFrom } from "./TeamUsage";
import { createFixtureAnalytics, fixtureSummary } from "./analyticsFixtures";
import { requestPaneActivation } from "@/ui/workbench/routing/paneActivation";
import { ProjectWorkUsage } from "./ProjectWorkUsage";
import { openProjectWork, projectWorkViewRef, takePendingProjectWork } from "./projectWorkLink";

vi.mock("@/ui/workbench/routing/paneActivation", () => ({ requestPaneActivation: vi.fn() }));
const navigation = vi.hoisted(() => ({ to: vi.fn(), current: true as boolean }));
vi.mock("@/stores/workbench/navigation/NavigationProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/workbench/navigation/NavigationProvider")>()),
  useNavigationOptional: () => (navigation.current ? navigation : null),
}));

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

describe("Ticket details · Analytics link", () => {
  it("shows only a link and opens Projects analytics (Work, by ticket) on the ticket's project", () => {
    const api = spied();
    const work = vi.fn();
    const nexus = vi.fn();
    window.addEventListener("lens:project-work-focus", (e) => work((e as CustomEvent).detail));
    window.addEventListener("lens:analytics-focus", (e) => nexus((e as CustomEvent).detail));
    render(<TicketAnalyticsLink api={api} ticketRef="T-1626" ticketTitle="Per-agent analytics" projectId="p_lens" />);
    expect(api.ticketUsage).not.toHaveBeenCalled();
    expect(screen.queryByText("Usage")).toBeNull();
    expect(document.body.textContent).toBe("View in Analytics");
    fireEvent.click(screen.getByRole("button", { name: /View in Analytics/ }));
    expect(work).toHaveBeenCalledWith({ projectId: "p_lens", group: "Ticket", ticketRef: "T-1626", ticketTitle: "Per-agent analytics" });
    expect(navigation.to).toHaveBeenCalledWith(projectWorkViewRef("p_lens"));
    expect(navigation.to).toHaveBeenCalledWith(expect.objectContaining({ params: { projectId: "p_lens" }, subView: { tab: "statistics" } }));
    // Not Nexus Analytics.
    expect(nexus).not.toHaveBeenCalled();
    expect(requestPaneActivation).not.toHaveBeenCalled();
  });

  it("renders nothing without an analytics runtime, a project or navigation", () => {
    const { container } = render(<TicketAnalyticsLink api={null} ticketRef="T-1" projectId="p" />);
    expect(container.textContent).toBe("");
    cleanup();
    expect(render(<TicketAnalyticsLink api={spied()} ticketRef="T-1" projectId={null} />).container.textContent).toBe("");
    cleanup();
    navigation.current = false;
    expect(render(<TicketAnalyticsLink api={spied()} ticketRef="T-1" projectId="p" />).container.textContent).toBe("");
    navigation.current = true;
  });
});

describe("Projects analytics · Work", () => {
  // A link clicked above with no Work view open leaves its focus waiting.
  beforeEach(() => void takePendingProjectWork("p_lens"));
  it("reads this project's usage and groups it by ticket, role, episode and review round", async () => {
    const api = spied();
    render(<ProjectWorkUsage api={api} projectId="p_lens" days={14} timezone="UTC" />);
    const card = screen.getByTestId("project-work-usage");
    await within(card).findByText("Per-agent and per-ticket analytics from proxy usage");
    expect(api.summary).toHaveBeenCalledWith(expect.objectContaining({ window: "14d", projectId: "p_lens", ticketRef: null }));
    const groups = within(card).getByRole("group", { name: "Group by" });
    // No Project grouping: the view is per project (no workspace-level Projects analytics exists).
    expect(within(groups).getAllByRole("button").map((b) => b.textContent)).toEqual(["Ticket", "Role", "Episode", "Review rounds"]);
    expect(within(card).getByText("Unattributed")).toBeTruthy();
    expect(within(card).getByLabelText("2 held, 1 passed")).toBeTruthy();
    expect(card.textContent).not.toMatch(/T-\d+/);
    fireEvent.click(within(groups).getByRole("button", { name: "Role" }));
    expect(within(card).getByText("Project manager")).toBeTruthy();
    fireEvent.click(within(groups).getByRole("button", { name: "Episode" }));
    expect(within(card).getAllByText(/^Episode · /, { selector: ".lens-an-work-name" })).toHaveLength(4);
    fireEvent.click(within(groups).getByRole("button", { name: "Review rounds" }));
    expect(within(card).getByText("18 rounds · 12 passed · 6 held")).toBeTruthy();
  });

  it("focuses the ticket a link names, on mount and when already open", async () => {
    const api = spied();
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    openProjectWork({ projectId: "p_lens", group: "Ticket", ticketRef: "T-1580", ticketTitle: "Gallery images" }, navigation);
    render(<ProjectWorkUsage api={api} projectId="p_lens" days={7} timezone="UTC" />);
    await screen.findByRole("button", { name: "Clear ticket Gallery images" });
    // Brought into sight once its usage is in; the waiting focus is used up.
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    expect(takePendingProjectWork("p_lens")).toBeNull();
    expect(api.summary).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: "p_lens", ticketRef: "T-1580" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear ticket Gallery images" }));
    await waitFor(() => expect(api.summary).toHaveBeenLastCalledWith(expect.objectContaining({ ticketRef: null })));

    // Already open: a ticket link on another group switches back to Ticket.
    fireEvent.click(screen.getByRole("button", { name: "Role" }));
    act(() => openProjectWork({ projectId: "p_lens", group: "Ticket", ticketRef: "T-1544", ticketTitle: "Push lanes" }, navigation));
    await screen.findByRole("button", { name: "Clear ticket Push lanes" });
    expect(screen.getByRole("button", { name: "Ticket" }).getAttribute("aria-pressed")).toBe("true");
    expect(api.summary).toHaveBeenLastCalledWith(expect.objectContaining({ ticketRef: "T-1544" }));

    // Another project's link is not this view's.
    act(() => openProjectWork({ projectId: "p_nexus", ticketRef: "T-1", ticketTitle: "Other" }, navigation));
    expect(screen.queryByRole("button", { name: "Clear ticket Other" })).toBeNull();
  });

  it("says when the Board is missing for tickets and review rounds", async () => {
    render(<ProjectWorkUsage api={spied({ boardMissing: true })} projectId="p_lens" days={7} timezone="UTC" />);
    await screen.findByText(/Action Board unavailable: tickets and review rounds/);
  });
});

describe("Project team usage", () => {
  it("draws each row's sparkline from dailyTokens and matches agents by id, then name", () => {
    const summary = fixtureSummary({ window: "7d", projectId: "p_lens" });
    const team = teamUsageFrom(summary.byAgent);
    const analyst = summary.byAgent.find((a) => a.agentName === "journalist")!;
    expect(team.forAgent("a_journalist", null)).toEqual(expect.objectContaining({ dailyTokens: analyst.dailyTokens }));
    expect(team.forAgent("unknown-target", "Journalist")?.tokens).toBe(analyst.totals.totalTokens);
    // An unknown agent reads as no usage, not missing.
    expect(team.forAgent("x", "y")).toEqual(expect.objectContaining({ tokens: 0 }));
    expect(team.forAgent("x", "y")).toBe(team.forAgent("z", "w"));

    render(<TeamUsageCells usage={team.forAgent("a_journalist", null)!} name="journalist" />);
    const cells = screen.getByTestId("team-usage-cells");
    const spark = within(cells).getByRole("img", { name: "journalist tokens per day, last 7 days" });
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
  it("switches range, offers 90d as weekly and shows the agent's daily budget", async () => {
    const api = spied();
    render(<AgentUsageCard api={api} agentId="a_orator" agentName="Orator" />);
    await screen.findByText("Hourly");
    expect(api.agentUsage).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "a_orator", window: "24h" }));
    expect(screen.getByText("1.72M")).toBeTruthy();
    expect(screen.getByText("56% of daily")).toBeTruthy();
    const range = screen.getByRole("group", { name: "Range" });
    expect((within(range).getByRole("button", { name: "90d" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(within(range).getByRole("button", { name: "7d" }));
    await screen.findByText("Daily");
    expect(api.agentUsage).toHaveBeenLastCalledWith(expect.objectContaining({ window: "7d" }));
    expect(screen.getByText("11.1M")).toBeTruthy();
    fireEvent.click(within(range).getByRole("button", { name: "90d" }));
    await screen.findByText("Weekly");
    expect(api.agentUsage).toHaveBeenLastCalledWith(expect.objectContaining({ window: "90d" }));
    // No Nexus role on the brief.
    expect(screen.queryByText("UI builder")).toBeNull();
  });

  it("shows a dash and No price for an unpriced agent", async () => {
    render(<AgentUsageCard api={spied()} agentId="a_proctor" agentName="proctor" initialWindow="7d" />);
    await screen.findByText("Daily");
    expect(screen.getByTestId("agent-usage-spend").textContent).toBe("Est. spend—");
    expect(screen.getByText("No price")).toBeTruthy();
  });

  it("deep-links to the checker filtered to the agent", async () => {
    render(<AgentUsageCard api={spied()} agentId="a_orator" agentName="Orator" />);
    await screen.findByText("Hourly");
    fireEvent.click(screen.getByRole("button", { name: /View in analytics/ }));
    await waitFor(() => expect(requestPaneActivation).toHaveBeenCalledWith("context_explorer"));
  });
});
