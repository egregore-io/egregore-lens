// @vitest-environment jsdom
// Board split (a), columns: columns are new, so their read,
// pending write, confirmation and refresh belong to the visit (one runtime
// installation) that started them. A to B to the same A, with the same
// project and column ids and no board call between: an old answer publishes
// nothing and starts no read or write; a confirmation, a menu or a form
// opened on A never acts on B; a fresh B action does.
// The two column notification probes come first; adapted only by
// dropping their BoardSession assertions (no session object in (a)).
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { domainActionItemsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { refreshActionColumns } from "@/ui/extensions/host";
import type { ActionColumnsResult } from "@/runtime/types/projects";
import { __actionColumnsTest, builtInColumns, columnsFor, useActionColumns, useActionColumnScopes } from "./actionBoardColumns";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { KanbanBoard } from "./ActionBoardViews";

const board = (name: string) => ({ ...builtInColumns("p"), columns: builtInColumns("p").columns.map((c) => (c.id === "todo" ? { ...c, name } : c)) });
const label = () => columnsFor("p").columns.find((c) => c.id === "todo")?.name;

beforeEach(() => __actionColumnsTest.reset());
afterEach(cleanup);

describe("Worker's column probes (adapted: no session object)", () => {
  it("shares a pending scope across surfaces without swallowing changes or a later remount", async () => {
    let finish!: (value: ActionColumnsResult) => void;
    const first = new Promise<ActionColumnsResult>(resolve => { finish = resolve; });
    const listColumns = vi.fn().mockReturnValueOnce(first).mockResolvedValue(board("updated"));
    installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), listColumns } }));
    const filters = renderHook(() => useActionColumnScopes(["p"]));
    const detail = renderHook(() => useActionColumns("p"));
    expect(listColumns).toHaveBeenCalledTimes(1);
    // One read at a time: a change during a read is read once that one is done, however often it was said.
    await act(async () => { refreshActionColumns(); refreshActionColumns(); });
    expect(listColumns).toHaveBeenCalledTimes(1);
    await act(async () => finish(board("late")));
    expect(listColumns).toHaveBeenCalledTimes(2);
    expect(label()).toBe("updated");
    filters.unmount();
    detail.unmount();
    renderHook(() => useActionColumns("p"));
    expect(listColumns).toHaveBeenCalledTimes(3);
  });

  it("drops a response issued on the retired A visit", async () => {
    let deliver!: (v: ReturnType<typeof board>) => void;
    const old = new Promise<ReturnType<typeof board>>((res) => (deliver = res));
    const listColumns = vi.fn().mockResolvedValueOnce(board("first visit")).mockReturnValueOnce(old).mockResolvedValue(board("second visit"));
    const a = createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), listColumns } });
    const b = createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), listColumns: async () => board("B") } });
    installLensRuntime(a);
    const hook = renderHook(() => useActionColumns("p"));
    await waitFor(() => expect(hook.result.current.state).toBe("loaded"));
    refreshActionColumns(); // issue before leaving A; remain unresolved
    act(() => { installLensRuntime(b); installLensRuntime(a); });
    await act(async () => deliver(board("old A reply")));
    expect(label()).not.toBe("old A reply");
  });

  it("does not launch a new read on A when its write settles after B is bound", async () => {
    let finish!: (v: ReturnType<typeof board>) => void;
    const pending = new Promise<ReturnType<typeof board>>((res) => (finish = res));
    const listA = vi.fn(async () => board("A")); const listB = vi.fn(async () => board("B"));
    const a = createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), listColumns: listA, updateColumn: () => pending } });
    const b = createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), listColumns: listB } });
    installLensRuntime(a);
    const hook = renderHook(() => useActionColumns("p"));
    await waitFor(() => expect(hook.result.current.state).toBe("loaded"));
    const write = hook.result.current.admin.update("todo", { name: "Changed A" });
    await act(async () => refreshActionColumns()); // A read marked deferred
    expect(listA).toHaveBeenCalledTimes(2);
    act(() => installLensRuntime(b)); hook.rerender();
    await waitFor(() => expect(label()).toBe("B"));
    await act(async () => { finish(board("Changed A")); await write; });
    expect(listA).toHaveBeenCalledTimes(2);
  });
});

const SCOPE = "p1";
function withQa(): ActionColumnsResult {
  const base = builtInColumns(SCOPE);
  return {
    ...base,
    columns: [...base.columns, { id: "col_qa", project_scope: SCOPE, name: "QA", kind: "review", colour: "", position: base.columns.length }],
  };
}
function verbs() {
  return {
    listColumns: vi.fn(async (scope: string) => (scope === SCOPE ? withQa() : builtInColumns(scope))),
    createColumn: vi.fn(async () => withQa()),
    updateColumn: vi.fn(async () => withQa()),
    reorderColumns: vi.fn(async () => withQa()),
    deleteColumn: vi.fn(async () => builtInColumns(SCOPE)),
    setColumnFallback: vi.fn(async () => withQa()),
  };
}
const ticket = (id: string, status: string): ActionItem =>
  ({ ...EMPTY_DRAFT, id, ref: null, title: `Ticket ${id}`, status, egregoreProjectId: SCOPE, createdAt: 1, updatedAt: 1 });
const kanban = (items: ActionItem[]) => <KanbanBoard scope={SCOPE} items={items} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} />;
const titles = () => screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
const openMenu = (name: string) => fireEvent.keyDown(screen.getByRole("button", { name: `Column menu: ${name}` }), { key: "Enter" });

describe("column actions belong to the visit that opened them", () => {
  it("a delete confirmation opened on A is gone after A to B to A, and never reaches either; a fresh confirmation does", async () => {
    const onA = verbs();
    const onB = verbs();
    const a = createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), ...onA } });
    installLensRuntime(a);
    const view = render(kanban([ticket("x", "col_qa")]));
    await waitFor(() => expect(titles()).toContain("QA"));
    openMenu("QA");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete column" }));
    expect(screen.getByRole("group", { name: "Delete QA" })).toBeTruthy();
    act(() => {
      installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), ...onB } }));
      installLensRuntime(a);
    });
    view.rerender(kanban([ticket("x", "col_qa")]));
    await waitFor(() => expect(titles()).toContain("QA"));
    expect(screen.queryByRole("group", { name: "Delete QA" })).toBeNull();
    expect(onA.deleteColumn).not.toHaveBeenCalled();
    expect(onB.deleteColumn).not.toHaveBeenCalled();
    // A fresh confirmation on the current visit deletes.
    openMenu("QA");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete column" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Delete QA" })).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onA.deleteColumn).toHaveBeenCalledWith(SCOPE, "col_qa", "todo"));
    expect(onB.deleteColumn).not.toHaveBeenCalled();
  });

  it("a delete confirmation opened on A never deletes on B (same project and column ids)", async () => {
    const onA = verbs();
    const onB = verbs();
    installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), ...onA } }));
    const view = render(kanban([ticket("x", "col_qa")]));
    await waitFor(() => expect(titles()).toContain("QA"));
    openMenu("QA");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete column" }));
    const panel = screen.getByRole("group", { name: "Delete QA" });
    act(() => installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), ...onB } })));
    // Pressed before the board re-renders for B: refused, nothing sent anywhere.
    fireEvent.click(within(panel).getByRole("button", { name: "Delete" }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    view.rerender(kanban([ticket("x", "col_qa")]));
    expect(onA.deleteColumn).not.toHaveBeenCalled();
    expect(onB.deleteColumn).not.toHaveBeenCalled();
  });

  it("an add-column form opened on A is closed on B and creates nothing there", async () => {
    const onA = verbs();
    const onB = verbs();
    installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), ...onA } }));
    const view = render(kanban([]));
    await waitFor(() => expect(titles()).toContain("QA"));
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Column name" }), { target: { value: "Started on A" } });
    act(() => installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), ...onB } })));
    view.rerender(kanban([]));
    await waitFor(() => expect(titles()).toContain("QA"));
    expect(screen.queryByRole("textbox", { name: "Column name" })).toBeNull();
    expect(onB.createColumn).not.toHaveBeenCalled();
    expect(onA.createColumn).not.toHaveBeenCalled();
  });

  it("a column menu opened on A is closed on B", async () => {
    const onA = verbs();
    const onB = verbs();
    installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), ...onA } }));
    const view = render(kanban([]));
    await waitFor(() => expect(titles()).toContain("QA"));
    openMenu("QA");
    expect(screen.getByRole("menuitem", { name: "Move left" })).toBeTruthy();
    act(() => installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), ...onB } })));
    view.rerender(kanban([]));
    await waitFor(() => expect(titles()).toContain("QA"));
    expect(screen.queryByRole("menuitem", { name: "Move left" })).toBeNull();
    expect(onB.reorderColumns).not.toHaveBeenCalled();
  });

  it("on one visit, a column added from the board is created there (positive control)", async () => {
    const onA = verbs();
    installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), ...onA } }));
    render(kanban([]));
    await waitFor(() => expect(titles()).toContain("QA"));
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Column name" }), { target: { value: "Same visit" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(onA.createColumn).toHaveBeenCalledWith(SCOPE, { name: "Same visit", kind: "active" }));
  });
});
