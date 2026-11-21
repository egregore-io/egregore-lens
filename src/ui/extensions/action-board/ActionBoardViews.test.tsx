// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { KanbanBoard, TickTickActionList } from "./ActionBoardViews";

const item = {
  ...EMPTY_DRAFT,
  id: "a1",
  ref: "T-7",
  title: "Write the notes",
  createdAt: 1,
  updatedAt: 1,
} as ActionItem;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("task aliases in rows", () => {
  it("shows the alias in a list row and copies it without opening the row", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onSelect = vi.fn();
    render(<TickTickActionList items={[item]} selectedId={null} onMove={vi.fn()} onSelect={onSelect} />);
    const copy = screen.getByRole("button", { name: "Copy task alias T-7" });
    expect(copy.textContent).toBe("T-7");
    fireEvent.keyDown(copy, { key: "Enter" });
    fireEvent.click(copy);
    expect(writeText).toHaveBeenCalledWith("T-7");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("shows the alias on a board card", () => {
    const onOpenDetail = vi.fn();
    render(
      <KanbanBoard
        items={[item]}
        selectedId={null}
        onMove={vi.fn()}
        onSelect={vi.fn()}
        onOpenDetail={onOpenDetail}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy task alias T-7" }));
    expect(onOpenDetail).not.toHaveBeenCalled();
  });

  it("shows no alias control before the store has served one", () => {
    render(
      <TickTickActionList items={[{ ...item, ref: null }]} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} />,
    );
    expect(screen.queryByRole("button", { name: /Copy task alias/ })).toBeNull();
  });
});
