// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ActionBoardProjectIntegrationView, createActionBoardProjectIntegration } from "./ActionBoardProjectIntegration";
import { KanbanBoard } from "./ActionBoardViews";
import { EMPTY_DRAFT, KANBAN_STATUSES, type ActionItem } from "./actionBoardModel";
import { writeOverviewPanelView } from "./actionBoardStore";

const tasks: ActionItem[] = KANBAN_STATUSES.filter(status => status !== "backlog").flatMap(status =>
  Array.from({ length: 8 }, (_, i) => ({
    ...EMPTY_DRAFT, id: `${status}-${i}`, title: `${status} task ${i}`, status, egregoreProjectId: "demo",
    createdAt: 1, updatedAt: 2, metadata: {},
  })),
);

const props = { projectId: "demo", mode: "expanded" as const, selectedId: null, onSelect() {}, runtimeLinks: [] };

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

// jsdom has no layout engine. Deliver the widget’s inner width and the
// visibility of the probe controlled by its CSS container query.
function layout(initialWidth: number) {
  let width = initialWidth;
  const listeners = new Set<() => void>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private update: () => void) {}
    observe() { listeners.add(this.update); }
    disconnect() { listeners.delete(this.update); }
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    const measured = this.classList.contains("lens-board-width-probe") ? (width < 448 ? 1 : 0) : width;
    return new DOMRect(0, 0, measured, 0);
  });
  return (next: number) => act(() => { width = next; [...listeners].forEach(update => update()); });
}

it.each([[320, 0], [480, 3], [720, 2], [1200, 1]])(
  "fits the Overview to its %i px container", (width, pageCount) => {
    const resize = layout(width);
    writeOverviewPanelView("kanban");
    const Header = createActionBoardProjectIntegration().HeaderControls!;
    render(<section className="lens-project-integration-bento">
      <Header {...props} />
      <ActionBoardProjectIntegrationView {...props} items={tasks} />
    </section>);
    const board = screen.getByRole("button", { name: "Board view" }) as HTMLButtonElement;
    expect(board.disabled).toBe(!pageCount);
    if (!pageCount) {
      expect(board.title).toMatch(/width|wider/i);
      expect(board.parentElement?.title).toBe(board.title);
      expect(screen.getByRole("button", { name: "List view" }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.queryByRole("region", { name: "Status columns" })).toBeNull();
      const todo = screen.getByRole("group", { name: "Todo" });
      expect(within(todo).getAllByRole("button", { name: /^Open todo task/ })).toHaveLength(3);
      fireEvent.click(within(todo).getByRole("button", { name: /5 more.*Todo/i }));
      expect(within(todo).getAllByRole("button", { name: /^Open todo task/ })).toHaveLength(8);
      fireEvent.click(screen.getByRole("button", { name: "List view" }));
      resize(720);
      expect(board.disabled).toBe(false);
      expect(board.getAttribute("aria-pressed")).toBe("true");
    } else {
      const lane = screen.getByRole("region", { name: "Status columns" });
      expect(lane.getAttribute("data-pages")).toBe(String(pageCount));
      const starts = Array.from(lane.querySelectorAll<HTMLElement>('[data-page-start="true"]'), column => column.dataset.stage);
      expect(starts).toEqual(width === 480 ? ["backlog", "in_review", "done"] : width === 720 ? ["backlog", "blocked"] : ["backlog"]);

      const empty = within(lane).getByRole("heading", { name: "Backlog" }).closest("section")!;
      expect(empty.dataset.collapsed).toBe("true");
      expect(empty.title).toContain("Backlog");
      const todo = within(lane).getByRole("heading", { name: "Todo" }).closest("section")!;
      expect(todo.querySelectorAll("article")).toHaveLength(3);
      fireEvent.click(within(todo).getByRole("button", { name: /5 more.*Todo/i }));
      expect(todo.querySelectorAll("article")).toHaveLength(8);
      const dataTransfer = { setData() {}, getData: () => "todo-0" };
      fireEvent.dragStart(todo.querySelector("[draggable=true]")!, { dataTransfer });
      fireEvent.dragOver(empty, { dataTransfer });
      expect(empty.dataset.collapsed).toBe("false");
      if (width === 480) expect(empty.style.getPropertyValue("--board-column-basis")).toBe("8rem");
      fireEvent.dragEnd(todo.querySelector("[draggable=true]")!);
      expect(empty.dataset.collapsed).toBe("true");
    }
  },
);

it("keeps every task on the tab and bounds its scrollbar to the visible viewport", () => {
  layout(480);
  render(<KanbanBoard items={tasks} selectedId={null} onSelect={() => {}} onMove={() => {}} onOpenDetail={() => {}} />);
  const lane = screen.getByRole("region", { name: "Status columns" });
  expect(lane.querySelectorAll("article")).toHaveLength(tasks.length);
  // Done starts folded to a strip (finished work), so its cards take no page of their own.
  expect(lane.dataset.pages).toBe("2");
  expect(lane.querySelector('[data-column="done"]')!.getAttribute("data-collapsed")).toBe("true");
  expect(lane.style.getPropertyValue("--board-available-height")).not.toBe("");
});
