// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { LensRuntimeContract } from "@/runtime";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { TicketLifecycle } from "./TicketLifecycle";
import { statusColumns } from "./BoardColumnsViewport";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";

const store = vi.hoisted(() => ({
  readActionBoardItems: vi.fn(),
  readActionBoardReadStatus: vi.fn(),
  subscribeActionBoardItems: () => () => {},
  refreshActionBoardItems: vi.fn(),
}));
vi.mock("./actionBoardStore", () => store);
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const task = (id: string, order: number | null, scope = "p"): ActionItem => ({
  ...EMPTY_DRAFT, id, status: "todo", sortOrder: order, egregoreProjectId: scope, createdAt: 1, updatedAt: 1,
});
const target = task("b", 1);
const rows = [target, task("other", 0, "q"), task("a", 0), task("c", null),
  { ...task("d", 0), status: "backlog" }, { ...task("idea", 0), idea: true }];
function setup(item = target) {
  const reorderTodo = vi.fn(async ({orderedItemIds}: {orderedItemIds: string[]}) => ({ok: true, orderedItemIds}));
  const runtime = { actionItems: { reorderTodo, startBoardItem: vi.fn() } } as unknown as LensRuntimeContract;
  store.readActionBoardItems.mockReturnValue(rows);
  store.readActionBoardReadStatus.mockReturnValue({state:"current"});
  render(<LensRuntimeProvider runtime={runtime}><TicketLifecycle item={item}/></LensRuntimeProvider>);
  return reorderTodo;
}
const click = (name: string) => fireEvent.click(screen.getByRole("button", {name}));

it("applies stable rank inside each project without reordering other projects or other columns", () => {
  const cards = [...rows.slice(0,4), task("e",1)];
  const ordered = statusColumns(cards).find(column => column.status === "todo");
  expect(ordered?.items.map(row => row.id)).toEqual(["a","other","b","e","c"]);
  expect(statusColumns(cards.filter(row => row.egregoreProjectId === "p"), "p")
    .find(column => column.status === "todo")?.items.map(row => row.id)).toEqual(["a","b","e","c"]);
  expect(cards[0]).toBe(target);
});

it.each([["Earlier", ["b","a","c"]], ["Later", ["a","c","b"]]] as [string, string[]][])(
  "moves a ticket %s in the complete project To do, independent of Start blockers", async (label, expected) => {
    const send = setup();
    click(label);
    await waitFor(() => expect(store.refreshActionBoardItems).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledExactlyOnceWith({ projectId:"p", orderedItemIds: expected });
  });

it("never sends empty scope as an unrestricted reorder", () => {
  setup(task("b",1,""));
  expect(screen.queryByRole("button", {name:"Earlier"})).toBeNull();
});

it("refuses a stale scope or changed list before writing", async () => {
  const send = setup();
  store.readActionBoardItems.mockReturnValue([task("b",1,"q"), ...rows.slice(1)]);
  click("Later");
  await screen.findByRole("alert");
  expect(send).not.toHaveBeenCalled();
});

it("refuses a stale read and a changed ordering of the neighbors", async () => {
  const send = setup();
  store.readActionBoardReadStatus.mockReturnValue({ state:"stale" });
  click("Earlier");
  await screen.findByRole("alert");
  store.readActionBoardReadStatus.mockReturnValue({ state:"current" });
  store.readActionBoardItems.mockReturnValue([target, task("a",3), task("c",0)]);
  click("Later");
  await screen.findByRole("alert");
  expect(send).not.toHaveBeenCalled();
});

it("refreshes and surfaces a partial acknowledgment instead of assuming every move succeeded", async () => {
  const send = setup();
  send.mockResolvedValueOnce({ ok: true, orderedItemIds:["a","c"] });
  click("Later");
  await screen.findByRole("alert");
  expect(store.refreshActionBoardItems).toHaveBeenCalledOnce();
});
