// @vitest-environment jsdom
// Board view: finished columns start folded (Owner, 2026-11-25: "for done and
// cancelled can we have this folded by default?"). A column whose KIND is
// terminal (done or dropped: Done, Cancelled, and any custom column of those
// kinds) is drawn as the board's narrow strip (name, count) on every board on
// first open. Opening one is remembered per board in this browser, like the
// List view's fold, and then wins over the default. Empty columns stay strips
// as before (that is why Blocked is a strip: it has no cards).
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { KanbanBoard } from "./ActionBoardViews";

function ticket(id: string, status: string, scope = "p1"): ActionItem {
  return { ...EMPTY_DRAFT, id, ref: null, title: `Ticket ${id}`, status, egregoreProjectId: scope, createdAt: 1, updatedAt: 1 };
}

const items = (scope = "p1") => [
  ticket(`${scope}-a`, "todo", scope),
  ticket(`${scope}-b`, "in_progress", scope),
  ticket(`${scope}-c`, "done", scope),
  ticket(`${scope}-d`, "done", scope),
  ticket(`${scope}-e`, "cancelled", scope),
];

function board(rows: ActionItem[], scope: string | null = "p1") {
  return render(
    <KanbanBoard scope={scope} items={rows} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} />,
  );
}

const column = (name: string) => screen.getByRole("heading", { level: 2, name }).closest("section")!;
const folded = (name: string) => column(name).getAttribute("data-collapsed") === "true";

beforeEach(() => {
  __actionColumnsTest.reset();
  __actionColumnsTest.publish(builtInColumns("p1"));
  __actionColumnsTest.publish(builtInColumns("p2"));
  window.localStorage.clear();
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await act(async () => undefined);
});

describe("Board view: terminal columns start folded", () => {
  it("folds Done and Cancelled on first open, keeping name and count, with an Unfold control", () => {
    board(items());
    expect(folded("Done")).toBe(true);
    expect(folded("Cancelled")).toBe(true);
    expect(column("Done").textContent).toContain("2");
    expect(column("Cancelled").textContent).toContain("1");
    const unfold = screen.getByRole("button", { name: "Unfold Done" });
    expect(unfold.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: "Unfold Cancelled" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("leaves non-terminal columns open and empty columns as strips (Blocked unchanged), with no fold control on them", () => {
    board(items());
    expect(folded("Todo")).toBe(false);
    expect(folded("In Progress")).toBe(false);
    // Blocked has no cards: a strip, exactly as before, and nothing to unfold.
    expect(folded("Blocked")).toBe(true);
    expect(screen.queryByRole("button", { name: /fold Blocked/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /fold Todo/i })).toBeNull();
  });

  it("opens a folded column from its control or by clicking the strip, and folds it again", () => {
    board(items());
    fireEvent.click(screen.getByRole("button", { name: "Unfold Done" }));
    expect(folded("Done")).toBe(false);
    expect(screen.getByRole("button", { name: "Fold Done" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Fold Done" }));
    expect(folded("Done")).toBe(true);
    // The whole folded strip opens on a click.
    fireEvent.click(column("Cancelled").querySelector("h2")!);
    expect(folded("Cancelled")).toBe(false);
  });

  it("remembers an open choice per board across a remount (restart), and another board still starts folded", () => {
    const first = board(items());
    fireEvent.click(screen.getByRole("button", { name: "Unfold Done" }));
    first.unmount();
    board(items());
    expect(folded("Done")).toBe(false);
    expect(folded("Cancelled")).toBe(true);
    cleanup();
    board(items("p2"), "p2");
    expect(folded("Done")).toBe(true);
  });

  it("folds a custom column of a done or dropped kind, never a custom column of another kind", () => {
    const base = builtInColumns("p1");
    __actionColumnsTest.publish({
      ...base,
      columns: [
        ...base.columns,
        { id: "col_shipped", project_scope: "p1", name: "Shipped", kind: "done", colour: "green", position: base.columns.length },
        { id: "col_wontfix", project_scope: "p1", name: "Won't fix", kind: "dropped", colour: "red", position: base.columns.length + 1 },
        { id: "col_qa", project_scope: "p1", name: "QA", kind: "review", colour: "blue", position: base.columns.length + 2 },
      ],
    });
    board([ticket("s", "col_shipped"), ticket("w", "col_wontfix"), ticket("q", "col_qa")]);
    expect(folded("Shipped")).toBe(true);
    expect(folded("Won't fix")).toBe(true);
    expect(folded("QA")).toBe(false);
  });

  it("folds by kind, not id: a built-in Done column re-kinded as active stays open", () => {
    const base = builtInColumns("p1");
    __actionColumnsTest.publish({
      ...base,
      columns: base.columns.map((entry) => (entry.id === "done" ? { ...entry, name: "Shipping", kind: "active" as const } : entry)),
    });
    board([ticket("x", "done")]);
    expect(folded("Shipping")).toBe(false);
  });

  it("folds the global board's Done too (it has no Cancelled column)", () => {
    board(items(), null);
    expect(folded("Done")).toBe(true);
    expect(screen.queryByRole("heading", { level: 2, name: "Cancelled" })).toBeNull();
    expect(folded("Todo")).toBe(false);
  });

  it("still folds and opens for the view when storage cannot be used", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    board(items());
    expect(folded("Done")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Unfold Done" }));
    expect(folded("Done")).toBe(false);
  });

  it("keeps the column of the task open inline unfolded", () => {
    render(
      <KanbanBoard scope="p1" items={items()} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()}
        inline={{ regionId: "task-region", openId: "p1-c", content: <div>Open task detail</div> }} />,
    );
    expect(folded("Done")).toBe(false);
    expect(folded("Cancelled")).toBe(true);
  });

  it("a folded column still accepts a dropped card, and opens as the target while dragged over, as an empty strip does", () => {
    const onMove = vi.fn();
    render(<KanbanBoard scope="p1" items={items()} selectedId={null} onMove={onMove} onSelect={vi.fn()} onOpenDetail={vi.fn()} />);
    const data = new Map<string, string>();
    const dataTransfer = { effectAllowed: "", dropEffect: "", setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? "" };
    const card = screen.getByRole("button", { name: "Open Ticket p1-a" }).closest("article")!.querySelector("[draggable='true']") ?? screen.getByRole("button", { name: "Open Ticket p1-a" }).closest("[draggable='true']")!;
    fireEvent.dragStart(card, { dataTransfer });
    const done = column("Done");
    expect(done.getAttribute("data-collapsed")).toBe("true");
    fireEvent.dragOver(done.querySelector("h2")!, { dataTransfer });
    expect(done.getAttribute("data-collapsed")).toBe("false");
    fireEvent.drop(done.querySelector("h2")!, { dataTransfer });
    expect(onMove).toHaveBeenCalledWith("p1-a", "done", expect.anything());
    // The drop does not change the person's fold: it folds again.
    expect(column("Done").getAttribute("data-collapsed")).toBe("true");
  });
});

describe("Board view fold control follows what is shown", () => {
  it("Fold on the open task's column folds it once that task closes", () => {
    const view = render(
      <KanbanBoard scope="p1" items={items()} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()}
        inline={{ regionId: "task-region", openId: "p1-c", content: <div>Open task detail</div> }} />,
    );
    // Open by default while its task is open: Fold stores "folded".
    fireEvent.click(screen.getByRole("button", { name: "Fold Done" }));
    view.rerender(
      <KanbanBoard scope="p1" items={items()} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} />,
    );
    expect(folded("Done")).toBe(true);
  });
});
