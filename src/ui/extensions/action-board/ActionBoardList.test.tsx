// @vitest-environment jsdom
// Project list and Kanban group matching tickets independently and open them in the rail.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const openInRail = vi.fn((ref: string, _replacing: string | null) => `task:${ref}`);
const openedPerson = vi.fn();
vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const host = await importOriginal<typeof import("@/ui/extensions/host")>();
  return {
    ...host,
    useOpenTaskTabReplacing: () => openInRail,
    PeekFor: (props: React.ComponentProps<typeof host.PeekFor>) =>
      props.person && props.openOnClick ? (
        <button type="button" onClick={(event) => { event.stopPropagation(); openedPerson(props.person); }}>
          {props.children}
        </button>
      ) : <host.PeekFor {...props} />,
  };
});

import { registerOverlayHostMount } from "@/ui/extensions/host";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { ActionBoardList } from "./ActionBoardList";
import { KanbanBoard } from "./ActionBoardViews";
import { libraryCounts } from "./boardLibraryModel";
import { registerTicketPopupOverlay } from "./ActionBoardTicketPopup";
import { readTicketPopup, resetTicketOpenForTest, useOpenTicket } from "./actionBoardTicketOpen";

const NOW = Date.now();
let serial = 0;
function ticket(status: string, patch: Partial<ActionItem> = {}): ActionItem {
  serial += 1;
  return {
    ...EMPTY_DRAFT, id: `t${serial}`, ref: `T-${serial}`, title: `Ticket ${serial}`, status, egregoreProjectId: "p1",
    createdAt: NOW - 86_400_000, updatedAt: NOW - 3_600_000, statusChangedAt: NOW - 3_600_000, ...patch,
  };
}

/** The tab's wiring, as ActionBoardSurface does it: one action, the row outlined. */
function Tab({ items, grouping }: { items: ActionItem[]; grouping?: "status" | "assignee" | "priority" }) {
  const [openId, setOpenId] = useStateCompat<string | null>(null);
  const openTicket = useOpenTicket({ items, onOpened: setOpenId });
  return <ActionBoardList items={items} scope="p1" grouping={grouping} openId={openId}
    onOpen={(id, target, from) => void openTicket(id, target, from)} />;
}
import { useState as useStateCompat } from "react";

beforeEach(() => {
  serial = 0;
  __actionColumnsTest.reset();
  __actionColumnsTest.publish(builtInColumns("p1"));
  resetTicketOpenForTest();
  openInRail.mockClear();
  openedPerson.mockClear();
  window.localStorage.clear();
});
afterEach(async () => {
  cleanup();
  await act(async () => undefined);
});

it("distinguishes urgent from high even without priority colors", () => {
  const items = [ticket("todo", { priority: "high" }), ticket("todo", { priority: "urgent" })];
  const { container } = render(<ActionBoardList items={items} scope="p1" openId={null} onOpen={vi.fn()} />);
  expect(container.querySelector('[data-priority="urgent"] svg')).toBeTruthy();
  expect(container.querySelectorAll('[data-priority="high"] [data-lit="true"]')).toHaveLength(3);
});

it("sorts inside each group without changing the source order", () => {
  const items = [ticket("todo", {title:"Zulu", priority:"urgent"}), ticket("todo", {title:"Alpha"})];
  const list = render(<ActionBoardList items={items} sort="title" scope="p1" openId={null} onOpen={vi.fn()} />);
  const rows = () => screen.getAllByRole("button", {name:/^Open T-/}).map(row => row.getAttribute("aria-label"));
  expect(rows()).toEqual(["Open T-2 Alpha", "Open T-1 Zulu"]);
  list.rerender(<ActionBoardList items={items} sort="triage" scope="p1" openId={null} onOpen={vi.fn()} />);
  expect(rows()).toEqual(["Open T-1 Zulu", "Open T-2 Alpha"]);
  expect(items[0]?.title).toBe("Zulu");
});

it("offers decision tickets via Type without showing them by default", () => {
  render(<Tab items={[ticket("todo", {title:"Question", labels:["type:decision"]})]} />);
  expect(screen.queryByRole("button", {name:"Open T-1 Question"})).toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"Type"}));
  fireEvent.click(screen.getByRole("menuitemcheckbox", {name:"Decision"}));
  expect(screen.getByRole("button", {name:"Open T-1 Question"})).toBeTruthy();
});

it("stays open while a ticket gets its owner, changes it and loses it again", () => {
  const free = ticket("todo");
  const show = (id: string) => <ActionBoardList items={[{ ...free, assignee: { ...free.assignee, id } }]} scope="p1" openId={null} onOpen={vi.fn()} />;
  const list = render(show(""));
  expect(screen.getByTitle("No owner")).toBeTruthy();
  list.rerender(show("navigator"));
  expect(screen.getByTitle("Owner: navigator")).toBeTruthy();
  list.rerender(show(""));
  expect(screen.getByTitle("No owner")).toBeTruthy();
});

describe("a click on a row", () => {
  it("opens a phone double tap exactly once, without the desktop double-click dialog", () => {
    document.documentElement.dataset.lensMobile = "true";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const onOpen = vi.fn();
    try {
      render(<ActionBoardList items={[ticket("todo")]} scope="p1" onOpen={onOpen} openId={null} />);
      const row = screen.getByRole("button", { name: /^Ticket 1/ });
      fireEvent.click(row, { detail: 1 });
      expect(onOpen).not.toHaveBeenCalled();
      fireEvent.click(row, { detail: 2 });
      fireEvent.doubleClick(row);
      expect(onOpen.mock.calls).toEqual([["t1", "rail", row]]);
    } finally {
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
    }
  });

  it("routes owner clicks through the project's person peek without opening the ticket", () => {
    render(<Tab items={[ticket("todo", { assignee: { type: "profile", id: "navigator" } })]} />);
    fireEvent.click(screen.getByTitle("Owner: navigator"));
    expect(openedPerson).toHaveBeenCalledWith({ name: "navigator", role: "Owner of this ticket", projectId: "p1" });
    expect(openInRail).not.toHaveBeenCalled();
  });

  it("opens the ticket in the rail, swaps it for the next, and never expands the row in place", () => {
    const items = [ticket("todo", { title: "First" }), ticket("todo", { title: "Second" })];
    render(<Tab items={items} />);
    const first = screen.getByRole("button", { name: "Open T-1 First" });
    fireEvent.click(first);
    expect(openInRail).toHaveBeenLastCalledWith("T-1", null);
    expect(first.getAttribute("data-selected")).toBe("true");
    expect(first.getAttribute("aria-expanded")).toBeNull();
    expect(document.querySelector(".lens-project-action-detail, .lens-board-detail-aside")).toBeNull();
    const second = screen.getByRole("button", { name: "Open T-2 Second" });
    fireEvent.click(second);
    expect(openInRail).toHaveBeenLastCalledWith("T-2", "task:T-1");
    expect(first.getAttribute("data-selected")).toBeNull();
    expect(second.getAttribute("data-selected")).toBe("true");
  });

  it("opens the pop-up on Ctrl+click or a middle click, when a host can draw it", () => {
    const items = [ticket("todo", { title: "First" })];
    registerTicketPopupOverlay();
    const release = registerOverlayHostMount();
    render(<Tab items={items} />);
    const row = screen.getByRole("button", { name: "Open T-1 First" });
    fireEvent.click(row, { ctrlKey: true });
    expect(readTicketPopup()).toMatchObject({ taskId: "t1", taskRef: "T-1" });
    expect(openInRail).not.toHaveBeenCalled();
    act(() => void fireEvent.click(row));
    expect(readTicketPopup()).toBeNull();
    fireEvent(row, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(readTicketPopup()).toMatchObject({ taskId: "t1" });
    release();
  });

  it("double-click opens the dialog; its second click opens nothing again (v27 C-118)", () => {
    const items = [ticket("todo", { title: "First" })];
    registerTicketPopupOverlay();
    const release = registerOverlayHostMount();
    render(<Tab items={items} />);
    const row = screen.getByRole("button", { name: "Open T-1 First" });
    fireEvent.click(row, { detail: 1 });
    expect(openInRail).toHaveBeenCalledTimes(1);
    fireEvent.click(row, { detail: 2 });
    expect(openInRail).toHaveBeenCalledTimes(1);
    fireEvent.doubleClick(row);
    expect(readTicketPopup()).toMatchObject({ taskId: "t1", taskRef: "T-1" });
    release();
  });

  it("opens the parent crumb in the rail independently of the child", () => {
    const story = ticket("todo", { id: "s", title: "Story" });
    const child = ticket("in_review", { parent_id: "s", title: "Kid", labels: ["type:bug", "infra"] });
    render(<Tab items={[story, child]} />);
    const row = screen.getByRole("button", { name: "Open T-2 Kid" });
    expect(row.closest("[data-group]")?.getAttribute("data-group")).toBe("in_review");
    expect(within(row).getByText("infra")).toBeTruthy();
    expect(within(row).queryByText("type:bug")).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: /story T-1/i }));
    expect(openInRail).toHaveBeenCalledOnce();
    expect(openInRail).toHaveBeenCalledWith("T-1", null);
  });

  it("keeps a filtered child in its own priority without introducing its parent", () => {
    const story = ticket("todo", { id: "s", priority: "low" });
    const child = ticket("in_review", { parent_id: "s", priority: "urgent" });
    render(<ActionBoardList items={[child]} allItems={[story, child]} scope="p1" grouping="priority" openId={null} onOpen={vi.fn()} />);
    expect(screen.getAllByRole("button", { name: /^Open T-/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Fold Urgent" })).toBeTruthy();
  });
});

describe("the summary strip and groups", () => {
  it("returns a deferred install to Needs you when its saved window arrives while the board stays open", async () => {
    vi.useFakeTimers();
    try {
      const windowStart = "2030-06-08T11:01";
      const startsAt = new Date(windowStart).getTime();
      vi.setSystemTime(startsAt - 60_000);
      const install = ticket("todo", {
        assignee: { type: "user", id: "operator" },
        description: "**Now:** Install the package.",
        scheduledStart: windowStart,
        metadata: {
          installWindowDecision: "deferred", installWindowRequest: "Install the package.",
          installWindowStart: windowStart, installWindowEnd: "", installWindowDeferredUntil: startsAt,
        },
      });
      render(<Tab items={[install]} />);
      const count = () => screen.getByRole("button", { name: /need you/i }).textContent;
      expect(count()).toContain("0need you");
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(count()).toContain("1need you");
    } finally {
      vi.useRealTimers();
    }
  });

  it("filters by ticket tags together with a quick chip and clears both", () => {
    render(<Tab items={[
      ticket("in_review", { labels: ["type:bug", "gateway"] }),
      ticket("todo", { labels: ["gateway"] }), ticket("in_review", { labels: ["board"] }),
    ]} />);
    const toolbar = within(screen.getByRole("toolbar", { name: "Summary and filters" }));
    fireEvent.click(toolbar.getByRole("button", { name: "Tags" }));
    const menu = within(screen.getByRole("menu", { name: "Tags filter" }));
    expect(menu.queryByRole("menuitemcheckbox", { name: /type:bug/ })).toBeNull();
    fireEvent.click(menu.getByRole("menuitemcheckbox", { name: /gateway/ }));
    fireEvent.click(toolbar.getByRole("button", { name: /in review/ }));
    expect(document.querySelectorAll(".lens-abl-row")).toHaveLength(1);
    expect(screen.getByText("Ticket 1")).toBeTruthy();
    fireEvent.click(toolbar.getByRole("button", { name: "Clear filters" }));
    expect(document.querySelectorAll(".lens-abl-row")).toHaveLength(3);
    // C-097: with no quick filter chosen, "All" is the pressed pill.
    expect(toolbar.queryAllByRole("button", { pressed: true }).map((button) => button.getAttribute("aria-label"))).toEqual(["All: 3 counted"]);
  });

  it("highlights only the selected quick filter and clears it on a second click", () => {
    render(<Tab items={[ticket("todo"), ticket("blocked")]} />);
    const toolbar = within(screen.getByRole("toolbar", { name: "Summary and filters" }));
    const needYou = toolbar.getByRole("button", { name: /need you/ });
    expect(needYou.querySelector(".lens-abl-human-avatar")).toBeTruthy();
    for (const name of [/need you/, /in review/, /blocked/, /stale/]) {
      const chip = toolbar.getByRole("button", { name });
      fireEvent.click(chip);
      expect(toolbar.queryAllByRole("button", { pressed: true })).toEqual([chip]);
    }
    fireEvent.click(toolbar.getByRole("button", { name: /stale/ }));
    // C-097: clearing the quick filter presses "All" again.
    expect(toolbar.queryAllByRole("button", { pressed: true }).map((button) => button.getAttribute("aria-label"))).toEqual(["All: 2 counted"]);
    expect(screen.getByText("Ticket 1")).toBeTruthy();
  });

  it("counts from the data, filters on a chip, and marks the waiting ticket in its own status", () => {
    const items = [
      ticket("in_review", { title: "Mine", assignee: { type: "user", id: "operator" }, description: "**Now:** Install r9d: passed peer",
        latestUpdate: { id: "u1", kind: "progress", body: "2026-11-25 18:22 PHT — **Install r9d**: passed peer", author: "peer", auto: false, createdAt: NOW } } as never),
      ticket("in_review", { title: "Peer's", assignee: { type: "user", id: "peer" } }),
      ticket("blocked", { title: "Stuck" }),
      ticket("in_progress", { title: "Old", statusChangedAt: NOW - 3 * 86_400_000 }),
    ];
    render(<Tab items={items} />);
    const strip = screen.getByRole("toolbar", { name: "Summary and filters" });
    const chip = (word: string) => within(strip).getByRole("button", { name: new RegExp(`${word}`) });
    expect(chip("need you").textContent).toContain("1need you");
    expect(chip("in review").textContent).toContain("2");
    expect(chip("blocked").textContent).toContain("1");
    expect(chip("stale").textContent).toContain("1");
    const mine = screen.getByRole("button", { name: "Open T-1 Mine" });
    expect(mine.closest("[data-group]")?.getAttribute("data-group")).toBe("in_review");
    expect(within(mine).getByText("YOU")).toBeTruthy();
    expect(document.querySelector(".lens-abl-l2")).toBeNull();
    // The reviewer is the owner with the eye.
    expect(screen.getByRole("button", { name: "Open T-2 Peer's" }).querySelector(".lens-abl-rv")).toBeTruthy();
    // The amber age.
    expect(screen.getByRole("button", { name: "Open T-4 Old" }).querySelector(".lens-abl-age")!.getAttribute("data-stale")).toBe("true");
    fireEvent.click(chip("blocked"));
    expect(screen.queryByText("Mine")).toBeNull();
    expect(screen.getByText("Stuck")).toBeTruthy();
  });

  it("counts only its own project's tickets, whatever else the store holds", () => {
    const mine = [ticket("in_review", { title: "Ours" })];
    const theirs = [ticket("in_review", { title: "Theirs", egregoreProjectId: "p2" }), ticket("blocked", { egregoreProjectId: "p2" })];
    function Scoped() {
      return <ActionBoardList items={mine} allItems={[...mine, ...theirs]} scope="p1" openId={null} onOpen={() => undefined} />;
    }
    render(<Scoped />);
    const strip = screen.getByRole("toolbar", { name: "Summary and filters" });
    expect(within(strip).getByRole("button", { name: /in review/ }).textContent).toContain("1");
    expect(within(strip).getByRole("button", { name: /blocked/ }).textContent).toContain("0");
  });

  it("regroups by assignee: the person first, each owner's load", () => {
    const items = [ticket("in_progress", { assignee: { type: "user", id: "pilot" } }), ticket("todo", { assignee: { type: "user", id: "operator" } })];
    render(<Tab items={items} grouping="assignee" />);
    const names = Array.from(document.querySelectorAll(".lens-abl-gn"), (node) => node.textContent);
    expect(names).toEqual(["You", "pilot"]);
  });
});

describe("the Board card", () => {
  it("places the child card under its own status and exposes its parent and tags", () => {
    const story = ticket("todo", { title: "Parent" });
    const child = ticket("in_progress", { title: "Child", parent_id: story.id, labels: ["type:bug", "gateway"] });
    const onOpen = vi.fn();
    render(<KanbanBoard items={[child]} allItems={[story, child]} scope="p1" selectedId={null}
      onSelect={vi.fn()} onMove={vi.fn()} onOpenDetail={vi.fn()} onOpenTicket={onOpen} />);
    const card = screen.getByRole("button", { name: "Open T-2 Child" });
    expect(card.closest("[data-column]")?.getAttribute("data-column")).toBe("in_progress");
    expect(within(card).getByText("gateway")).toBeTruthy();
    const crumb = within(card).getByRole("button", { name: /story T-1/i });
    fireEvent.click(crumb);
    fireEvent.click(crumb, { metaKey: true });
    fireEvent(crumb, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(onOpen.mock.calls).toEqual([
      [story.id, "rail", crumb], [story.id, "popup", crumb], [story.id, "popup", crumb],
    ]);
    expect(screen.queryByRole("button", { name: "Open T-1 Parent" })).toBeNull();
  });

  it("counts a column by the board's one rule: a subtask shown as its own card is no ticket more", () => {
    const story = ticket("todo", { title: "Story" });
    const child = ticket("todo", { title: "Subtask", parent_id: story.id });
    const solo = ticket("backlog", { title: "Solo" });
    const items = [story, child, solo];
    render(<KanbanBoard items={items} allItems={items} scope="p1" selectedId={null}
      onSelect={vi.fn()} onMove={vi.fn()} onOpenDetail={vi.fn()} onOpenTicket={vi.fn()} />);
    const todo = document.querySelector<HTMLElement>("[data-column=todo]")!;
    expect(within(todo).getAllByRole("button", { name: /^Open T-/ })).toHaveLength(2);
    const strip = libraryCounts(items, items);
    expect(todo.querySelector(".lens-board-kanban-col-count")?.textContent).toBe(String(strip.todo));
    expect(strip.todo).toBe(1);
    const backlog = document.querySelector<HTMLElement>("[data-column=backlog]")!;
    expect(backlog.querySelector(".lens-board-kanban-col-count")?.textContent).toBe(String(strip.backlog));
  });

  it("opens the ticket in the rail, outlined, with nothing unfolding in its column", () => {
    const items = [ticket("todo", { title: "Card one" }), ticket("in_review", { title: "Card two" })];
    function Board() {
      const [openId, setOpenId] = useStateCompat<string | null>(null);
      const openTicket = useOpenTicket({ items, onOpened: setOpenId });
      return <KanbanBoard items={items} scope="p1" selectedId={openId} onSelect={() => undefined} onMove={() => undefined}
        onOpenDetail={() => { throw new Error("never in place"); }} onOpenTicket={(id, target, from) => void openTicket(id, target, from)} />;
    }
    render(<Board />);
    const card = screen.getByRole("button", { name: "Open T-1 Card one" });
    fireEvent.click(card);
    expect(openInRail).toHaveBeenLastCalledWith("T-1", null);
    expect(card.getAttribute("data-selected")).toBe("true");
    expect(document.querySelector(".lens-project-action-detail, .lens-board-detail-aside")).toBeNull();
  });
});

describe("Horizon ticket library", () => {
  it("sorts across stages and keeps project and track labels tied to the right ticket", () => {
    const older = ticket("in_review", { title: "Review" });
    const latest = ticket("todo", { title: "Build", updatedAt: NOW - 2_000, trackId: "track-2" });
    const items = [older, latest];
    const scopeLabel = vi.fn(() => "Lens");
    render(<ActionBoardList library hideSummary items={items} grouping="flat" sort="updated" openId={null}
      projectLabel={scopeLabel} trackLabel={id => id === "track-2" ? "Editor" : ""} onOpen={vi.fn()} />);
    const rows = screen.getAllByRole("button", { name: /^Open T-/ });
    expect(rows.map(row => row.getAttribute("data-ticket"))).toEqual([latest.id, older.id]);
    expect(within(rows[0]).getByText("Lens")).toBeTruthy();
    expect(within(rows[0]).getByText("Editor")).toBeTruthy();
    expect(within(rows[0]).getByText("Just now")).toBeTruthy();
    expect(within(rows[1]).queryByText("Editor")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Fold / })).toBeNull();
    expect(items[0]).toBe(older);
  });

  it("keeps keyboard, Ctrl-click and middle-click destinations on library rows", () => {
    const onOpen = vi.fn();
    const item = ticket("todo");
    render(<ActionBoardList library hideSummary items={[item]} scope="p1" grouping="flat"
      openId={null} onOpen={onOpen} />);
    const row = screen.getByRole("button", { name: "Open T-1 Ticket 1" });
    fireEvent.keyDown(row, { key: "Enter" });
    fireEvent.keyDown(row, { key: " ", metaKey: true });
    fireEvent.click(row, { ctrlKey: true });
    fireEvent(row, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    expect(onOpen.mock.calls).toEqual([
      [item.id, "rail", row], [item.id, "popup", row], [item.id, "popup", row], [item.id, "popup", row],
    ]);
  });

  it("portals the Filter menu outside its toolbar wrapper, supports Arrow/Home/End nav, and restores focus on Escape", async () => {
    const items = [
      ticket("todo", { title: "First", priority: "high" }),
      ticket("in_review", { title: "Second", priority: "low" }),
    ];
    render(<ActionBoardList items={items} scope="p1" openId={null} onOpen={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: "Filter" });
    const wrap = trigger.closest(".lens-abl-flwrap");
    expect(wrap).toBeTruthy();

    trigger.focus();
    fireEvent.click(trigger);
    const menu = await screen.findByRole("menu", { name: "Filter filter" });
    expect(wrap?.contains(menu)).toBe(false);
    expect(document.body.contains(menu)).toBe(true);

    const options = within(menu).getAllByRole("menuitemcheckbox");
    expect(options.length).toBeGreaterThanOrEqual(2);
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(options[0]);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(options[1]);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(options[options.length - 1]);

    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Filter filter" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
