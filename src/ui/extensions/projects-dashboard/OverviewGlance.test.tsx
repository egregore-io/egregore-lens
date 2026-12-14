// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PersistedActionItem } from "@/ui/extensions/host";
import type { OverviewFleet } from "./OverviewRightColumn";
import { OverviewActiveWork, OverviewActivityFold, OverviewOutcomes, OverviewTiles, overviewTicketTiles } from "./OverviewGlance";

const mocks = vi.hoisted(() => ({
  storage: new Map<string, unknown>(),
  now: Date.now(),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  createExtensionStorage: () => ({
    readJson: (key: string, fallback: unknown) => (mocks.storage.has(key) ? mocks.storage.get(key) : fallback),
    writeJson: (key: string, value: unknown) => void mocks.storage.set(key, value),
  }),
  listProjectActivity: vi.fn(async () => ({
    items: [
      { id: "a", kind: "minor", summary: "Moved T-1", actor: "Alpha", created_at: mocks.now - 60_000 },
      { id: "b", kind: "minor", summary: "Moved T-2", actor: "Bo", created_at: mocks.now - 2 * 86_400_000 },
    ],
    has_more: false,
    next_cursor: null,
    actors: [],
    kinds: [],
  })),
}));

afterEach(cleanup);

function row(name: string, state: "working" | "waiting" | "idle" | "online" = "working") {
  return { id: name, name, text: null, state, open: vi.fn() };
}

function fleet(rows: ReturnType<typeof row>[], partial = false): OverviewFleet {
  const working = rows.filter((each) => each.state === "working").length;
  return {
    rows, manager: null, working: working || (partial ? null : 0), partial,
    active: rows.length || (partial ? null : 0), sourceUnknown: partial,
  };
}

function ticket(id: string, status: string, extra: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    id, ref: `T-${id}`, title: `Ticket ${id}`, status, egregoreProjectId: "p1", priority: "none",
    updatedAt: Number(id), owner: "", assignee: { type: "user", id: "" }, parent_id: null,
    ...extra,
  } as unknown as PersistedActionItem;
}

it("folds Working now into Active agents: three names, then +N opening the rest; a waiting agent keeps its dot", async () => {
  const rows = [row("Alpha"), row("Bo"), row("Cy", "waiting"), row("Di"), row("Ed")];
  render(<OverviewTiles fleet={fleet(rows)} projectId="p1" tickets={[]} ticketsUnavailable={false} onOpenTicket={vi.fn()} />);
  const tiles = within(screen.getByRole("group", { name: "Project counts" }));
  // Every agent the bar marks live counts (gate 2, fix 2); the waiting one is named first.
  expect(tiles.getByLabelText("5 agents active")).toBeTruthy();
  expect([...document.querySelectorAll(".lens-glance-name button")].map((name) => name.textContent)).toEqual(["Cy", "Alpha", "Bo"]);
  fireEvent.click(tiles.getByRole("button", { name: "Alpha" }));
  expect(rows[0]!.open).toHaveBeenCalledOnce();
  expect(tiles.queryByRole("button", { name: "Di" })).toBeNull();
  expect(tiles.getByLabelText("waiting on you")).toBeTruthy();
  const more = tiles.getByRole("button", { name: "2 more agents" });
  expect(more.textContent).toBe("+2");
  fireEvent.keyDown(more, { key: "Enter" });
  const menu = within(await screen.findByRole("menu"));
  expect(menu.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Di", "Ed"]);
});

it("counts open, urgent, blocked and in-review tickets of the project, and names the newest reviews", () => {
  const tickets = [
    ticket("1", "in_progress", { priority: "urgent" }),
    ticket("2", "blocked"),
    ticket("3", "in_review"),
    ticket("4", "in_review"),
    ticket("5", "done"),
    ticket("6", "in_progress", { egregoreProjectId: "other" }),
  ];
  const counts = overviewTicketTiles("p1", tickets);
  expect(counts).toMatchObject({ open: 4, urgent: 1, blocked: 1, partial: false });
  expect(counts.review.map((each) => each.ref)).toEqual(["T-4", "T-3"]);
  const onOpenTicket = vi.fn();
  render(<OverviewTiles fleet={fleet([])} projectId="p1" tickets={tickets} ticketsUnavailable={false} onOpenTicket={onOpenTicket} />);
  expect(screen.getByLabelText("4 open tickets")).toBeTruthy();
  expect(screen.getByLabelText("1 urgent")).toBeTruthy();
  expect(screen.getByLabelText("1 blocked")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "T-4" }));
  expect(onOpenTicket).toHaveBeenCalledWith("4");
  // Context health is not reported by the runtime yet: a dash that says so.
  expect(screen.getByLabelText("Context health not reported yet")).toBeTruthy();
});

it("says a stale board is unavailable instead of counting it", () => {
  render(<OverviewTiles fleet={fleet([], true)} projectId="p1" tickets={[ticket("1", "in_progress")]} ticketsUnavailable onOpenTicket={vi.fn()} />);
  expect(screen.getByLabelText("open tickets unavailable")).toBeTruthy();
  expect(screen.getByLabelText("blocked unavailable")).toBeTruthy();
  expect(screen.getByLabelText("active agents unavailable")).toBeTruthy();
  expect(screen.getByText("Fleet unavailable")).toBeTruthy();
});

it("counts agents with a live presence but no work report, as the Projects bar's Fleet shows them (gate 2, fix 2)", () => {
  const rows = [row("Orbit", "online"), row("Timber", "online"), row("Bravo", "working"), row("vector", "online")];
  render(<OverviewTiles fleet={fleet(rows)} projectId="p1" tickets={[]} ticketsUnavailable={false} onOpenTicket={vi.fn()} />);
  const tiles = within(screen.getByRole("group", { name: "Project counts" }));
  expect(tiles.getByLabelText("4 agents active")).toBeTruthy();
  expect(tiles.queryByText("Work status unavailable")).toBeNull();
  expect(tiles.getByRole("button", { name: "1 more agents" }).textContent).toBe("+1");
  expect(document.querySelector(".lens-glance-tile")?.getAttribute("data-tone")).toBe("working");
});

it("keeps what it knows while the session list is unread, as a floor", () => {
  render(<OverviewTiles fleet={fleet([row("Orbit", "online")], true)} projectId="p1" tickets={[]} ticketsUnavailable={false} onOpenTicket={vi.fn()} />);
  expect(screen.getByLabelText("1+ agents active")).toBeTruthy();
});

it("lists tickets in flight as cards with stage pips, newest first, and opens the ticket", () => {
  const onOpenTicket = vi.fn();
  render(
    <OverviewActiveWork
      projectId="p1"
      tickets={[ticket("1", "in_progress"), ticket("3", "in_review"), ticket("2", "todo"), ticket("4", "done")]}
      ticketsUnavailable={false}
      trackNames={new Map()}
      onOpenTicket={onOpenTicket}
    />,
  );
  const section = within(screen.getByRole("region", { name: "Active work & tracks" }));
  const cards = section.getAllByRole("button");
  expect(cards.map((card) => card.textContent?.slice(0, 3))).toEqual(["T-3", "T-1"]);
  const pips = section.getAllByRole("img")[0]!;
  expect(pips.getAttribute("aria-label")).toMatch(/^Stage \d+ of \d+: /);
  expect(pips.querySelector('[data-state="now"]')).toBeTruthy();
  fireEvent.click(cards[0]!);
  expect(onOpenTicket).toHaveBeenCalledWith("3");
});

it("identifies the assigned profile, not its owner category, and shows time in phase", () => {
  const work = ticket("1", "in_progress", { owner: "agent", assignee: { type: "profile", id: "Alpha" }, statusChangedAt: mocks.now - 240000 });
  const newer = Array.from({length: 10}, (_, index) => ticket(String(index + 2), "in_review"));
  render(<OverviewActiveWork projectId="p1" tickets={[...newer, work]} ticketsUnavailable={false}
    trackNames={new Map()} now={mocks.now} onOpenTicket={vi.fn()} />);
  expect(screen.getAllByRole("button")[0]?.textContent).toContain("Alpha");
  expect(screen.getByText("Alpha")).toBeTruthy();
  expect(screen.getByText(/4m in phase/)).toBeTruthy();
});

it("projects only current project holds and recent decisions without presenting round as failure count", () => {
  const open = vi.fn();
  const activeReview = { round: 3, roundRef: "r3", reviewerId: "Alpha", verdict: "HOLD" };
  render(<OverviewOutcomes projectId="p1" tickets={[ticket("1", "in_review", { activeReview }),
    ticket("3", "in_review", { activeReview: { ...activeReview, round: 2, holdCount: 2 } }),
    ticket("2", "in_review", { activeReview, egregoreProjectId: "p2" })]}
    decided={{state: "current", total: 1, decisions: [{id: "d", ref: "D-1", title: "Ship?", answer: "Yes", note: "", revision: 1, decidedAt: 1}]}}
    onOpenTicket={open} />);
  expect(screen.getByText("Yes")).toBeTruthy();
  expect(screen.queryByText("T-2")).toBeNull();
  expect(within(screen.getByRole("region", {name: "Current holds"})).getAllByRole("button")[0].textContent).toContain("2 HOLDs");
  fireEvent.click(screen.getByRole("button", {name: /T-1.*HOLD.*round 3/}));
  expect(open).toHaveBeenCalledWith("1");
});

it("folds Activity to one line (today's count, the latest age) and remembers the fold per project", async () => {
  mocks.storage.clear();
  const first = render(<OverviewActivityFold projectId="p1" />);
  const fold = within(screen.getByRole("region", { name: "Activity" })).getByRole("button", { name: /^Activity/ });
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  expect(await within(fold).findByText(/^1 today · latest /)).toBeTruthy();
  fireEvent.click(fold);
  expect(fold.getAttribute("aria-expanded")).toBe("true");
  first.unmount();

  render(<OverviewActivityFold projectId="p1" />);
  expect(screen.getByRole("button", { name: /^Activity/ }).getAttribute("aria-expanded")).toBe("true");
  cleanup();
  render(<OverviewActivityFold projectId="p2" />);
  expect(screen.getByRole("button", { name: /^Activity/ }).getAttribute("aria-expanded")).toBe("false");
});

it("shows only this project's recorded completion dates in the seven-day portfolio trend", async () => {
  const { weeklyCompletions } = await import("./ProjectsHomeCardsModel");
  const now = 12 * 86400000;
  expect(weeklyCompletions("p1", [
    ticket("1", "done", { completedAt: now - 1 }),
    ticket("2", "done", { completedAt: now - 1, idea: true }),
    ticket("3", "done", { completedAt: now - 1, parent_id: "1" }),
    ticket("4", "done", { completedAt: now - 1, egregoreProjectId: "other" }),
    ticket("5", "done", { completedAt: now - 7 * 86400000 }),
    ticket("6", "done", { completedAt: now + 1 }),
    ticket("7", "done", { completedAt: now - 6 * 86400000 }),
  ], now)).toEqual([1,0,0,0,0,0,1]);
});

it("shows activity placeholders without creating agent identities", async () => {
  const { HorizonPerson } = await import("./ProjectHorizon");
  const view = render(<HorizonPerson name="Unknown" />);
  expect(screen.getByText("Unknown").tagName).toBe("SMALL");
  expect(view.container.querySelector(".person, svg")).toBeNull();
  view.rerender(<HorizonPerson name=" UNKNOWN " />);
  expect(view.container.querySelector(".person, svg")).toBeNull();
  view.rerender(<HorizonPerson name="unassigned" />);
  expect(screen.getByText("Unassigned").tagName).toBe("SMALL");
  view.rerender(<HorizonPerson name="Alpha" />);
  expect(screen.getByText("Alpha").closest(".person")?.querySelector("svg")).toBeTruthy();
});

it("offers the latest project review first, without counting ideas or other projects", async () => {
  const { ProjectHorizon } = await import("./ProjectHorizon");
  const open = vi.fn();
  render(<ProjectHorizon projectId="p1" name="Orchard" tickets={[
    ticket("3", "in_review", { idea: true }), ticket("1", "in_review"),
    ticket("4", "in_review", { egregoreProjectId: "other" }), ticket("2", "in_review")
  ]} unavailable={false} onOpen={open} />);
  expect(screen.getByText("2 tickets in review")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Review T-2" }));
  expect(open).toHaveBeenCalledWith("2");
});

it("uses the review queue and keeps the blocked action scoped to the project", async () => {
  const { ProjectHorizon } = await import("./ProjectHorizon");
  const open = vi.fn();
  const queue = vi.fn();
  render(<ProjectHorizon projectId="p1" name="Atlas" unavailable={false} onOpen={open} onQueue={queue} tickets={[
    ticket("3", "blocked", { egregoreProjectId: "p2" }), ticket("1", "in_review"), ticket("2", "blocked"),
  ]} />);
  fireEvent.click(screen.getByRole("button", { name: "View queue" }));
  expect(queue).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: /Ticket 2/ }));
  expect(open).toHaveBeenCalledWith("2");
  expect(screen.queryByText("Ticket 3")).toBeNull();
});

it("renders the ten alternate control layouts with distinct reading orders and a real ticket action", async () => {
  const { ControlLayouts } = await import("./ControlLayouts");
  const { controlLayouts } = await import("./projectAppearance");
  const orders = new Set<string>();
  const open = vi.fn();
  const current = [ticket("2", "in_progress")];
  for (const layout of controlLayouts) {
    if (layout === "horizon") continue;
    const view = render(<ControlLayouts projectId="p1" layout={layout} name="Atlas" unavailable={false}
      actions={current} current={current} closed={[]} agents={null} activity={null} open={open} files={vi.fn()} />);
    const cards = [...view.container.querySelectorAll("[data-card]")].map(node => node.getAttribute("data-card"));
    expect(cards).toHaveLength(7);
    orders.add(cards.join(" "));
    fireEvent.click(screen.getByRole("button", { name: /Ticket 2/ }));
    expect(open).toHaveBeenCalledWith("2");
    open.mockClear();
    view.unmount();
  }
  expect(orders.size).toBe(10);
});

it("reuses a project aggregate until its rows, columns or rolling window change", async () => {
  const { portfolioMetrics } = await import("./ProjectsHomeCardsModel");
  const row = ticket("1", "done", { completedAt: 1000 });
  const first = portfolioMetrics("p1", [row], 1001, "a");
  expect(portfolioMetrics("p1", [{ ...row }], 2000, "a")).toBe(first);
  const later = portfolioMetrics("p1", [row], 1000 + 86400000, "a");
  expect(later.completions[5]).toBe(1);
  expect(portfolioMetrics("p1", [row], 1000 + 86400000, "b")).not.toBe(later);
  expect(portfolioMetrics("p1", [], 1000 + 86400000, "b").completions[5]).toBe(0);
});
