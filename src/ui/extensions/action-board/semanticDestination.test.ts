// Board successor 6 (Bravo 2026-11-24): a row's Mark done and Reopen resolve
// where they go from the board's columns at the click, never from the
// render, and refuse when the gesture's meaning changed since the row was
// drawn. Lane controls beside Bravo's two "df7713:" witnesses.
import { beforeEach, expect, it } from "vitest";
import { BoardGestureRefused } from "@/stores/actionColumns/boardIntent";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import type { ActionItem } from "./actionBoardModel";
import { semanticDestination } from "./ActionBoardViews";

const ticket = (status: string) => ({ id: "a1", status, egregoreProjectId: "p1" }) as unknown as ActionItem;

/** p1's built-ins with "done" re-kinded active and "shipped" the done kind. */
function shipped() {
  const base = builtInColumns("p1");
  const done = base.columns.find((column) => column.id === "done")!;
  return {
    ...base,
    columns: [
      ...base.columns.map((column) => (column.id === "done" ? { ...column, kind: "active" as const } : column)),
      { ...done, id: "shipped", name: "Shipped", position: done.position + 0.5 },
    ],
  };
}

beforeEach(() => {
  __actionColumnsTest.reset();
});

it("Mark done goes to the done-kind column as it is now", () => {
  __actionColumnsTest.publish(builtInColumns("p1"));
  expect(semanticDestination(ticket("todo"), false)).toBe("done");
  __actionColumnsTest.publish(shipped());
  expect(semanticDestination(ticket("todo"), false)).toBe("shipped");
});

it("Reopen goes to the fallback column as it is now", () => {
  __actionColumnsTest.publish({ ...builtInColumns("p1"), fallback_id: "backlog" });
  expect(semanticDestination(ticket("done"), true)).toBe("backlog");
});

it("a Mark done drawn before the ticket's column became done-kind is refused, with its reason", () => {
  __actionColumnsTest.publish(shipped());
  const result = semanticDestination(ticket("shipped"), false);
  expect(result).toBeInstanceOf(BoardGestureRefused);
  expect((result as BoardGestureRefused).message).toMatch(/already in a done column/);
});

it("a Reopen drawn before the ticket's column stopped being done-kind is refused, with its reason", () => {
  __actionColumnsTest.publish(shipped());
  const result = semanticDestination(ticket("done"), true);
  expect(result).toBeInstanceOf(BoardGestureRefused);
  expect((result as BoardGestureRefused).message).toMatch(/no longer in a done column/);
});

it("no done-kind column now: no destination (the row refuses with the board's reason)", () => {
  const base = builtInColumns("p1");
  __actionColumnsTest.publish({ ...base, columns: base.columns.map((column) => (column.kind === "done" ? { ...column, kind: "active" as const } : column)) });
  expect(semanticDestination(ticket("todo"), false)).toBeNull();
});
