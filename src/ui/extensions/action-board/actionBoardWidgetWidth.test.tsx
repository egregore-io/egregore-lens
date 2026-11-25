// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ActionBoardProjectIntegrationView, createActionBoardProjectIntegration } from "./ActionBoardProjectIntegration";
import { KanbanBoard } from "./ActionBoardViews";
import { EMPTY_DRAFT, KANBAN_STATUSES, type ActionItem } from "./actionBoardModel";

const tasks: ActionItem[] = KANBAN_STATUSES.filter(status => status !== "backlog").flatMap(status =>
  Array.from({ length: 8 }, (_, i) => ({
    ...EMPTY_DRAFT, id: `${status}-${i}`, title: `${status} task ${i}`, status, egregoreProjectId: "demo",
    createdAt: 1, updatedAt: 2, metadata: {},
  })),
);

const props = { projectId: "demo", mode: "expanded" as const, selectedId: null, onSelect() {}, runtimeLinks: [] };

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

// jsdom has no layout engine: deliver the board's width.
function layout(width: number) {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, width, 0));
}

// The Overview widget is a list only (Owner 2026-11-25, v4 screen 17): no
// Board or Calendar switch at any width; the tab keeps them.
it.each([320, 480, 720, 1200])("is a list with no view switch in a %i px container", (width) => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  const integration = createActionBoardProjectIntegration();
  expect(integration.HeaderControls).toBeUndefined();
  render(<section className="lens-project-integration-bento" style={{ width }}>
    <ActionBoardProjectIntegrationView {...props} items={tasks} />
  </section>);
  expect(screen.queryByRole("button", { name: "Board view" })).toBeNull();
  expect(screen.queryByRole("button", { name: "List view" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Calendar/ })).toBeNull();
  expect(screen.queryByRole("region", { name: "Status columns" })).toBeNull();
  expect(screen.getAllByRole("button", { name: /^Open todo task/ })).toHaveLength(8);
});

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
