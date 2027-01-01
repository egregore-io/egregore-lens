// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import type { PersistedActionItem } from "@/ui/extensions/host";
import { wearShipped } from "@/ui/theme-views/wearForTests";
import type { OverviewFleet } from "../OverviewRightColumn";
import { seatsOf, strokesOf } from "./Dial";
import { OverviewDial, type OverviewDialProps } from "./OverviewDial";
import { overviewThreads } from "./threads";

const now = new Date(2030, 5, 14, 11, 30).getTime();
const mocks = vi.hoisted(() => ({ list: vi.fn(), docs: vi.fn(), saved: new Map<string, unknown>() }));
vi.mock("@/ui/extensions/host", async importOriginal => ({
  ...await importOriginal<typeof import("@/ui/extensions/host")>(),
  createExtensionStorage: () => ({
    readJson: (key: string, fallback: unknown) => mocks.saved.get(key) ?? fallback,
    writeJson: (key: string, value: unknown) => void mocks.saved.set(key, value),
  }),
  listProjectActivity: mocks.list, listProjectDocs: mocks.docs, readProjectSections: async () => ({ sections: [] }),
  useOperatorIdentity: () => null,
}));

const ticket = (id: string, status: string, more: object = {}) => ({
  id, ref: `T-${id}`, title: `Ticket ${id}`, status, egregoreProjectId: "p", assignee: { type: "agent", id: "Scout" }, updatedAt: now - 60_000, ...more,
}) as unknown as PersistedActionItem;
const tickets = [ticket("1", "in_review"), ticket("2", "in_progress"), ticket("3", "in_progress", { blocked: true }), ticket("4", "todo"), ticket("5", "paused"), ticket("6", "done")];
const member = (name: string, state = "idle") => ({ id: name, name, text: null, state, role: null, open: vi.fn() });
const fleet = (...linked: ReturnType<typeof member>[]) => ({ rows: [], linked, manager: null, working: 0, partial: false, active: 0, sourceUnknown: false }) as unknown as OverviewFleet;
const project = { id: "p", name: "Harbor", icon: null, color: null };
const archive = (key: string, title: string) => ({
  key, title, since: now - 60_000, project, ref: null, askedBy: "Scout", why: "", intent: {}, body: { kind: "archive", prompt: { quietDays: 7, archive: vi.fn(), keep: vi.fn() } },
});
const needs = (...rows: ReturnType<typeof archive>[]) => ({ now, count: rows.length, rows, requests: [], receipts: [], unknown: false, name: "Harbor", decisions: {} }) as unknown as OverviewDialProps["needs"];

function page(more: Partial<OverviewDialProps> = {}) {
  const props: OverviewDialProps = {
    cover: 0, projectId: "p", tickets, current: tickets.slice(0, 5).filter(t => t.status !== "todo"), closed: tickets.slice(5), total: 6, unavailable: false,
    fleet: fleet(member("Scout", "working"), member("Keeper")), needs: needs(), threads: [], tracks: <p>Tracks here</p>, folders: <p>Folders here</p>,
    onOpen: vi.fn(), onActivity: vi.fn(), onQueue: vi.fn(), onStatistics: vi.fn(), onTeam: vi.fn(), onJobs: vi.fn(), onThreads: vi.fn(),
    onThread: vi.fn(), onSection: vi.fn(), onPage: vi.fn(), ...more,
  };
  return { props, ...render(<OverviewDial {...props} />) };
}
const card = (name: string) => document.querySelector<HTMLElement>(`[data-card="${name}"]`)!;
const record = (id: string, kind: string, summary: string, created_at = now - 60_000) => ({ id, source_kind: "x", kind, actor: "Scout", summary, created_at, ticket_id: "1", ticket_ref: "T-1", target_kind: "ticket", target_id: "1" });
let rows: ReturnType<typeof record>[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ["Date"] });
  mocks.saved.clear();
  rows = [record("a", "ticket_created", "Created Ticket 1"), record("b", "status_change", "Status: todo -> in_review")];
  mocks.list.mockReset().mockImplementation(async ({ kind }: { kind?: string }) => ({ items: rows.filter(row => !kind || row.kind === kind), has_more: false, next_cursor: null, actors: [], kinds: [] }));
  mocks.docs.mockReset().mockImplementation(async (id: string, kind: string) => ({ project_id: id, kind, docs: [{ slug: `${kind}-1`, title: `A ${kind} page`, kind, project_id: id, path: `/${kind}`, updated_at: now - 60_000, metadata: {} }] }));
});
afterEach(async () => { cleanup(); await wearShipped(null); vi.useRealTimers(); });

it("says how the project stands: headline, dial and a card for each part, with one number for one thing", async () => {
  const { props } = page();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("1 ticketin review");
  expect(within(card("tickets")).getByRole("heading").textContent).toBe("3tickets on the way");
  expect(document.querySelector(".od-dial-middle")!.textContent).toBe("3tickets on the way");
  expect(document.querySelectorAll('[data-ring="tickets"] line')).toHaveLength(3);
  await waitFor(() => expect(within(card("changes")).getByRole("heading").textContent).toBe("2changes today"));
  await waitFor(() => expect(within(card("pages")).getByRole("heading").textContent).toBe("3pages"));
  expect(within(card("agents")).getByRole("heading").textContent).toBe("2agents, 1 working");
  fireEvent.click(screen.getByRole("button", { name: "View queue" }));
  fireEvent.click(screen.getAllByRole("button", { name: "Statistics" })[0]);
  expect(props.onQueue).toHaveBeenCalled();
  expect(props.onStatistics).toHaveBeenCalled();
});

it("opens one card over the others, and Escape or the same key puts it back", () => {
  page();
  fireEvent.click(screen.getByRole("button", { name: "Open tickets on the way" }));
  expect(card("tickets").hasAttribute("data-open")).toBe(true);
  for (const text of ["Ticket 1", "Ticket 2", "Ticket 3", "Ticket 6", "Tracks here", "17%"]) expect(within(card("tickets")).getByText(text)).toBeTruthy();
  const back = within(card("tickets")).getByRole("button", { name: "Back to the overview" });
  expect(document.activeElement).toBe(back);
  fireEvent.keyDown(back, { key: "Escape" });
  expect(document.querySelector(".od-card[data-open]")).toBeNull();
  // A ring opens the card of its part.
  fireEvent.click(document.querySelector('.od-places [data-part="pages"]')!);
  expect(within(card("pages")).getByText("Folders here")).toBeTruthy();
  fireEvent.click(within(card("pages")).getByRole("button", { name: "Back to the overview" }));
  expect(document.querySelector(".od-card[data-open]")).toBeNull();
});

it("lets the dial speak of the opened card, and of the tickets again when it is closed", () => {
  page({ needs: needs(archive("one", "Keep Harbor?")) });
  const middle = () => document.querySelector(".od-dial-middle")!.textContent, root = document.querySelector(".overview-dial")!;
  fireEvent.click(screen.getByRole("button", { name: "Show everything about it" }));
  expect([middle(), root.getAttribute("data-hint")]).toEqual(["1thing needs you", "needs"]);
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect([middle(), root.hasAttribute("data-hint")]).toEqual(["3tickets on the way", false]);
  fireEvent.click(screen.getByRole("button", { name: /^Open open thread/ }));
  expect(middle()).toBe("0open threads");
});

it("leaves Escape to whoever has it when the focus is elsewhere", () => {
  page();
  const outside = document.body.appendChild(document.createElement("input"));
  fireEvent.click(screen.getByRole("button", { name: "Open tickets on the way" }));
  fireEvent.keyDown(outside, { key: "Escape" });
  expect(card("tickets").hasAttribute("data-open")).toBe(true);
  outside.remove();
});

it("leads to tickets, agents, pages, sections, threads and jobs", async () => {
  const thread = { key: "t", title: "A talk", ref: null, open: true, by: "Scout", at: now };
  const { props } = page({ threads: [thread] });
  fireEvent.click(within(card("tickets")).getByRole("button", { name: /^Ticket 1/ }));
  expect(props.onOpen).toHaveBeenCalledWith("1");
  fireEvent.click(within(card("agents")).getByRole("button", { name: /^Scout/ }));
  expect(props.fleet.linked![0].open).toHaveBeenCalled();
  fireEvent.click(await within(card("pages")).findByRole("button", { name: /^A .* page/ }));
  expect(props.onPage).toHaveBeenCalled();
  fireEvent.click(within(card("pages")).getByRole("button", { name: /^1 ?plans$/ }));
  expect(props.onSection).toHaveBeenCalledWith("plans");
  fireEvent.click(within(card("threads")).getByRole("button", { name: /A talk/ }));
  expect(props.onThread).toHaveBeenCalledWith(thread);
  fireEvent.click(screen.getByRole("button", { name: "Jobs" }));
  expect(props.onJobs).toHaveBeenCalled();
});

it("shows a day of the two weeks, by keyboard too, and the latest of every kind beside it", async () => {
  rows.push(record("c", "status_change", "Status: todo -> in_progress", now - 86_400_000));
  const { props } = page();
  const hills = await screen.findByRole("slider", { name: "Day" });
  expect(document.querySelectorAll(".od-hill")).toHaveLength(27);
  fireEvent.click(screen.getByRole("button", { name: "Open changes today" }));
  fireEvent.keyDown(hills, { key: "ArrowLeft" });
  expect(within(card("changes")).getByText("1 started.")).toBeTruthy();
  fireEvent.click(await within(card("changes")).findByText(/Status: todo -> in_progress/));
  expect(props.onActivity).toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Back to today" }));
  expect(hills.getAttribute("aria-valuetext")).toBe("Today, 2 changes");
});

it("reads the history again on the board's event only, and stops when it is left", async () => {
  const { unmount } = page({ projectId: "followed" });
  await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(3));
  await act(async () => { await Promise.resolve(); });
  rows.push(record("late", "status_change", "Status: todo -> done"));
  act(() => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { projectId: "other" } })); });
  expect(mocks.list).toHaveBeenCalledTimes(3);
  act(() => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT)); });
  await waitFor(() => expect(within(card("changes")).getByRole("heading").textContent).toBe("3changes today"));
  const calls = mocks.list.mock.calls.length;
  unmount();
  act(() => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT)); });
  expect(mocks.list).toHaveBeenCalledTimes(calls);
});

it("says plainly what cannot be read, and invents nothing", async () => {
  mocks.list.mockRejectedValue(new Error("away"));
  mocks.docs.mockRejectedValue(new Error("away"));
  page({ projectId: "broken", unavailable: true, total: null, current: [], tickets: [], closed: [], threads: null, fleet: { ...fleet(), sourceUnknown: true } });
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Board unavailable");
  await screen.findByText(/The history could not be read/);
  await screen.findByText(/Some pages could not be read/);
  for (const part of ["tickets", "changes", "agents", "pages", "threads"]) expect(within(card(part)).getByRole("heading").textContent).toMatch(/^—/);
});

it("shows one matter after the other, keeps it when opened, and can be put away until something new comes", () => {
  const first = archive("one", "Keep Harbor?"), second = archive("two", "And this one?");
  const { props, rerender } = page({ needs: needs(first, second) });
  const plate = within(card("needs"));
  expect(plate.getByRole("heading", { level: 3 }).textContent).toBe("Keep Harbor?");
  expect(plate.getByRole("button", { name: "Archive" })).toBeTruthy();
  fireEvent.click(plate.getByRole("button", { name: "The next" }));
  expect(plate.getByRole("heading", { level: 3 }).textContent).toBe("And this one?");
  fireEvent.click(plate.getByRole("button", { name: "Show everything about it" }));
  expect(plate.getByRole("heading", { level: 3 }).textContent).toBe("And this one?");
  expect(plate.getAllByRole("listitem")).toHaveLength(2);
  fireEvent.click(plate.getByRole("button", { name: "Back to the overview" }));
  fireEvent.click(plate.getByRole("button", { name: "Put away for now" }));
  expect(card("needs")).toBeNull();
  const mark = screen.getByRole("button", { name: "2 things need you" });
  expect(mark.hasAttribute("data-away")).toBe(true);
  // Answered ones leaving is no news. A new one is.
  rerender(<OverviewDial {...props} needs={needs(first)} />);
  expect(card("needs")).toBeNull();
  rerender(<OverviewDial {...props} needs={needs(first, archive("three", "New here"))} />);
  expect(card("needs")).toBeTruthy();
});

it("brings the card back when its mark on the dial is pressed", () => {
  page({ needs: needs(archive("one", "Keep Harbor?")) });
  fireEvent.click(screen.getByRole("button", { name: "Put away for now" }));
  fireEvent.click(screen.getByRole("button", { name: "One thing needs you" }));
  expect(card("needs").hasAttribute("data-open")).toBe(true);
});

it("seats eight at most, those who work first, and turns many strokes into shares", () => {
  const crowd = Array.from({ length: 24 }, (_, n) => ({ id: `${n}`, name: `${n}`, text: "", working: n > 21 }));
  expect(seatsOf(crowd)).toMatchObject({ more: 17, shown: [{ id: "22" }, { id: "23" }, {}, {}, {}, {}, {}] });
  expect(seatsOf(crowd.slice(0, 8)).more).toBe(0);
  expect(strokesOf([{ key: "a", count: 3 }, { key: "b", count: 0 }], 72)).toHaveLength(3);
  const shares = strokesOf([{ key: "a", count: 400 }, { key: "b", count: 1 }, { key: "c", count: 0 }], 72);
  expect(shares.filter(ring => ring.key === "b")).toHaveLength(2);
  expect(shares.length).toBeLessThan(76);
});

it("lists the discussions with the open ones first, and no stored id", () => {
  const latest = (label: string, createdAt: number) => ({ id: "x", preview: "", createdAt, author: { kind: "agent", id: "a", label } });
  const list = overviewThreads(
    [{ threadId: "1", state: "closed", createdAt: 1, activityAt: 9, latest: latest("Scout", 9), count: 1, taskId: "t", task: ticket("1", "todo") }] as never,
    [{ decisionId: "d", decisionRef: "D-1", title: "Which way?", count: 1, openThreads: 1, state: "open", latest: { ...latest("", 5), author: { kind: "user" } } }] as never, [],
  )!;
  expect(list.map(row => [row.title, row.by, row.open])).toEqual([["Which way?", "You", true], ["Ticket 1", "Scout", false]]);
  expect(overviewThreads(null, [], [])).toBeNull();
});

it("leaves the page to a theme that draws it, where every part still opens, leads on and comes back", async () => {
  await wearShipped("obsidian-starlight");
  const { props } = page({ needs: needs(archive("one", "Keep Harbor?")) });
  expect(document.querySelector(".od-hero, .od-dial")).toBeNull();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("1 ticketin review");
  fireEvent.click(screen.getByRole("button", { name: /^In review ?1$/ }));
  fireEvent.click(screen.getByRole("button", { name: "View queue" }));
  expect(props.onQueue).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "1 of 6 tickets done, 3 on the way" }));
  expect(card("tickets").hasAttribute("data-open")).toBe(true);
  expect(within(card("tickets")).getByText("Tracks here")).toBeTruthy();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  for (const part of ["changes", "agents", "pages", "threads"]) {
    fireEvent.click(card(part).querySelector("[data-turn]")!);
    expect(card(part).hasAttribute("data-open")).toBe(true);
    fireEvent.click(within(card(part)).getByRole("button", { name: "Back to the overview" }));
  }
  fireEvent.click(screen.getByRole("button", { name: "Put away for now" }));
  expect(card("needs")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "1 thing needs you" }));
  expect(card("needs").hasAttribute("data-open")).toBe(true);
});

it("stays the same size in a theme's own page with 900 tickets, 60 agents and 25 things that wait", async () => {
  await wearShipped("obsidian-starlight");
  const many = Array.from({ length: 900 }, (_, n) => ticket(`${n}`, ["in_review", "in_progress", "todo", "backlog", "done"][n % 5]!));
  page({ tickets: many, current: many.filter(({ status }) => status.startsWith("in_")), closed: many.filter(({ status }) => status === "done"), total: 900,
    fleet: fleet(...Array.from({ length: 60 }, (_, n) => member(`Agent ${n}`, n % 2 ? "working" : "idle"))), needs: needs(...Array.from({ length: 25 }, (_, n) => archive(`k${n}`, `Thing ${n}`))) });
  const top = document.querySelector(".sl-overview-top")!;
  expect([...top.querySelectorAll(".sl-overview-stages b")].map((count) => count.textContent)).toEqual(["180", "180", "180", "180"]);
  expect(screen.getByRole("button", { name: "180 of 900 tickets done, 360 on the way" })).toBeTruthy();
  expect(within(card("needs")).getByText("1 of 25")).toBeTruthy();
  expect(document.querySelectorAll(".sl-overview button").length).toBeLessThan(120);
});

it("is one folded sheet in Paper, where every part still opens, leads on and comes back", async () => {
  await wearShipped("paper");
  const { props } = page({ needs: needs(archive("one", "Keep Harbor?")) });
  expect(document.querySelector(".od-hero, .od-dial")).toBeNull();
  expect(screen.getByRole("img", { name: "1 of 6 done" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /^1 ?In review$/ }));
  fireEvent.click(screen.getByRole("button", { name: "View queue" }));
  expect(props.onQueue).toHaveBeenCalledTimes(2);
  for (const part of ["tickets", "changes", "agents", "pages", "threads"]) {
    fireEvent.click(card(part).querySelector("[data-turn]")!);
    expect(card(part).hasAttribute("data-open")).toBe(true);
    fireEvent.click(within(card(part)).getByRole("button", { name: "Back to the overview" }));
  }
  fireEvent.click(screen.getByRole("button", { name: "Put away for now" }));
  fireEvent.click(screen.getByRole("button", { name: "1 thing needs you" }));
  expect(card("needs").hasAttribute("data-open")).toBe(true);
});
