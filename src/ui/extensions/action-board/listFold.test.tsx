// @vitest-environment jsdom
// The List view's sections fold (Owner, 2026-11-25): each section header folds
// and unfolds its rows, the count stays, and what is folded is remembered per
// board in this browser. Storage is a convenience: without it the fold still
// works for the view.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __actionColumnsTest } from "./actionBoardColumns";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { TickTickActionList } from "./ActionBoardViews";

function ticket(id: string, status: string, title: string): ActionItem {
  return { ...EMPTY_DRAFT, id, ref: null, title, status, egregoreProjectId: "p1", createdAt: 1, updatedAt: 1 };
}

const items = [ticket("a", "todo", "First todo"), ticket("b", "todo", "Second todo"), ticket("c", "in_progress", "Doing it")];
const list = (scope = "p1") => (
  <TickTickActionList scope={scope} items={items} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} />
);

beforeEach(() => {
  __actionColumnsTest.reset();
  window.localStorage.clear();
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await act(async () => undefined);
});

describe("List view sections", () => {
  it("fold and unfold from the header, keeping the count", () => {
    render(list());
    const fold = screen.getByRole("button", { name: "Fold Todo" });
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("First todo")).toBeTruthy();
    fireEvent.click(fold);
    expect(screen.queryByText("First todo")).toBeNull();
    expect(screen.queryByText("Second todo")).toBeNull();
    expect(screen.getByText("Doing it")).toBeTruthy();
    const unfold = screen.getByRole("button", { name: "Unfold Todo" });
    expect(unfold.getAttribute("aria-expanded")).toBe("false");
    expect(unfold.closest("header")!.textContent).toContain("2");
    // The whole header toggles too.
    fireEvent.click(unfold.closest("header")!);
    expect(screen.getByText("First todo")).toBeTruthy();
  });

  it("remembers what is folded per board, and another board starts unfolded", () => {
    const first = render(list());
    fireEvent.click(screen.getByRole("button", { name: "Fold Todo" }));
    first.unmount();
    render(list());
    expect(screen.queryByText("First todo")).toBeNull();
    expect(screen.getByRole("button", { name: "Unfold Todo" })).toBeTruthy();
    cleanup();
    render(list("p2"));
    expect(screen.getByRole("button", { name: "Fold Todo" })).toBeTruthy();
  });

  it("still folds for this view when storage cannot be used", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    render(list());
    fireEvent.click(screen.getByRole("button", { name: "Fold Todo" }));
    expect(screen.queryByText("First todo")).toBeNull();
  });

  it.each(["[]", "null", "123", "\"oops\"", "{bad json"])("heals a stored value of %s on the first fold and remembers it", (stored) => {
    window.localStorage.setItem("lens.action-board.list-folded.v1", stored);
    const first = render(list());
    expect(screen.getByText("First todo")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Fold Todo" }));
    first.unmount();
    render(list());
    expect(screen.queryByText("First todo")).toBeNull();
  });

  it("never shows one board's folds on another, not even on the render that switches boards", () => {
    const view = render(list("p1"));
    fireEvent.click(screen.getByRole("button", { name: "Fold Todo" }));
    const seen: boolean[] = [];
    const Spy = () => {
      seen.push(document.querySelector('[aria-label="Unfold Todo"]') !== null);
      return null;
    };
    view.rerender(<>{list("p2")}<Spy /></>);
    expect(screen.getByRole("button", { name: "Fold Todo" })).toBeTruthy();
    expect(screen.getByText("First todo")).toBeTruthy();
    view.rerender(list("p1"));
    expect(screen.getByRole("button", { name: "Unfold Todo" })).toBeTruthy();
  });

  it("starts Done folded, keeps the count, and remembers when the person unfolds it", () => {
    const withDone = [...items, ticket("d", "done", "Shipped it")];
    const done = (scope = "p1") => (
      <TickTickActionList scope={scope} items={withDone} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} />
    );
    const first = render(done());
    expect(screen.queryByText("Shipped it")).toBeNull();
    const unfold = screen.getByRole("button", { name: "Unfold Done" });
    expect(unfold.closest("header")!.textContent).toContain("1");
    // Other sections are open as before.
    expect(screen.getByText("First todo")).toBeTruthy();
    fireEvent.click(unfold);
    expect(screen.getByText("Shipped it")).toBeTruthy();
    first.unmount();
    render(done());
    expect(screen.getByText("Shipped it")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fold Done" })).toBeTruthy();
  });

  it("reads an older stored list of folded sections as folded", () => {
    window.localStorage.setItem("lens.action-board.list-folded.v1", JSON.stringify({ p1: ["todo"] }));
    render(list());
    expect(screen.queryByText("First todo")).toBeNull();
    expect(screen.getByRole("button", { name: "Unfold Todo" })).toBeTruthy();
  });
});
