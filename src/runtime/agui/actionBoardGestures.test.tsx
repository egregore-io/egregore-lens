// @vitest-environment jsdom
// Board feature successor (Bob 2026-11-24): every board write from a UI
// gesture carries an intent taken when its control was displayed or opened
// ({visit, project scope, target, writable}) and goes through one dispatch
// helper, which refuses unless that intent is still current and only then
// takes the writer. The lane's controls beside Bob's: A to B to A, a stale
// drag and drop, same-visit positives, and "done" as the scope's done-KIND.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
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
  useLayoutMax: () => ({ setSlotOpen: vi.fn() }),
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

const list = { view: "list", projectId: "p1", project: "Project One" };
const kanban = { view: "kanban", projectId: "p1", project: "Project One" };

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
  it("A to B to A: a Mark done displayed on the first A visit writes nowhere", async () => {
    const updateA = vi.fn(async (id: string) => item(id, { status: "done" }));
    const a = install({ update: updateA });
    render(<GlobalBoard initial={list} />);
    await flush();
    const button = await screen.findByRole("button", { name: "Mark Wire it done" });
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
    act(() => { install({ update: updateB }); });
    fireEvent.drop(screen.getByRole("heading", { name: "Done" }).closest("section")!, { dataTransfer });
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
    fireEvent.drop(screen.getByRole("heading", { name: "Done" }).closest("section")!, { dataTransfer });
    await waitFor(() => expect(backend.table.get("a1")?.status).toBe("done"));
  });
});

describe("done means the scope's done kind", () => {
  it("Mark done moves to the project's done-kind column, never the literal done", async () => {
    const update = vi.fn(async (id: string, patch: Partial<PersistedActionItem>) => item(id, patch));
    install({ update, listColumns: async (scope: string) => shippedBoard(scope) });
    render(<GlobalBoard initial={list} />);
    await flush();
    fireEvent.click(await screen.findByRole("button", { name: "Mark Wire it done" }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0]![1]).toMatchObject({ status: "shipped" });
  });

  it("with no done-kind column, Mark done is refused and says why", async () => {
    const update = vi.fn(async (id: string) => item(id));
    install({ update, listColumns: async (scope: string) => noDoneBoard(scope) });
    render(<GlobalBoard initial={list} />);
    await flush();
    fireEvent.click(await screen.findByRole("button", { name: "Mark Wire it done" }));
    expect((await screen.findByRole("alert")).textContent).toContain("no column of the done kind");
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
    return screen.findByRole("menuitem", { name: "Done" });
  }

  it("a status change displayed on A and chosen after B is installed writes nowhere", async () => {
    const done = await openStatusMenu();
    const updateB = vi.fn(async (id: string) => item(id));
    act(() => {
      install({ update: updateB });
      fireEvent.click(done);
    });
    await flush();
    expect(updateB).not.toHaveBeenCalled();
    expect(backend.state.updateCalls).toEqual([]);
  });

  it("a status change on the same visit is saved (positive control)", async () => {
    fireEvent.click(await openStatusMenu());
    await waitFor(() => expect(backend.state.updateCalls.at(-1)).toEqual({ id: "a1", patch: { status: "done" } }));
  });

  it("Delete displayed on A and pressed after B is installed deletes nothing on B", async () => {
    writeSelectedActionId("a1");
    render(<Detail />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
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
