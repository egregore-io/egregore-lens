// @vitest-environment jsdom
// The story strip above a subtask (v27, C-120): "Subtask of <story>", the
// story's progress, and this ticket's place among the story's subtasks.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";

const store = vi.hoisted(() => ({ items: [] as unknown[] }));
vi.mock("./actionBoardStore", async (load) => ({
  ...(await load<object>()),
  usePersistentActionItems: () => [store.items],
}));

import { TicketStoryStrip, storyPosition } from "./TicketStoryStrip";

function item(id: string, patch: Partial<ActionItem> = {}): ActionItem {
  return { ...EMPTY_DRAFT, id, ref: `T-${id}`, title: `Ticket ${id}`, createdAt: 1, updatedAt: 1, ...patch } as ActionItem;
}

const story = item("10", { title: "Ship the board" });
// The story lists work in hand first: the review comes before the two not started.
const first = item("11", { parent_id: "10", status: "todo" });
const second = item("12", { parent_id: "10", status: "todo" });
const inReview = item("13", { parent_id: "10", status: "in_review" });

afterEach(() => cleanup());

describe("the story strip", () => {
  it("places a subtask among its story's subtasks in the order the story lists them", () => {
    const items = [story, first, second, inReview];
    expect(storyPosition(items, story, "13")).toEqual({ index: 1, total: 3 });
    expect(storyPosition(items, story, "12")).toEqual({ index: 3, total: 3 });
    expect(storyPosition(items, undefined, "12")).toBeNull();
    expect(storyPosition(items, story, "99")).toBeNull();
  });

  it("reads Subtask of <story>, the progress, then the position; the story opens on click", () => {
    store.items = [story, first, second, inReview];
    const onOpen = vi.fn();
    render(<TicketStoryStrip ticketId="12" path={[story]} progress={{ done: 0, total: 3 }} onOpen={onOpen} />);
    const strip = screen.getByRole("navigation", { name: "Parent tasks" });
    expect(strip.textContent).toContain("Subtask of");
    expect(strip.textContent).toContain("Ship the board");
    const position = strip.querySelector<HTMLElement>(".lens-task-path-position")!;
    expect(position.textContent).toBe("3 of 3");
    expect(position.title).toBe("Subtask 3 of 3 of T-10");
    expect(strip.querySelector(".lens-task-path-progress")!.textContent).toBe("0/3");
    fireEvent.click(within(strip).getByRole("button", { name: "Open T-10 Ship the board" }));
    expect(onOpen).toHaveBeenCalledWith(story);
  });

  it("a ticket the board does not list under its story shows the path without a position", () => {
    store.items = [story];
    render(<TicketStoryStrip ticketId="12" path={[story]} onOpen={() => undefined} />);
    const strip = screen.getByRole("navigation", { name: "Parent tasks" });
    expect(strip.textContent).not.toContain("Subtask of");
    expect(strip.querySelector(".lens-task-path-position")).toBeNull();
  });
});
