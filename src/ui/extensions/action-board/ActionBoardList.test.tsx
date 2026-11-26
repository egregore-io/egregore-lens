// @vitest-environment jsdom
// The redrawn list in the Action Board tab (Earl 2026-11-25): a click opens
// the ticket in the right rail and the row stays collapsed and outlined;
// Ctrl or middle click opens the pop-up; a story's subtasks unfold as rows
// in the same columns (six active, the rest folded); the summary chips
// filter; the Group switch regroups; the Board card opens the same way.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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

import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { ActionBoardList } from "./ActionBoardList";
import { KanbanBoard } from "./ActionBoardViews";
import { readTicketPopup, registerTicketPopupHost, resetTicketOpenForTest, useOpenTicket } from "./actionBoardTicketOpen";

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
function Tab({ items, grouping }: { items: ActionItem[]; grouping?: "status" | "assignee" | "story" }) {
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

describe("a click on a row", () => {
  it("routes owner clicks through the project's person peek without opening the ticket", () => {
    render(<Tab items={[ticket("todo", { assignee: { type: "profile", id: "neon" } })]} />);
    fireEvent.click(screen.getByTitle("Owner: neon"));
    expect(openedPerson).toHaveBeenCalledWith({ name: "neon", role: "Owner of this task", projectId: "p1" });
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
    const release = registerTicketPopupHost("board");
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

  it("leaves the ring (Mark done) and the caret to their own jobs", () => {
    const story = ticket("todo", { id: "s", title: "Story" });
    const items = [story, ticket("todo", { parent_id: "s", title: "Kid" })];
    render(<Tab items={items} />);
    fireEvent.click(screen.getByRole("button", { name: "Show subtasks of T-1" }));
    expect(openInRail).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Open T-2 Kid" })).toBeTruthy();
  });
});

describe("a story's subtasks", () => {
  it("unfold as indented rows in the same columns: six active, then N more; the finished fold", () => {
    const story = ticket("todo", { id: "s", title: "Hooks redesign" });
    const kids = [
      ...Array.from({ length: 9 }, (_, index) => ticket(index < 2 ? "in_progress" : "todo", { parent_id: "s", title: `Part ${index + 1}` })),
      ticket("done", { parent_id: "s", title: "Done part" }), ticket("done", { parent_id: "s", title: "Done part 2" }),
      ticket("cancelled", { parent_id: "s", title: "Dropped part" }),
    ];
    expect(kids).toHaveLength(12);
    render(<Tab items={[story, ...kids]} />);
    const parent = screen.getByRole("button", { name: "Open T-1 Hooks redesign" });
    // The compact mark on the parent: done of not dropped.
    expect(parent.querySelector(".lens-abl-sub")!.textContent).toBe("2/11");
    expect(screen.queryByText("Part 1")).toBeNull();
    fireEvent.click(within(parent).getByRole("button", { name: "Show subtasks of T-1" }));
    const kidRows = Array.from(document.querySelectorAll<HTMLElement>('.lens-abl-row[data-level="1"]'));
    expect(kidRows).toHaveLength(6);
    expect(kidRows.slice(0, 2).every((row) => row.dataset.kind === "active")).toBe(true);
    expect(screen.getByRole("button", { name: /^3 more/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "2 done · 1 dropped" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^3 more/ }));
    expect(document.querySelectorAll('.lens-abl-row[data-level="1"]')).toHaveLength(9);
    fireEvent.click(screen.getByRole("button", { name: "2 done · 1 dropped" }));
    expect(document.querySelectorAll('.lens-abl-row[data-level="1"]')).toHaveLength(12);
  });
});

describe("the summary strip and groups", () => {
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
    expect(toolbar.queryAllByRole("button", { pressed: true })).toHaveLength(0);
    expect(screen.getByText("Ticket 1")).toBeTruthy();
  });

  it("counts from the data, filters on a chip, and pins Needs you with its second line", () => {
    const items = [
      ticket("in_review", { title: "Mine", assignee: { type: "user", id: "earl" }, description: "**Now:** Install r9d: passed paul",
        latestUpdate: { id: "u1", kind: "progress", body: "2026-11-25 18:22 PHT — **Install r9d**: passed paul", author: "paul", auto: false, createdAt: NOW } } as never),
      ticket("in_review", { title: "Paul's", assignee: { type: "user", id: "paul" } }),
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
    const you = document.querySelector('.lens-abl-group[data-kind="you"]')!;
    expect(you.querySelector(".lens-abl-l2")!.textContent).toBe("Install r9d: passed paul");
    expect(within(you as HTMLElement).getByText("YOU", { selector: ".lens-abl-state *" })).toBeTruthy();
    // The reviewer is the owner with the eye.
    expect(screen.getByRole("button", { name: "Open T-2 Paul's" }).querySelector(".lens-abl-rv")).toBeTruthy();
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
    const items = [ticket("in_progress", { assignee: { type: "user", id: "peeta" } }), ticket("todo", { assignee: { type: "user", id: "earl" } })];
    render(<Tab items={items} grouping="assignee" />);
    const names = Array.from(document.querySelectorAll(".lens-abl-gn"), (node) => node.textContent);
    expect(names).toEqual(["You", "peeta"]);
  });
});

describe("references in the latest update", () => {
  it("are chips in the update column; the Needs you line is the latest update as plain text", async () => {
    const items = [
      ticket("in_review", { title: "Mine", assignee: { type: "user", id: "earl" }, description: "**Now:** Install !T-25 after review",
        latestUpdate: { id: "u1", kind: "progress", body: "## Install !T-25 after review", author: "paul", auto: false, createdAt: NOW } } as never),
      ticket("in_progress", { title: "Other", description: "**Now:** Round 3 waits for !T-25" }),
    ];
    render(<Tab items={items} />);
    await act(async () => undefined);
    // The text outside the chips (a chip keeps the written form for copying).
    const plain = (node: Element) => {
      const copy = node.cloneNode(true) as Element;
      copy.querySelectorAll(".lens-refchip").forEach((chip) => chip.remove());
      return copy.textContent ?? "";
    };
    const now = screen.getByRole("button", { name: "Open T-2 Other" }).querySelector(".lens-abl-now")!;
    expect(now.querySelector(".lens-refchip--ticket")).not.toBeNull();
    expect(plain(now)).toBe("Round 3 waits for ");
    const second = document.querySelector('.lens-abl-group[data-kind="you"] .lens-abl-l2')!;
    expect(second.querySelector(".lens-refchip")).toBeNull();
    expect(second.textContent).toBe("Install !T-25 after review");
  });
});

describe("the Board card", () => {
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
