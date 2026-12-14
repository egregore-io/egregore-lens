// @vitest-environment jsdom
// Board feature successor (Bravo 2026-11-24): every board write from a UI
// gesture carries an intent taken when its control was displayed or opened
// ({visit, project scope, target, writable}) and goes through one dispatch
// helper, which refuses unless that intent is still current and only then
// takes the writer. The lane's controls beside Bravo's: A to B to A, a stale
// drag and drop, same-visit positives, and "done" as the scope's done-KIND.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { resetProjectTabBoardScopesForTest, writeSelectedActionId } from "@/ui/extensions/action-board/actionBoardStore";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { ActionBoardDetailSurface, ActionBoardSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
import { KanbanBoard } from "@/ui/extensions/action-board/ActionBoardViews";
import { __actionColumnsTest, builtInColumns } from "@/ui/extensions/action-board/actionBoardColumns";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import type { ActionColumnsResult } from "../types/projects";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "./__tests__/fakeActionItemsBackend";

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useNavigation: () => ({ to: vi.fn(), record: vi.fn() }),
  useOpenExtensionSurface: () => vi.fn(),
  getMessages: async () => [],
}));

const backend = createFakeActionItemsBackend();

function item(id: string, patch: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    ...EMPTY_DRAFT, id, title: id, project: "Project One", egregoreProjectId: "p1", createdAt: 1, updatedAt: 1, ...patch, metadata: {},
  } as PersistedActionItem;
}

function GlobalBoard({ initial = {} }: { initial?: Record<string, string> }) {
  const [params, setParams] = useState<Record<string, unknown>>(initial);
  const update = (patch: Record<string, unknown>) => setParams((current) => ({ ...current, ...patch }));
  const props = {
    contract: { params, capabilities: { layout: { available: true } }, actions: { updateParams: update, close: vi.fn() } },
    pane: { params },
    updateParams: update,
  };
  return <ActionBoardSurface {...(props as unknown as Parameters<typeof ActionBoardSurface>[0])} />;
}

async function flush() {
  await act(async () => {
    for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** The project's columns with the id "done" re-kinded active and a "Shipped" column of the done kind. */
function shippedBoard(scope: string): ActionColumnsResult {
  const base = builtInColumns(scope);
  return {
    ...base,
    columns: base.columns.flatMap((column) => column.id !== "done"
      ? [column]
      : [{ ...column, kind: "active" as const }, { ...column, id: "shipped", name: "Shipped", position: column.position + 0.5 }]),
  };
}

/** The project's columns with no column of the done kind. */
function noDoneBoard(scope: string): ActionColumnsResult {
  const base = builtInColumns(scope);
  return { ...base, columns: base.columns.map((column) => (column.kind === "done" ? { ...column, kind: "active" as const } : column)) };
}

function install(overrides: Record<string, unknown> = {}) {
  const runtime = createTestRuntime({
    actionItems: { ...domainActionItemsRuntime(), ...overrides } as never,
    comments: domainCommentsRuntime(),
  });
  installLensRuntime(runtime);
  return runtime;
}

function readyTicket() {
  const ready = item("a1", {title:"Wire it", ref:"T-1", status:"ready", updatedAt:3});
  backend.table.set("a1", ready);
  return ready;
}

async function closeDialog() {
  await flush();
  fireEvent.click(await screen.findByRole("button", { name:"Close Wire it…" }));
  return screen.findByRole("button", { name:"Close as Done" });
}

const list = { view: "list", projectId: "p1", project: "Project One" };
const kanban = { view: "kanban", projectId: "p1", project: "Project One" };

// Done starts folded in the List view; open it so its rows can be read.
function unfoldAll(): void {
  for (const fold of screen.queryAllByRole("button", { name: /^Unfold / })) fireEvent.click(fold);
}

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  __actionColumnsTest.reset();
  resetProjectTabBoardScopesForTest();
  backend.install();
  install();
  backend.table.set("a1", item("a1", { ref: "T-1", title: "Wire it", updatedAt: 3 }));
  backend.table.set("a2", item("a2", { ref: "T-2", title: "Ship it", updatedAt: 2 }));
});

afterEach(async () => {
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("an intent never outlives its visit", () => {
  it("df7713: a re-kinded board never receives a direct write to a rendered done id", async () => {
    const ready = readyTicket();
    const update = vi.fn();
    const closeBoardItem = vi.fn().mockResolvedValue({ok:true, canonicalItem:{...ready,status:"done"}});
    install({update,closeBoardItem,listColumns:async(scope:string)=>builtInColumns(scope)});
    render(<GlobalBoard initial={list}/>);
    const button = await closeDialog();
    act(()=>{__actionColumnsTest.publish(shippedBoard("p1"));fireEvent.click(button)});
    await waitFor(() => expect(closeBoardItem).toHaveBeenCalledOnce());
    expect(update).not.toHaveBeenCalled();
  });
  it("df7713: list Reopen uses the new fallback after a local fallback change", async () => {
    backend.table.set("a1",item("a1",{title:"Wire it",ref:"T-1",status:"done"}));
    const update=vi.fn(async(id:string,patch:Partial<PersistedActionItem>)=>item(id,patch));
    install({update,listColumns:async(scope:string)=>builtInColumns(scope)});
    render(<GlobalBoard initial={list}/>);
    await flush();
    const button=await waitFor(()=>{ unfoldAll(); return screen.getByRole("button",{name:"Reopen Wire it"}); });
    act(()=>{__actionColumnsTest.publish({...builtInColumns("p1"),fallback_id:"backlog"});fireEvent.click(button)});
    await flush();
    expect(update.mock.calls.map(([,patch])=>patch.status)).not.toContain("todo");
  });
  it("A to B to A: a Close confirmation displayed on the first A visit writes nowhere", async () => {
    readyTicket();
    const updateA = vi.fn();
    const a = install({ closeBoardItem: updateA, update: updateA });
    render(<GlobalBoard initial={list} />);
    const button = await closeDialog();
    act(() => {
      install({ update: vi.fn() });
      installLensRuntime(a);
      fireEvent.click(button);
    });
    await flush();
    expect(updateA).not.toHaveBeenCalled();
  });

  it("a drag started on A and dropped after the switch moves nothing", async () => {
    render(<GlobalBoard initial={kanban} />);
    await flush();
    const transfer = new Map<string, string>();
    const dataTransfer = { effectAllowed: "", setData: vi.fn(transfer.set.bind(transfer)), getData: transfer.get.bind(transfer) };
    const card = (await screen.findByText("Wire it")).closest("article")!;
    fireEvent.dragStart(card.querySelector("[draggable=true]")!, { dataTransfer });
    const updateB = vi.fn(async (id: string) => item(id));
    act(() => { install({ movePlanning: updateB, update: updateB }); });
    fireEvent.drop(screen.getByRole("heading", { name: "Backlog" }).closest("section")!, { dataTransfer });
    await flush();
    expect(updateB).not.toHaveBeenCalled();
  });

  it("a drag on the same visit moves the ticket (positive control)", async () => {
    render(<GlobalBoard initial={kanban} />);
    await flush();
    const transfer = new Map<string, string>();
    const dataTransfer = { effectAllowed: "", setData: vi.fn(transfer.set.bind(transfer)), getData: transfer.get.bind(transfer) };
    const card = (await screen.findByText("Wire it")).closest("article")!;
    fireEvent.dragStart(card.querySelector("[draggable=true]")!, { dataTransfer });
    fireEvent.drop(screen.getByRole("heading", { name: "Backlog" }).closest("section")!, { dataTransfer });
    await waitFor(() => expect(backend.table.get("a1")?.status).toBe("backlog"));
  });
});

describe("done means the scope's done kind", () => {
  it("Ready Close uses the policy writer even with a custom done-kind column", async () => {
    const ready = readyTicket();
    const update = vi.fn();
    const closeBoardItem = vi.fn().mockResolvedValue({ok:true,canonicalItem:{...ready,status:"done"}});
    install({update, closeBoardItem, listColumns: async (scope: string) => shippedBoard(scope)});
    render(<GlobalBoard initial={list} />);
    fireEvent.click(await closeDialog());
    await waitFor(() => expect(closeBoardItem).toHaveBeenCalledExactlyOnceWith({
      itemId:"a1", expectedUpdatedAt:3, expectedProjectId:"p1",
    }));
    expect(update).not.toHaveBeenCalled();
  });

  it("with no done-kind column, Close is refused and says why", async () => {
    readyTicket();
    const update = vi.fn();
    install({update, closeBoardItem:update, listColumns: async (scope: string) => noDoneBoard(scope)});
    render(<GlobalBoard initial={list} />);
    fireEvent.click(await closeDialog());
    expect(await screen.findByText(/no column of the done kind/)).toBeTruthy();
    expect(update).not.toHaveBeenCalled();
  });
});

describe("column administration across scopes (positive)", () => {
  const board = (scope: string) => (
    <KanbanBoard scope={scope} items={[]} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} />
  );
  it("after p1's confirmation is gone, a fresh confirmation on p2 deletes p2's column", async () => {
    const del = vi.fn(async (scope: string) => builtInColumns(scope));
    install({ listColumns: async (scope: string) => builtInColumns(scope), deleteColumn: del });
    const view = render(board("p1"));
    fireEvent.keyDown(await screen.findByRole("button", { name: "Column menu: In Progress" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete column" }));
    expect(screen.getByRole("group", { name: "Delete In Progress" })).toBeTruthy();
    view.rerender(board("p2"));
    await flush();
    expect(screen.queryByRole("group", { name: "Delete In Progress" })).toBeNull();
    fireEvent.keyDown(await screen.findByRole("button", { name: "Column menu: In Progress" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete column" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Delete In Progress" })).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(del).toHaveBeenCalled());
    expect(del.mock.calls.map((call) => call.slice(0, 2))).toEqual([["p2", "in_progress"]]);
  });
});

describe("the task detail's writes carry the detail as displayed", () => {
  function Detail() {
    useGlobalAguiBridge();
    return <ActionBoardDetailSurface {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])} />;
  }

  async function openStatusMenu() {
    writeSelectedActionId("a1");
    render(<Detail />);
    const status = await screen.findByRole("button", { name: /^Change status/ });
    fireEvent.keyDown(status, { key: "Enter" });
    return screen.findByRole("menuitem", { name: "Backlog" });
  }

  it("scratch: an already-open detail status menu cannot follow B across repaint", async () => {
    writeSelectedActionId("a1");
    const view = render(<Detail />);
    fireEvent.keyDown(await screen.findByRole("button", { name: /^Change status/ }), { key: "Enter" });
    await screen.findByRole("menuitem", { name: "Backlog" });
    const updateB = vi.fn(async (id: string) => item(id));
    act(() => { install({ movePlanning: updateB, update: updateB }); });
    view.rerender(<Detail />);
    await flush();
    const remains = screen.queryByRole("menuitem", { name: "Backlog" });
    if (remains) fireEvent.click(remains);
    await flush();
    expect(updateB.mock.calls).toEqual([]);
  });

  it("scratch: an open subtask field does not submit after a project move on global board", async () => {
    const create = vi.fn(async (row: PersistedActionItem) => row);
    install({create});
    render(<GlobalBoard initial={{view:"kanban"}} />);
    await flush();
    fireEvent.click(await screen.findByRole("button",{name:"Add subtask to Wire it"}));
    const input = screen.getByRole("textbox",{name:"Subtask title"});
    fireEvent.change(input,{target:{value:"p1 child"}});
    const {updateActionBoardItem} = await import("@/ui/extensions/action-board/actionBoardStore");
    await act(async () => { await updateActionBoardItem("a1",{egregoreProjectId:"p2",project:"Project Two"}); });
    await flush();
    const remains = screen.queryByRole("textbox",{name:"Subtask title"});
    if (remains) fireEvent.keyDown(remains,{key:"Enter"});
    await flush();
    expect(create.mock.calls.map(([row])=>[row.title,row.egregoreProjectId,row.parent_id])).toEqual([]);
  });

  it("scratch: destructive confirmation cannot follow a task into a different project", async () => {
    const del = vi.fn(async (id: string, flags?: {delete_threads?:boolean}) => {
      if (!flags?.delete_threads) throw Error("action item a1 has 1 comment thread; pass delete_threads to delete them with it");
      backend.table.delete(id);
    });
    install({delete:del});
    writeSelectedActionId("a1");
    render(<Detail />);
    fireEvent.click(await screen.findByRole("button",{name:"Edit"}));
    fireEvent.click(screen.getByRole("button",{name:"More fields"})); // Edit is in place; the full form is behind More fields
    fireEvent.click(screen.getByRole("tab",{name:"More"}));
    fireEvent.click(screen.getByRole("button",{name:"Delete"}));
    await screen.findByRole("button",{name:"Delete task and 1 comment thread"});
    const {updateActionBoardItem} = await import("@/ui/extensions/action-board/actionBoardStore");
    await act(async () => { await updateActionBoardItem("a1",{egregoreProjectId:"p2",project:"Project Two"}); });
    const still = screen.queryByRole("button",{name:"Delete task and 1 comment thread"});
    if(still) fireEvent.click(still);
    await flush();
    expect(del.mock.calls.map(([id,flags])=>[id,!!flags?.delete_threads])).toEqual([["a1",false]]);
  });

  it("a status change displayed on A and chosen after B is installed writes nowhere", async () => {
    const done = await openStatusMenu();
    const updateB = vi.fn(async (id: string) => item(id));
    act(() => {
      install({ movePlanning: updateB, update: updateB });
      fireEvent.click(done);
    });
    await flush();
    expect(updateB).not.toHaveBeenCalled();
    expect(backend.state.updateCalls).toEqual([]);
  });

  it("a status change on the same visit is saved (positive control)", async () => {
    fireEvent.click(await openStatusMenu());
    await waitFor(() => expect(backend.table.get("a1")?.status).toBe("backlog"));
  });

  it("Delete displayed on A and pressed after B is installed deletes nothing on B", async () => {
    writeSelectedActionId("a1");
    render(<Detail />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    fireEvent.click(screen.getByRole("tab", { name: "More" }));
    const remove = await screen.findByRole("button", { name: "Delete" });
    const deleteB = vi.fn(async () => undefined);
    act(() => {
      install({ delete: deleteB });
      fireEvent.click(remove);
    });
    await flush();
    expect(deleteB).not.toHaveBeenCalled();
    expect(backend.table.has("a1")).toBe(true);
  });
});

// Board successor 2 (Bravo held 920c3bf8), lane controls: an OPENED control
// keeps the intent of its opening through rerenders (the card's status menu,
// a drag, the detail's edit form), and refuses once its target moved; fresh
// controls on the destination still work. Completion surfaces say why they
// refuse.
describe("an opened control keeps its opening intent through rerender", () => {
  it("a card's status menu opened on A and picked after B's repaint writes nowhere", async () => {
    const view = render(<GlobalBoard initial={kanban} />);
    await flush();
    fireEvent.keyDown(await screen.findByRole("button", { name: /^Change status of Wire it/ }), { key: "Enter" });
    await screen.findByRole("menuitem", { name: "Backlog" });
    const updateB = vi.fn(async (id: string) => item(id));
    act(() => { install({ movePlanning: updateB, update: updateB }); });
    view.rerender(<GlobalBoard initial={kanban} />);
    await flush();
    const remains = screen.queryByRole("menuitem", { name: "Backlog" });
    if (remains) fireEvent.click(remains);
    await flush();
    expect(updateB).not.toHaveBeenCalled();
  });

  it("a drag started on A, repainted on B, then dropped moves nothing", async () => {
    const view = render(<GlobalBoard initial={kanban} />);
    await flush();
    const transfer = new Map<string, string>();
    const dataTransfer = { effectAllowed: "", setData: vi.fn(transfer.set.bind(transfer)), getData: transfer.get.bind(transfer) };
    const card = (await screen.findByText("Wire it")).closest("article")!;
    fireEvent.dragStart(card.querySelector("[draggable=true]")!, { dataTransfer });
    const updateB = vi.fn(async (id: string) => item(id));
    act(() => { install({ movePlanning: updateB, update: updateB }); });
    view.rerender(<GlobalBoard initial={kanban} />);
    await flush();
    fireEvent.drop(screen.getByRole("heading", { name: "Backlog" }).closest("section")!, { dataTransfer });
    await flush();
    expect(updateB).not.toHaveBeenCalled();
  });

  it("a fresh status menu on B after the switch moves the ticket on B (positive control)", async () => {
    const view = render(<GlobalBoard initial={kanban} />);
    await flush();
    const updateB = vi.fn(domainActionItemsRuntime().movePlanning!);
    act(() => { install({ movePlanning: updateB, update: updateB }); });
    view.rerender(<GlobalBoard initial={kanban} />);
    await flush();
    fireEvent.keyDown(await screen.findByRole("button", { name: /^Change status of Wire it/ }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Backlog" }));
    await waitFor(() => expect(updateB).toHaveBeenCalledTimes(1));
    expect(updateB).toHaveBeenCalledWith("a1", "backlog", {expectedUpdatedAt:3, expectedProjectId:"p1"});
    expect(backend.state.updateCalls).toEqual([]);
  });
});

describe("the detail's edit form belongs to the ticket where it was opened", () => {
  function Detail() {
    useGlobalAguiBridge();
    return <ActionBoardDetailSurface {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])} />;
  }

  it("an edit opened in P1 never saves over the ticket after it moved to P2", async () => {
    writeSelectedActionId("a1");
    render(<Detail />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Title" }), { target: { value: "Edited in P1" } });
    const { updateActionBoardItem } = await import("@/ui/extensions/action-board/actionBoardStore");
    await act(async () => { await updateActionBoardItem("a1", { egregoreProjectId: "p2", project: "Project Two" }); });
    const before = backend.state.updateCalls.length;
    const save = screen.queryByRole("button", { name: "Save" });
    if (save) await act(async () => { fireEvent.click(save); });
    await flush();
    expect(backend.state.updateCalls.slice(before)).toEqual([]);
    expect(backend.table.get("a1")?.egregoreProjectId).toBe("p2");
  });

  it("an edit opened and saved on the same ticket is saved (positive control)", async () => {
    writeSelectedActionId("a1");
    render(<Detail />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Title" }), { target: { value: "Edited here" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save" })); });
    await waitFor(() => expect(backend.table.get("a1")?.title).toBe("Edited here"));
  });
});

describe("the dashboard checkbox says why it refuses, on its own visit", () => {
  async function widget(columns: ActionColumnsResult | null, update?: (id: string, patch: Partial<PersistedActionItem>) => Promise<PersistedActionItem>) {
    // The runtime answers the board read with these columns (the widget reads its scopes).
    install({ ...(update ? { update } : {}), ...(columns ? { listColumns: async () => columns } : {}),
      closeBoardItem: async () => ({ ok: false, code: "CLOSE_POLICY_REFUSED", message: "Project policy refused this Close" }),
      list: async () => ({ items: [item("a1", { status: "ready" })] }),
    });
    const { registerActionBoardDashboardWidget } = await import("@/ui/extensions/action-board/ActionBoardDashboardWidget");
    let Widget!: ComponentType<Record<string, unknown>>;
    registerActionBoardDashboardWidget({ dashboardWidgets: { register: (config: { Render: typeof Widget }) => { Widget = config.Render; } } } as never);
    render(<Widget actions={[item("a1", { title: "Wire it" })]} projects={[]} scope={{ kind: "project", projectId: "p1" }} onOpenProject={vi.fn()} />);
    await flush();
    return screen.findByRole("checkbox", { name: 'Mark "Wire it" done' });
  }

  it("with no done-kind column, the check is refused with its reason and writes nothing", async () => {
    const update = vi.fn(async (id: string) => item(id));
    fireEvent.click(await widget(noDoneBoard("p1"), update));
    expect(await screen.findByText(/no column of the done kind/)).toBeTruthy();
    expect(update).not.toHaveBeenCalled();
  });

  it("a refused write says the store's reason, not only an unticked box", async () => {
    const update = vi.fn(async (id: string) => item(id));
    fireEvent.click(await widget(builtInColumns("p1"), update));
    expect(await screen.findByText(/Project policy refused this Close/)).toBeTruthy();
    expect(update).not.toHaveBeenCalled();
  });
});
