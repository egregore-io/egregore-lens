// @vitest-environment jsdom
// A fold choice survives a quick quit (hand check 2026-11-25: Done opened,
// Lens restarted about 3 s later, Done was folded again). The renderer's
// localStorage write is synchronous, but the browser commits it to disk
// later; a fold or unfold therefore asks the desktop shell to flush storage
// at once, after the choice is in storage. List and Board both.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { KanbanBoard, TickTickActionList } from "./ActionBoardViews";

function ticket(id: string, status: string): ActionItem {
  return { ...EMPTY_DRAFT, id, ref: null, title: `Ticket ${id}`, status, egregoreProjectId: "p1", createdAt: 1, updatedAt: 1 };
}
const items = [ticket("a", "todo"), ticket("d", "done")];

let flushes: Array<string | null> = [];
beforeEach(() => {
  __actionColumnsTest.reset();
  __actionColumnsTest.publish(builtInColumns("p1"));
  window.localStorage.clear();
  flushes = [];
  // What storage holds at the moment the flush is asked for.
  (window as unknown as { lensElectron?: unknown }).lensElectron = {
    flushStorage: vi.fn(async () => {
      flushes.push(window.localStorage.getItem("lens.action-board.board-folded.v1") ?? window.localStorage.getItem("lens.action-board.list-folded.v1"));
    }),
  };
});
afterEach(async () => {
  cleanup();
  delete (window as unknown as { lensElectron?: unknown }).lensElectron;
  await act(async () => undefined);
});

describe("a fold choice is flushed to disk at once", () => {
  it("Board: opening Done writes storage and flushes it in the same click", () => {
    render(<KanbanBoard scope="p1" items={items} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Unfold Done" }));
    expect(JSON.parse(window.localStorage.getItem("lens.action-board.board-folded.v1")!)).toEqual({ p1: { done: false } });
    expect(flushes).toEqual([JSON.stringify({ p1: { done: false } })]);
  });

  it("List: unfolding Done writes storage and flushes it in the same click", () => {
    render(<TickTickActionList scope="p1" items={items} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Unfold Done" }));
    expect(JSON.parse(window.localStorage.getItem("lens.action-board.list-folded.v1")!)).toEqual({ p1: { done: false } });
    expect(flushes).toEqual([JSON.stringify({ p1: { done: false } })]);
  });

  it("still folds when there is no desktop shell or the flush fails", () => {
    (window as unknown as { lensElectron?: unknown }).lensElectron = { flushStorage: () => Promise.reject(new Error("gone")) };
    render(<KanbanBoard scope="p1" items={items} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Unfold Done" }));
    expect(screen.getByRole("button", { name: "Fold Done" })).toBeTruthy();
    delete (window as unknown as { lensElectron?: unknown }).lensElectron;
    fireEvent.click(screen.getByRole("button", { name: "Fold Done" }));
    expect(screen.getByRole("button", { name: "Unfold Done" })).toBeTruthy();
  });
});
