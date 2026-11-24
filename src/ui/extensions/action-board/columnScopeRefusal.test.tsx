// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { domainActionItemsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { builtInColumns, columnsState, refreshActionColumns } from "@/stores/actionColumns/actionColumns";
import { __actionColumnsTest } from "./actionBoardColumns";
import { KanbanBoard } from "./ActionBoardViews";

beforeEach(() => __actionColumnsTest.reset());
afterEach(cleanup);
const view = (scope: string) => <KanbanBoard scope={scope} items={[]} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} />;
function setup() {
  const list = vi.fn(async (scope: string) => builtInColumns(scope));
  const del = vi.fn(async (scope: string) => builtInColumns(scope));
  installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(),listColumns:list,deleteColumn:del}}));
  return {list,del};
}
async function openDelete() {
  await waitFor(() => expect(columnsState("p1")).toBe("loaded"));
  fireEvent.keyDown(screen.getByRole("button",{name:"Column menu: In Progress"}),{key:"Enter"});
  fireEvent.click(screen.getByRole("menuitem",{name:"Delete column"}));
  expect(screen.getByRole("group",{name:"Delete In Progress"})).toBeTruthy();
}
function confirmIfShown() {
  const group=screen.queryByRole("group",{name:"Delete In Progress"});
  if (group) fireEvent.click(within(group).getByRole("button",{name:"Delete"}));
}
it("does not replay p1's destructive confirmation on p2 of the same visit", async () => {
  const {del}=setup(); const v=render(view("p1"));
  await openDelete();
  v.rerender(view("p2"));
  await waitFor(()=>expect(columnsState("p2")).toBe("loaded"));
  confirmIfShown();
  expect(del.mock.calls).toEqual([]);
});
it("denies a pending destructive confirmation after column authority lapses", async () => {
  const {list,del}=setup(); render(view("p1"));
  await openDelete();
  list.mockRejectedValue(new Error("offline"));
  await act(async()=>refreshActionColumns());
  expect(columnsState("p1")).toBe("unavailable");
  expect(screen.getByRole("status").textContent).toContain("not editable");
  confirmIfShown();
  expect(del.mock.calls).toEqual([]);
});
it("does not rebind a retired menu's delete intent to a newly installed runtime", async() => {
  const a=setup();const v=render(view("p1"));
  await waitFor(()=>expect(columnsState("p1")).toBe("loaded"));
  fireEvent.keyDown(screen.getByRole("button",{name:"Column menu: In Progress"}),{key:"Enter"});
  const oldMenuItem=screen.getByRole("menuitem",{name:"Delete column"});
  const b=setup();
  fireEvent.click(oldMenuItem);
  v.rerender(view("p1"));
  await waitFor(()=>expect(columnsState("p1")).toBe("loaded"));
  confirmIfShown();
  expect(a.del.mock.calls).toEqual([]);
  expect(b.del.mock.calls).toEqual([]);
});
