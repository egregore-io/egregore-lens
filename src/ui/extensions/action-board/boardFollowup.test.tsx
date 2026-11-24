// @vitest-environment jsdom
// Board follow-up (Bob 2026-11-24, after the live check of e13366d8):
// - deleting OR re-kinding the board's last done-kind column says first that
//   Mark done becomes unavailable, and never picks a replacement itself;
// - renaming an empty column (a strip) opens it, so the field does not lie
//   over the next column's header.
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
let current: ActionColumnsResult = builtInColumns(SCOPE);

/** The built-ins plus a second column of the done kind. */
function twoDone(): ActionColumnsResult {
  const base = builtInColumns(SCOPE);
  return {
    ...base,
    columns: [...base.columns, { id: "col_shipped", project_scope: SCOPE, name: "Shipped", kind: "done", colour: "", position: base.columns.length }],
  };
}

const verbs = {
  listColumns: vi.fn(async (scope: string) => (scope === SCOPE ? current : builtInColumns(scope))),
  createColumn: vi.fn(async () => current),
  updateColumn: vi.fn(async () => current),
  reorderColumns: vi.fn(async () => current),
  deleteColumn: vi.fn(async () => current),
  setColumnFallback: vi.fn(async () => current),
};

function ticket(id: string, status: string): ActionItem {
  return { ...EMPTY_DRAFT, id, ref: null, title: `Ticket ${id}`, status, egregoreProjectId: SCOPE, createdAt: 1, updatedAt: 1 };
}

function board(items: ActionItem[]) {
  return render(
    <KanbanBoard scope={SCOPE} items={items} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} />,
  );
}

const columnTitles = () => screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
function openMenu(name: string) {
  fireEvent.keyDown(screen.getByRole("button", { name: `Column menu: ${name}` }), { key: "Enter" });
}
/** The Kind submenu opens from its trigger (ArrowRight), then the kind is chosen. */
function chooseKind(kind: string, next: string) {
  fireEvent.keyDown(screen.getByRole("menuitem", { name: `Kind: ${kind}` }), { key: "ArrowRight" });
  fireEvent.click(screen.getByRole("menuitemradio", { name: next }));
}

beforeEach(() => {
  current = builtInColumns(SCOPE);
  __actionColumnsTest.reset();
  for (const verb of Object.values(verbs)) verb.mockClear();
  installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), ...verbs } }));
});

afterEach(async () => {
  cleanup();
  await act(async () => undefined);
});

describe("the board's last done-kind column", () => {
  it("deleting it says first that Mark done becomes unavailable, and picks no replacement", async () => {
    board([ticket("a", "done")]);
    await waitFor(() => expect(columnTitles()).toContain("Done"));
    openMenu("Done");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete column" }));
    const panel = screen.getByRole("group", { name: "Delete Done" });
    expect(within(panel).getByText(/only Done column/i).textContent).toMatch(/Mark done/);
    fireEvent.click(within(panel).getByRole("button", { name: "Delete anyway" }));
    await waitFor(() => expect(verbs.deleteColumn).toHaveBeenCalledWith(SCOPE, "done", "todo"));
    expect(verbs.updateColumn).not.toHaveBeenCalled();
  });

  it("a Done column with another one beside it is deleted without that warning", async () => {
    current = twoDone();
    board([]);
    await waitFor(() => expect(columnTitles()).toContain("Shipped"));
    openMenu("Done");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete column" }));
    const panel = screen.getByRole("group", { name: "Delete Done" });
    expect(within(panel).queryByText(/only Done column/i)).toBeNull();
    expect(within(panel).getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  it("re-kinding it asks first, and changes the kind only once confirmed", async () => {
    board([]);
    await waitFor(() => expect(columnTitles()).toContain("Done"));
    openMenu("Done");
    chooseKind("Done", "In progress");
    expect(verbs.updateColumn).not.toHaveBeenCalled();
    const panel = screen.getByRole("group", { name: "Change the kind of Done" });
    expect(within(panel).getByText(/only Done column/i).textContent).toMatch(/Mark done/);
    fireEvent.click(within(panel).getByRole("button", { name: "Change kind" }));
    await waitFor(() => expect(verbs.updateColumn).toHaveBeenCalledWith(SCOPE, "done", { kind: "active" }));
  });

  it("Cancel keeps its kind", async () => {
    board([]);
    await waitFor(() => expect(columnTitles()).toContain("Done"));
    openMenu("Done");
    chooseKind("Done", "In progress");
    const panel = screen.getByRole("group", { name: "Change the kind of Done" });
    fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("group", { name: "Change the kind of Done" })).toBeNull();
    expect(verbs.updateColumn).not.toHaveBeenCalled();
  });

  it("a Done column with another one beside it changes kind at once", async () => {
    current = twoDone();
    board([]);
    await waitFor(() => expect(columnTitles()).toContain("Shipped"));
    openMenu("Done");
    chooseKind("Done", "In progress");
    await waitFor(() => expect(verbs.updateColumn).toHaveBeenCalledWith(SCOPE, "done", { kind: "active" }));
  });
});

it("renaming an empty column opens it, so the field does not lie over the next column", async () => {
  board([]);
  await waitFor(() => expect(columnTitles()).toContain("Todo"));
  const todo = screen.getByRole("heading", { name: "Todo" }).closest("section")!;
  expect(todo.getAttribute("data-collapsed")).toBe("true");
  openMenu("Todo");
  fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
  const field = screen.getByRole("textbox", { name: "Rename Todo" });
  expect(field.closest("section")!.getAttribute("data-collapsed")).toBe("false");
});

it("an empty column asking to delete or change its kind opens, so the panel is readable (review copy 2026-11-24)", async () => {
  board([]);
  await waitFor(() => expect(columnTitles()).toContain("Done"));
  openMenu("Done");
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete column" }));
  expect(screen.getByRole("group", { name: "Delete Done" }).closest("section")!.getAttribute("data-collapsed")).toBe("false");
  fireEvent.click(within(screen.getByRole("group", { name: "Delete Done" })).getByRole("button", { name: "Cancel" }));
  openMenu("Done");
  chooseKind("Done", "In progress");
  expect(screen.getByRole("group", { name: "Change the kind of Done" }).closest("section")!.getAttribute("data-collapsed")).toBe("false");
});
