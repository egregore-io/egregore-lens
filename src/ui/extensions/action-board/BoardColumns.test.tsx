// @vitest-environment jsdom
// The user's own columns on the board itself (C37 "Columns"): a project
// board shows its scope's columns; the user adds, renames, recolours,
// reorders and deletes them there (delete asks where the tickets go). The
// global board keeps the built-in columns and places a ticket by its column's
// KIND, never its name.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { domainActionItemsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type { ActionColumnsResult } from "@/runtime/types/projects";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { KanbanBoard } from "./ActionBoardViews";

const SCOPE = "p1";

function scopeWithQa(): ActionColumnsResult {
  const base = builtInColumns(SCOPE);
  return {
    ...base,
    columns: [
      ...base.columns,
      { id: "col_qa", project_scope: SCOPE, name: "QA", kind: "review", colour: "blue", position: base.columns.length },
    ],
  };
}

const verbs = {
  listColumns: vi.fn(async (scope: string) => (scope === SCOPE ? scopeWithQa() : builtInColumns(scope))),
  createColumn: vi.fn(async () => scopeWithQa()),
  updateColumn: vi.fn(async () => scopeWithQa()),
  reorderColumns: vi.fn(async () => scopeWithQa()),
  deleteColumn: vi.fn(async () => builtInColumns(SCOPE)),
  setColumnFallback: vi.fn(async () => scopeWithQa()),
};

function ticket(id: string, status: string, egregoreProjectId = SCOPE): ActionItem {
  return { ...EMPTY_DRAFT, id, ref: null, title: `Ticket ${id}`, status, egregoreProjectId, createdAt: 1, updatedAt: 1 };
}

function board(items: ActionItem[], scope: string | null = SCOPE) {
  return render(
    <KanbanBoard scope={scope} items={items} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} />,
  );
}

const columnTitles = () => screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);

function openMenu(name: string) {
  fireEvent.keyDown(screen.getByRole("button", { name: `Column menu: ${name}` }), { key: "Enter" });
}

beforeEach(() => {
  __actionColumnsTest.reset();
  for (const verb of Object.values(verbs)) verb.mockClear();
  installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), ...verbs } }));
});

afterEach(async () => {
  cleanup();
  await act(async () => undefined);
});

describe("a project board shows and administers its own columns", () => {
  it("renders the scope's columns in order, a custom one with its name and its tickets", async () => {
    board([ticket("a", "col_qa"), ticket("b", "todo")]);
    await waitFor(() => expect(columnTitles()).toContain("QA"));
    expect(columnTitles()).toEqual(["Backlog", "Todo", "In Progress", "In Review", "Blocked", "Done", "Cancelled", "QA"]);
    const qa = screen.getByRole("heading", { name: "QA" }).closest("section")!;
    expect(within(qa).getByText("Ticket a")).toBeTruthy();
  });

  it("adds a column with a name and a kind", async () => {
    board([]);
    await waitFor(() => expect(columnTitles()).toContain("QA"));
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Column name" }), { target: { value: "Waiting on QA" } });
    fireEvent.click(screen.getByRole("radio", { name: "Waiting" }));
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(verbs.createColumn).toHaveBeenCalledWith(SCOPE, { name: "Waiting on QA", kind: "waiting" }));
  });

  it("renames in place, recolours and reorders from the column's menu", async () => {
    board([]);
    await waitFor(() => expect(columnTitles()).toContain("QA"));
    openMenu("Todo");
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: "Rename Todo" });
    fireEvent.change(input, { target: { value: "Ready" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(verbs.updateColumn).toHaveBeenCalledWith(SCOPE, "todo", { name: "Ready" }));

    openMenu("QA");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Green" }));
    await waitFor(() => expect(verbs.updateColumn).toHaveBeenCalledWith(SCOPE, "col_qa", { colour: "green" }));

    openMenu("Backlog");
    fireEvent.click(screen.getByRole("menuitem", { name: "Move right" }));
    await waitFor(() => expect(verbs.reorderColumns).toHaveBeenCalledWith(
      SCOPE, ["todo", "backlog", "in_progress", "in_review", "blocked", "done", "cancelled", "col_qa"],
    ));
  });

  it("deleting asks where its tickets go; the fallback column cannot be deleted", async () => {
    board([ticket("a", "col_qa"), ticket("b", "col_qa")]);
    await waitFor(() => expect(columnTitles()).toContain("QA"));
    openMenu("Todo");
    expect(screen.getByRole("menuitem", { name: "Delete column" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    openMenu("QA");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete column" }));
    const panel = screen.getByRole("group", { name: "Delete QA" });
    expect(within(panel).getByText(/2 tickets/)).toBeTruthy();
    fireEvent.change(within(panel).getByRole("combobox", { name: "Move its tickets to" }), { target: { value: "done" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(verbs.deleteColumn).toHaveBeenCalledWith(SCOPE, "col_qa", "done"));
  });

  it("a refused column write says why on the board", async () => {
    verbs.createColumn.mockRejectedValueOnce(new Error("a board has at most 40 columns"));
    board([]);
    await waitFor(() => expect(columnTitles()).toContain("QA"));
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Column name" }), { target: { value: "One more" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect((await screen.findByRole("alert")).textContent).toContain("at most 40 columns");
  });
});

describe("the global board", () => {
  // Cold: nothing primed the cache; the board reads the scopes its tickets are in.
  it("keeps the built-in columns and places a ticket by its column's kind, cold", async () => {
    board([ticket("a", "col_qa"), ticket("b", "in_progress", "")], null);
    await waitFor(() =>
      expect(within(screen.getByRole("heading", { name: "In Review" }).closest("section")!).queryByText("Ticket a")).not.toBeNull(),
    );
    expect(columnTitles()).toEqual(["Backlog", "Todo", "In Progress", "In Review", "Blocked", "Done"]);
    expect(verbs.listColumns).toHaveBeenCalledWith(SCOPE);
    expect(screen.queryByRole("button", { name: "Add column" })).toBeNull();
  });

  it("Worker: cold global board resolves the kind without a preceding project visit", async () => {
    board([ticket("review", "col_qa")], null);
    await waitFor(() => expect(within(screen.getByRole("heading", { name: "In Review" }).closest("section")!).queryByText("Ticket review")).not.toBeNull());
  });

  it("a ticket whose board's columns cannot be read is shown as unplaced, never as a built-in", async () => {
    verbs.listColumns.mockImplementation(async (scope: string) => {
      if (scope === SCOPE) throw new Error("columns unavailable");
      return builtInColumns(scope);
    });
    board([ticket("a", "col_qa")], null);
    const unplaced = await screen.findByRole("heading", { name: "Unplaced" });
    expect(within(unplaced.closest("section")!).getByText("Ticket a")).toBeTruthy();
    for (const name of ["Todo", "In Review"]) {
      expect(within(screen.getByRole("heading", { name }).closest("section")!).queryByText("Ticket a")).toBeNull();
    }
    verbs.listColumns.mockImplementation(async (scope: string) => (scope === SCOPE ? scopeWithQa() : builtInColumns(scope)));
  });
});

describe("reads and writes are fenced", () => {
  it("refuses column creation before the first authoritative read", async () => {
    let resolve!: (value: ActionColumnsResult) => void;
    verbs.listColumns.mockImplementationOnce(() => new Promise<ActionColumnsResult>((r) => { resolve = r; }));
    board([]);
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Column name" }), { target: { value: "QA" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await act(async () => resolve(builtInColumns(SCOPE)));
    expect(verbs.createColumn).not.toHaveBeenCalled();
    expect(columnTitles()).not.toContain("QA");
  });

  it("Worker: a late mount read must not overwrite a committed create", async () => {
    // Administration requires an authoritative column set. Race a remount
    // refresh against Create, not the first-ever load (writes are refused then).
    verbs.listColumns.mockResolvedValueOnce(builtInColumns(SCOPE));
    const initial = board([]);
    await act(async () => undefined);
    initial.unmount();
    let resolve!: (value: ActionColumnsResult) => void;
    verbs.listColumns.mockImplementationOnce(() => new Promise<ActionColumnsResult>((r) => { resolve = r; }));
    board([]);
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Column name" }), { target: { value: "QA" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(columnTitles()).toContain("QA"));
    expect(verbs.createColumn).toHaveBeenCalledTimes(1);
    await act(async () => resolve(builtInColumns(SCOPE)));
    expect(columnTitles()).toContain("QA");
  });

  it("a replaced runtime's late answer never shows; the new runtime's columns do", async () => {
    let resolveOld!: (value: ActionColumnsResult) => void;
    verbs.listColumns.mockImplementationOnce(() => new Promise<ActionColumnsResult>((r) => { resolveOld = r; }));
    const view = board([]);
    const replacement = {
      ...verbs,
      listColumns: vi.fn(async (scope: string) => ({
        ...builtInColumns(scope),
        columns: [...builtInColumns(scope).columns, { id: "col_new", project_scope: scope, name: "From the new runtime", kind: "active" as const, colour: "", position: 7 }],
      })),
    };
    installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), ...replacement } }));
    view.rerender(<KanbanBoard scope={SCOPE} items={[]} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} />);
    await waitFor(() => expect(columnTitles()).toContain("From the new runtime"));
    await act(async () => resolveOld(scopeWithQa()));
    expect(columnTitles()).not.toContain("QA");
    expect(columnTitles()).toContain("From the new runtime");
  });

  it("stops Escape from bubbling out of the Add column form and restores trigger focus", async () => {
    const parentKeyDown = vi.fn();
    render(
      <div onKeyDown={parentKeyDown}>
        <KanbanBoard scope={SCOPE} items={[]} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} />
      </div>,
    );
    const addButton = await screen.findByRole("button", { name: "Add column" });
    fireEvent.click(addButton);
    const input = screen.getByRole("textbox", { name: "Column name" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Column name" })).toBeNull();
    expect(parentKeyDown).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add column" })));
  });

  it("keeps the Add column form while a word is still being composed", async () => {
    render(<KanbanBoard scope={SCOPE} items={[]} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add column" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Column name" }), { key: "Escape", isComposing: true });
    expect(screen.getByRole("textbox", { name: "Column name" })).toBeTruthy();
  });
});
