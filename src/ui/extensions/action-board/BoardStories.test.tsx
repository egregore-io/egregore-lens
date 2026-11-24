// @vitest-environment jsdom
// Stories and subtasks on the board (C37 "Stories and subtasks"): a story's
// subtasks fold inside its card with derived progress (done out of
// not-dropped), never as cards of their own; any top-level card can take a
// subtask; totals count stories and standalone cards, never subtasks too.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __actionColumnsTest } from "./actionBoardColumns";
import { EMPTY_DRAFT, countedItems, storyCards, storyProgress, type ActionItem } from "./actionBoardModel";
import { KanbanBoard, TickTickActionList } from "./ActionBoardViews";

function ticket(id: string, status: string, fields: Partial<ActionItem> = {}): ActionItem {
  return { ...EMPTY_DRAFT, id, ref: null, title: `Ticket ${id}`, status, egregoreProjectId: "p1", createdAt: 1, updatedAt: 1, ...fields };
}

const story = ticket("story", "in_progress", { title: "Story" });
const children = [
  ticket("c1", "done", { parent_id: "story", title: "Slice one" }),
  ticket("c2", "in_progress", { parent_id: "story", title: "Slice two" }),
  ticket("c3", "cancelled", { parent_id: "story", title: "Slice three" }),
];
const standalone = ticket("solo", "todo", { title: "Solo" });
const all = [story, ...children, standalone];

beforeEach(() => __actionColumnsTest.reset());
afterEach(async () => {
  cleanup();
  await act(async () => undefined);
});

describe("story cards", () => {
  it("fold their subtasks inside with derived progress; subtasks are never cards of their own", () => {
    const onOpenDetail = vi.fn();
    render(<KanbanBoard scope="p1" items={all} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={onOpenDetail} onCreateSubtask={vi.fn()} />);
    expect(screen.queryByText("Slice one")).toBeNull();
    expect(screen.getAllByRole("article")).toHaveLength(2);
    const card = screen.getByText("Story").closest("article")!;
    expect(within(card).getByRole("progressbar", { name: "Subtasks of Story done" }).getAttribute("aria-valuenow")).toBe("1");
    expect(within(card).getByText("1/2")).toBeTruthy();
    const toggle = within(card).getByRole("button", { name: "Subtasks of Story" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    for (const title of ["Slice one", "Slice two", "Slice three"]) expect(within(card).getByText(title)).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Open Slice two" }));
    expect(onOpenDetail).toHaveBeenCalledWith("c2");
  });

  it("a standalone card shows no progress and takes a subtask", () => {
    const onCreateSubtask = vi.fn();
    render(<KanbanBoard scope="p1" items={all} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} onCreateSubtask={onCreateSubtask} />);
    const card = screen.getByText("Solo").closest("article")!;
    expect(within(card).queryByRole("progressbar")).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "Add subtask to Solo" }));
    const input = within(card).getByRole("textbox", { name: "Subtask title" });
    fireEvent.change(input, { target: { value: "First slice" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCreateSubtask).toHaveBeenCalledWith(expect.objectContaining({ id: "solo" }), "First slice", expect.objectContaining({ target: "solo" })); // adapted: the intent taken when the field opened
  });

  it("the list view shows stories and standalone rows only", () => {
    render(<TickTickActionList scope="p1" items={all} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} />);
    expect(screen.getByText("Story")).toBeTruthy();
    expect(screen.queryByText("Slice two")).toBeNull();
  });
});

describe("stories in the default list", () => {
  it("a story row reveals its subtasks with progress, opens one and adds one, without switching to Kanban", () => {
    const onSelect = vi.fn();
    const onCreateSubtask = vi.fn();
    render(<TickTickActionList scope="p1" items={all} allItems={all} selectedId={null} onMove={vi.fn()} onSelect={onSelect} onCreateSubtask={onCreateSubtask} />);
    const row = screen.getByText("Story").closest(".lens-board-triage-item")!;
    expect(within(row as HTMLElement).getByText("1/2")).toBeTruthy();
    fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "Subtasks of Story" }));
    fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "Open Slice two" }));
    expect(onSelect).toHaveBeenCalledWith("c2");
    fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "Add subtask to Story" }));
    const input = within(row as HTMLElement).getByRole("textbox", { name: "Subtask title" });
    fireEvent.change(input, { target: { value: "Slice four" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCreateSubtask).toHaveBeenCalledWith(expect.objectContaining({ id: "story" }), "Slice four", expect.objectContaining({ target: "story" })); // adapted: the intent taken when the field opened
  });

  it("a search that matches only a subtask shows its story with that subtask revealed", () => {
    const matched = [children[1]]; // the filter kept only "Slice two"
    const { cards, revealed } = storyCards(matched, all);
    expect(cards.map((item) => item.id)).toEqual(["story"]);
    expect([...revealed]).toEqual(["story"]);
    render(<TickTickActionList scope="p1" items={matched} allItems={all} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} />);
    expect(screen.getByText("Story")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Subtasks of Story" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Open Slice two" })).toBeTruthy();
  });
});

describe("progress and totals", () => {
  it("progress is done out of not-dropped; all dropped and no subtasks read as such", () => {
    expect(storyProgress(children)).toEqual({ done: 1, total: 2, allDropped: false });
    expect(storyProgress([ticket("x", "cancelled", { parent_id: "s" })])).toEqual({ done: 0, total: 0, allDropped: true });
    expect(storyProgress([])).toBeNull();
  });

  it("totals count stories and standalone tickets, never their subtasks too", () => {
    expect(countedItems(all).map((item) => item.id)).toEqual(["story", "solo"]);
    // A subtask whose story is gone (a legacy edge) counts as its own ticket.
    expect(countedItems([ticket("orphan", "todo", { parent_id: "gone" })]).map((item) => item.id)).toEqual(["orphan"]);
  });
});
