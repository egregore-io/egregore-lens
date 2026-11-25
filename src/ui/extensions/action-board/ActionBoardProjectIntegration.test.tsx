// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  ActionBoardProjectIntegrationView,
  createActionBoardProjectIntegration,
  projectActionRows,
} from "./ActionBoardProjectIntegration";
import { KanbanBoard, TickTickActionList } from "./ActionBoardViews";
import { EMPTY_DRAFT, type ActionStatus, type ActionItem } from "./actionBoardModel";

afterEach(cleanup);

describe("Action Board project integration", () => {
  it("registers the official v1 contract and returns its scoped destination", () => {
    const contribution = createActionBoardProjectIntegration();

    expect(contribution).toMatchObject({
      id: "action-board",
      contract: "lens.project-action-board",
      version: 1,
      title: "Action Board",
      goToLabel: "Go to Action Board",
    });
    expect(
      contribution.open({ projectId: "project-7", selectedId: "action-9" }),
    ).toEqual({
      extensionId: "lens.action-board",
      surfaceId: "action-board",
      params: { projectId: "project-7", detail: "action-9" },
    });
  });

  it("projects only non-cancelled actions from the selected project", () => {
    expect(
      projectActionRows([
        action({ id: "new", egregoreProjectId: "project-7", updatedAt: 9 }),
        action({ id: "old", egregoreProjectId: "project-7", updatedAt: 2 }),
        action({ id: "other", egregoreProjectId: "project-8", updatedAt: 10 }),
        action({
          id: "cancelled",
          egregoreProjectId: "project-7",
          status: "cancelled",
          updatedAt: 12,
        }),
      ], "project-7").map((row) => row.id),
    ).toEqual(["new", "old"]);
  });

  it("renders a compact summary and the six workflow statuses", () => {
    const items = [
      action({ id: "a1", title: "Plan API", status: "todo" }),
      action({ id: "a2", title: "Build UI", status: "in_progress" }),
      action({ id: "a3", title: "Unblock CI", status: "blocked" }),
      action({ id: "a4", title: "Ship docs", status: "done" }),
    ];

    const { rerender } = render(
      <ActionBoardProjectIntegrationView
        items={items}
        mode="summary"
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
      />,
    );
    expect(screen.getByText("Plan API")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Doing" })).toBeNull();

    rerender(
      <ActionBoardProjectIntegrationView
        items={items}
        mode="expanded"
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
      />,
    );
    for (const heading of ["Backlog", "Todo", "In Progress", "In Review", "Blocked", "Done"]) {
      expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
    }
  });

  it("shows owner, age, and tracker linkage in summary rows", () => {
    render(
      <ActionBoardProjectIntegrationView
        items={[
          action({
            id: "a1",
            title: "Ship integration",
            owner: "agent",
            assignee: { type: "profile", id: "builder" },
            linearKey: "LENS-42",
            updatedAt: Date.now() - 60_000,
          }),
        ]}
        mode="summary"
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
      />,
    );

    expect(screen.getByText("builder")).toBeTruthy();
    expect(screen.getByText("LENS-42").title).toBe("LENS-42");
    expect(screen.getByText(/1m/)).toBeTruthy();
  });
});

describe("Action Board project integration: the Overview's rows and cards", () => {
  const PANEL_VIEW_KEY = "lens:extension:action-board:overview-panel:view:v1";
  afterEach(() => window.localStorage.clear());

  const items = () => [
    action({ id: "a1", title: "Recording buffer overflowed", status: "todo", updatedAt: Date.now() - 26 * 60_000 }),
    action({
      id: "a2",
      title: "Agent API design",
      status: "in_progress",
      assignee: { type: "profile", id: "paul" },
      updatedAt: Date.now() - 60 * 60_000,
    }),
    action({ id: "a3", title: "F2: Lens adaptation", status: "blocked", updatedAt: Date.now() - 17 * 3_600_000 }),
    action({ id: "a4", title: "Shipped docs", status: "done", updatedAt: Date.now() - 2 * 86_400_000 }),
  ];
  const renderPanel = (list = items()) =>
    render(
      <ActionBoardProjectIntegrationView
        items={list}
        mode="expanded"
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
      />,
    );
  /** Visible words only: visually hidden labels removed. */
  const visibleText = (node: Element) => {
    const copy = node.cloneNode(true) as Element;
    copy.querySelectorAll(".lens-project-action-sr").forEach((hidden) => hidden.remove());
    return copy.textContent ?? "";
  };
  const description = (node: Element) =>
    (node.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "");

  it("draws a card as its assignee's avatar, title, age with a clock and the status chip", () => {
    renderPanel();
    const title = screen.getByRole("button", { name: "Open Agent API design" });
    const card = title.closest("article")!;
    expect(card.querySelector("svg.lens-project-action-avatar-mark")).toBeTruthy();
    expect(card.querySelector(".lens-project-action-avatar")?.getAttribute("title")).toBe("paul");
    expect(card.querySelector(".lens-project-action-age svg")).toBeTruthy();
    expect(within(card).getByText("1h")).toBeTruthy();
    // Stage, assignee and age describe the card for assistive technology.
    expect(description(title)).toEqual(["In Progress", "paul", "1h"]);
    expect(within(card).getByRole("button", { name: "Change status of Agent API design: In Progress" })).toBeTruthy();
  });

  it("omits an unassigned card’s avatar and any placeholder", () => {
    renderPanel();
    const title = screen.getByRole("button", { name: "Open Recording buffer overflowed" });
    const card = title.closest("article")!;
    expect(card.querySelector(".lens-project-action-avatar")).toBeNull();
    expect(card.querySelector("svg.lens-project-action-avatar-mark")).toBeNull();
    expect(visibleText(card).toLowerCase()).not.toContain("unassigned");
    expect(description(title)).toEqual(["Todo", "26m"]);
  });

  it("puts each column's count beside its heading and colours only Blocked", () => {
    renderPanel();
    const heads = Array.from(document.querySelectorAll(".lens-project-action-column-head"));
    expect(heads.map((head) => [head.querySelector("h4")?.textContent, head.querySelector(".lens-project-action-count")?.textContent])).toEqual([
      ["Backlog", "0"],
      ["Todo", "1"],
      ["In Progress", "1"],
      ["In Review", "0"],
      ["Blocked", "1"],
      ["Done", "1"],
    ]);
    expect(heads.map((head) => head.querySelector(".lens-project-action-dot")?.getAttribute("data-stage"))).toEqual([
      "backlog",
      "todo",
      "in_progress",
      "in_review",
      "blocked",
      "done",
    ]);
    // Each task keeps its own status dot.
    const cardDots = Array.from(document.querySelectorAll("article .lens-project-action-dot"));
    expect(cardDots.map((dot) => dot.getAttribute("data-stage"))).toEqual(["todo", "in_progress", "blocked", "done"]);
  });

  it("groups the List view by stage with the same row anatomy, the age hard right and no stage word per row", () => {
    window.localStorage.setItem(PANEL_VIEW_KEY, "list");
    renderPanel();
    const groups = screen.getAllByRole("group");
    expect(groups.map((group) => group.getAttribute("aria-labelledby") && document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent)).toEqual([
      "Todo",
      "In Progress",
      "Blocked",
      "Done",
    ]);
    const blocked = groups[2];
    expect(blocked.querySelector(".lens-project-action-group-head .lens-project-action-dot")?.getAttribute("data-stage")).toBe("blocked");
    expect(within(blocked).getByText("1", { selector: ".lens-project-action-count" })).toBeTruthy();
    const row = within(groups[1]).getByRole("button", { name: "Open Agent API design" });
    const head = row.closest(".lens-project-action-row")!;
    expect(head.querySelector("svg.lens-project-action-avatar-mark")).toBeTruthy();
    expect(head.querySelector(".lens-project-action-age")?.nextElementSibling).toBeNull();
    expect(head.querySelector(".lens-project-action-stage")).toBeNull();
    expect(description(row)).toEqual(["In Progress", "paul", "1h"]);
  });

  it("keeps tracker keys off the board card face", () => {
    renderPanel([action({ id: "a1", title: "Linked", linearKey: "LENS-42" }), action({ id: "a2", title: "Loose" })]);
    expect(screen.queryByText("LENS-42")).toBeNull();
    expect(screen.queryByText("—")).toBeNull();
  });
});

describe("shared Action Board projections", () => {
  const statuses: [ActionStatus, string][] = [
    ["backlog", "Backlog"], ["todo", "Todo"], ["in_progress", "In Progress"],
    ["in_review", "In Review"], ["blocked", "Blocked"], ["done", "Done"],
  ];
  const project = { mode: "expanded" as const, projectId: "project-7", selectedId: null, runtimeLinks: [], onSelect: () => {} };
  const tab = { selectedId: null, onSelect: () => {}, onMove: () => {} };
  afterEach(() => window.localStorage.clear());

  it("uses the same status for the same task in Overview and tab lists, columns and move menus", () => {
    const tasks = statuses.map(([status]) => action({ id: status, title: "Task " + status, status }));
    const view = render(<ActionBoardProjectIntegrationView {...project} items={tasks} />);
    for (const [status, label] of statuses) {
      const chip = screen.getByRole("button", { name: `Change status of Task ${status}: ${label}` });
      expect(chip.querySelector(".lens-project-action-dot")?.getAttribute("data-stage")).toBe(status);
      expect(within(chip.closest("section")!).getByRole("heading", { name: label })).toBeTruthy();
    }
    view.rerender(<KanbanBoard {...tab} items={tasks} onOpenDetail={() => {}} />);
    for (const [status, label] of statuses) {
      const column = screen.getByRole("heading", { name: label }).closest("section")!;
      expect(within(column).getByText("Task " + status)).toBeTruthy();
    }
    view.rerender(<TickTickActionList {...tab} items={tasks} />);
    // Done starts folded in the List view; open it to read its row.
    for (const fold of screen.queryAllByRole("button", { name: /^Unfold / })) fireEvent.click(fold);
    for (const [status, label] of statuses) {
      const group = screen.getByText("Task " + status).closest("section")!;
      expect(within(group).getByText(label)).toBeTruthy();
    }
    window.localStorage.setItem("lens:extension:action-board:overview-panel:view:v1", "list");
    view.rerender(<ActionBoardProjectIntegrationView {...project} items={tasks} />);
    for (const [status, label] of statuses) {
      const group = screen.getByRole("group", { name: label });
      expect(within(group).getByText("Task " + status)).toBeTruthy();
    }
  });

  it("lists nonempty statuses in workflow order on both surfaces", () => {
    const tasks = [...statuses].reverse().map(([status]) => action({ id: status, title: "Task " + status, status }));
    const labels = statuses.map(([, label]) => label);
    window.localStorage.setItem("lens:extension:action-board:overview-panel:view:v1", "list");
    const view = render(<ActionBoardProjectIntegrationView {...project} items={tasks} />);
    expect(screen.getAllByRole("group").map((group) => document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent)).toEqual(labels);
    view.rerender(<TickTickActionList {...tab} items={tasks} />);
    // Done starts folded in the List view; open it to read its row.
    for (const fold of screen.queryAllByRole("button", { name: /^Unfold / })) fireEvent.click(fold);
    expect(Array.from(view.container.querySelectorAll(".lens-board-triage-head-label"), (node) => node.textContent)).toEqual(labels);
  });

  it.each(["overview", "tab"])("aligns %s list refs and shows only actual assignees and non-default priorities", (surface) => {
    const tasks = [
      action({ id: "a", ref: "T-7", title: "Unassigned", owner: "agent" }),
      action({ id: "b", ref: "T-109", title: "Assigned", priority: "high", assignee: { type: "profile", id: "paul" } }),
      action({ id: "c", ref: null, title: "No alias" }),
    ];
    window.localStorage.setItem("lens:extension:action-board:overview-panel:view:v1", "list");
    if (surface === "overview") render(<ActionBoardProjectIntegrationView {...project} items={tasks} />);
    else render(<TickTickActionList {...tab} compact items={tasks} />);
    for (const task of tasks) {
      const row = screen.getByText(task.title, { selector: "span" }).closest(".lens-project-action-row, .lens-board-triage-row")!;
      expect(row.querySelector(".lens-board-ref-column")?.textContent).toBe(task.ref ?? "");
      expect(row.querySelector(".lens-project-action-avatar")?.getAttribute("title") ?? null).toBe(task.assignee.id || null);
      expect(row.querySelector("svg.lucide-user-round")).toBeNull();
      expect(row.querySelector("[data-priority]")?.getAttribute("data-priority") ?? null).toBe(task.priority === "high" ? "high" : null);
      expect(row.querySelector(".lens-project-action-age")).toBeTruthy();
      expect(row.querySelector(".lens-board-triage-project, .lens-board-triage-due")).toBeNull();
    }
  });
});

function action(patch: Partial<ActionItem> = {}): ActionItem {
  return {
    ...EMPTY_DRAFT,
    id: "action",
    title: "Action",
    egregoreProjectId: "project-7",
    createdAt: 1,
    updatedAt: 2,
    ...patch,
    metadata: {},
  };
}
