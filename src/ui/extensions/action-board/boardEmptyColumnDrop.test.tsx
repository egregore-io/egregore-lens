// @vitest-environment jsdom
// Board successor 7 (live check 2026-11-24): dropping a card onto an EMPTY
// column. An empty column is drawn as a strip and opens as the drop target on
// dragover; opening it puts a different element under the pointer, and
// Chromium then fires dragleave on the old one with NO relatedTarget. That
// inner leave must not close the target again (it did: the column collapsed,
// the browser's last dragover was not accepted, and the drop never came).
// The real BoardColumnsViewport with the real card drag.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BoardColumnsViewport, statusColumns } from "./BoardColumnsViewport";
import { useActionCardDrag } from "./useActionCardDrag";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import type { ActionItem } from "./actionBoardModel";

const items = [{ id: "t1", title: "Wire it", status: "in_progress", egregoreProjectId: "p1" }] as unknown as ActionItem[];

function Board({ onMove }: { onMove: (id: string, status: string) => void }) {
  const drag = useActionCardDrag(items, (item, status) => onMove(item.id, status));
  return (
    <BoardColumnsViewport className="lens-board-kanban-scroll" columnClassName="lens-board-kanban-col"
      columns={statusColumns(items, "p1")} columnProps={drag.columnProps}>
      {({ status, items: rows, column }) => (
        <>
          <h2>{column?.name ?? status}</h2>
          <div className="lens-board-kanban-col-body">
            {rows.length === 0 ? <div data-testid={`empty-${status}`}>Drop actions here</div> : rows.map((row) => (
              <div key={row.id} data-testid={`card-${row.id}`} {...drag.cardProps(row.id)}>{row.title}</div>
            ))}
          </div>
        </>
      )}
    </BoardColumnsViewport>
  );
}

const transfer = () => {
  const data = new Map<string, string>();
  return { effectAllowed: "", dropEffect: "", setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? "" };
};
const column = (name: string) => screen.getByRole("heading", { name }).closest("section")!;
/** A drag event with pointer coordinates (jsdom has no DragEvent: a MouseEvent carrying the transfer). */
function dragAt(type: string, clientX: number, clientY: number, dataTransfer: ReturnType<typeof transfer>) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, relatedTarget: null });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  return event;
}

beforeEach(() => {
  __actionColumnsTest.reset();
  __actionColumnsTest.publish(builtInColumns("p1"));
});
afterEach(() => cleanup());

it("an inner dragleave (no relatedTarget, pointer still inside) keeps the empty column open, and the drop lands", () => {
  const onMove = vi.fn();
  render(<Board onMove={onMove} />);
  const dataTransfer = transfer();
  fireEvent.dragStart(screen.getByTestId("card-t1"), { dataTransfer });
  const todo = column("Todo");
  expect(todo.getAttribute("data-collapsed")).toBe("true");
  fireEvent.dragOver(todo.querySelector("h2")!, { dataTransfer });
  expect(todo.getAttribute("data-collapsed")).toBe("false");
  // The column opened: its box now holds the pointer.
  vi.spyOn(todo, "getBoundingClientRect").mockReturnValue({ left: 100, right: 276, top: 0, bottom: 400, width: 176, height: 400, x: 100, y: 0, toJSON: () => ({}) });
  // Opening the column put another element under the pointer: Chromium enters
  // it (the drop is allowed only if that is accepted) and leaves the old one
  // with no relatedTarget.
  expect(fireEvent(screen.getByTestId("empty-todo"), dragAt("dragenter", 120, 60, dataTransfer))).toBe(false);
  fireEvent(todo.querySelector("h2")!, dragAt("dragleave", 120, 60, dataTransfer));
  expect(todo.getAttribute("data-collapsed")).toBe("false");
  expect(todo.getAttribute("data-drag-over")).toBe("true");
  fireEvent.drop(screen.getByTestId("empty-todo"), { dataTransfer });
  expect(onMove).toHaveBeenCalledWith("t1", "todo");
});

it("a real leave (pointer outside the column) closes it again", () => {
  render(<Board onMove={vi.fn()} />);
  const dataTransfer = transfer();
  fireEvent.dragStart(screen.getByTestId("card-t1"), { dataTransfer });
  const todo = column("Todo");
  fireEvent.dragOver(todo.querySelector("h2")!, { dataTransfer });
  vi.spyOn(todo, "getBoundingClientRect").mockReturnValue({ left: 100, right: 276, top: 0, bottom: 400, width: 176, height: 400, x: 100, y: 0, toJSON: () => ({}) });
  fireEvent(todo, dragAt("dragleave", 400, 60, dataTransfer));
  expect(todo.getAttribute("data-collapsed")).toBe("true");
});
