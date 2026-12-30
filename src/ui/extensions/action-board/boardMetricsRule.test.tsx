// Story 4 (C-114, C-116, ruling 3): ONE counting rule. A ticket in a column
// with "Count in metrics" off, or in Ideas, is left out of the board header,
// the quick pills, the scope counts and the Overview alike, while it stays
// browseable. Each place this lane owns is pinned here against the same data.
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { domainActionItemsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countedActionItems as storeCounted, countsInMetrics as storeCountsInMetrics } from "@/ui/extensions/host";
import { __actionColumnsTest, builtInColumns, countsInMetrics } from "./actionBoardColumns";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { summaryCounts, filterListItems, filterOptions, EMPTY_LIST_FILTER, statusGroups, type ListContext } from "./actionBoardListModel";
import { projectActionRows } from "./ActionBoardProjectIntegration";
import { countActionBoardItems } from "./ActionBoardRail";
import { KanbanBoard } from "./ActionBoardViews";

const NOW = 1_800_000_000_000;
let serial = 0;
function ticket(status: string, patch: Partial<ActionItem> = {}): ActionItem {
  serial += 1;
  return {
    ...EMPTY_DRAFT, id: `t${serial}`, ref: `T-${serial}`, title: `Ticket ${serial}`, status,
    project: "One", egregoreProjectId: "p1", createdAt: NOW, updatedAt: NOW, statusChangedAt: NOW, metadata: {},
    ...patch,
  };
}
const ctx: ListContext = { now: NOW, scope: "p1", discussions: new Map() };

/** p1's board with In Review switched out of metrics. */
function loadBoard() {
  const board = builtInColumns("p1");
  board.columns = board.columns.map((column) => column.id === "in_review" ? { ...column, counts_in_metrics: false } : column);
  __actionColumnsTest.publish(board);
}

let counted: ActionItem, uncounted: ActionItem, idea: ActionItem, review: ActionItem, items: ActionItem[];
beforeEach(() => {
  __actionColumnsTest.reset();
  serial = 0;
  loadBoard();
  counted = ticket("todo");
  uncounted = ticket("in_review");
  idea = ticket("todo", { idea: true });
  review = ticket("in_progress");
  items = [counted, uncounted, idea, review];
});
afterEach(async () => {
  cleanup();
  await act(async () => undefined);
});

describe("the one counting rule", () => {
  it("is the store's rule, read the same through the board", () => {
    expect(items.map(storeCountsInMetrics)).toEqual([true, false, false, true]);
    expect(items.map(countsInMetrics)).toEqual([true, false, false, true]);
    expect(storeCounted(items).map((item) => item.id)).toEqual([counted.id, review.id]);
  });

  it("counts a column that was never read, and one whose flag is absent (an older backend)", () => {
    __actionColumnsTest.reset();
    expect(countsInMetrics(uncounted)).toBe(true);
    __actionColumnsTest.publish(builtInColumns("p1"));
    expect(countsInMetrics(uncounted)).toBe(true);
  });

  it("quick pills: All counts by the rule and hints at what it left out; the signal pills skip it", () => {
    const counts = summaryCounts(items, ctx);
    expect(counts.all).toBe(2);
    expect(counts.uncounted).toBe(1);
    expect(counts.inReview).toBe(0);
    // A pill shows what it counts: the uncounted review ticket is not under "In review".
    expect(filterListItems(items, { ...EMPTY_LIST_FILTER, summary: "review" }, ctx)).toEqual([]);
  });

  it("scope counts: the rail leaves the uncounted column and Ideas out", () => {
    const rail = countActionBoardItems(items);
    expect(rail.all).toBe(2);
    expect(rail.projectIds.p1).toBe(2);
    expect(rail.review).toBe(0);
  });

  it("Overview panel rows: the project's counted stories and tickets only", () => {
    expect(projectActionRows(items, "p1").map((item) => item.id).sort()).toEqual([counted.id, review.id].sort());
  });

  it("stays browseable: the uncounted ticket keeps its group, marked not counted", () => {
    const groups = statusGroups(items.filter((item) => !item.idea), ctx);
    const group = groups.find((entry) => entry.status === "in_review")!;
    expect(group.rows.map((row) => row.id)).toEqual([uncounted.id]);
    expect(group.uncounted).toBe(true);
    expect(groups.find((entry) => entry.status === "todo")?.uncounted).toBeUndefined();
  });
});

describe("who works on a ticket", () => {
  it("is offered as a filter, and finds what both work on under either", () => {
    const [agent, person, both, nobody] = (["agent", "human", "mixed", "unassigned"] as const).map((owner) => ticket("todo", { owner }));
    const all = [agent, person, both, nobody];
    expect(filterOptions(all).facets.find((facet) => facet.label === "Worked on by")?.values).toEqual(["", "Agents", "People"]);
    const found = (who: string) => filterListItems(all, { ...EMPTY_LIST_FILTER, facets: { "Worked on by": new Set([who]) } }, ctx).map((item) => item.id);
    expect(found("Agents")).toEqual([agent.id, both.id]);
    expect(found("People")).toEqual([person.id, both.id]);
    expect(found("")).toEqual([nobody.id]);
  });
});

describe("the board's columns: Count in metrics", () => {
  const uncountedReview = () => {
    const board = builtInColumns("p1");
    return { ...board, columns: board.columns.map((column) => column.id === "in_review" ? { ...column, counts_in_metrics: false } : column) };
  };
  const verbs = {
    listColumns: vi.fn(async (scope: string) => (scope === "p1" ? uncountedReview() : builtInColumns(scope))),
    updateColumn: vi.fn(async () => builtInColumns("p1")),
  };
  beforeEach(() => {
    __actionColumnsTest.reset();
    verbs.updateColumn.mockClear();
    installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), ...verbs } }));
  });

  it("an uncounted column still counts the tickets it holds, not their subtasks", async () => {
    const child = ticket("in_review", { parent_id: uncounted.id });
    render(<KanbanBoard scope="p1" items={[uncounted, child, counted]} allItems={[uncounted, child, counted]} selectedId={null}
      onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} onOpenTicket={vi.fn()} />);
    const head = await waitFor(() => {
      const heading = screen.getByRole("heading", { name: "In Review" }).closest("section")!;
      expect(within(heading).getByText("not counted")).toBeTruthy();
      return heading;
    });
    expect(head.querySelector(".lens-board-kanban-col-count")?.textContent).toBe("1");
  });

  it("marks an uncounted column on the board and its menu switches it back on", async () => {
    render(<KanbanBoard scope="p1" items={[uncounted, counted]} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} onOpenDetail={vi.fn()} />);
    const head = await waitFor(() => {
      const heading = screen.getByRole("heading", { name: "In Review" }).closest("section")!;
      expect(within(heading).getByText("not counted")).toBeTruthy();
      return heading;
    });
    // Its ticket stays on the board.
    expect(within(head).getByText(uncounted.title)).toBeTruthy();
    expect(within(screen.getByRole("heading", { name: "Todo" }).closest("section")!).queryByText("not counted")).toBeNull();
    fireEvent.keyDown(screen.getByRole("button", { name: "Column menu: In Review" }), { key: "Enter" });
    const item = screen.getByRole("menuitemcheckbox", { name: "Count in metrics" });
    expect(item.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(item);
    await waitFor(() => expect(verbs.updateColumn).toHaveBeenCalledWith("p1", "in_review", { counts_in_metrics: true }));
  });
});
