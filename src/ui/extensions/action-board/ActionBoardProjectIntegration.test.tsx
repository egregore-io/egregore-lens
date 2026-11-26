// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime, lensRuntimeVisit } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { installWindowReviewMetadata, ticketWaitsOnPerson } from "@/ui/extensions/host";
import { readActionBoardItems } from "./actionBoardStore";
import {
  ActionBoardProjectIntegrationView,
  createActionBoardProjectIntegration,
  projectActionRows,
} from "./ActionBoardProjectIntegration";
import { KanbanBoard } from "./ActionBoardViews";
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

  it("sends a project review through the store and refuses a retired runtime visit", async () => {
    const item = action({id:"review", egregoreProjectId:"p", title:"Refine layout", status:"in_progress"});
    const update = vi.fn().mockResolvedValue(item);
    const runtime = createTestRuntime({actionItems:{update} as never});
    installLensRuntime(runtime);
    const visit = lensRuntimeVisit();
    const review = createActionBoardProjectIntegration().ticketReview!;
    const options = {expectedProjectId:"p", expectedUpdatedAt:22000, updateNote:"Adjust the gap"};
    await review.save(item.id, {status:"in_progress"}, options, visit);
    expect(update).toHaveBeenCalledExactlyOnceWith(item.id, {status:"in_progress"}, options);
    expect(readActionBoardItems().find(ticket => ticket.id === item.id)?.status).toBe("in_progress");
    installLensRuntime(runtime);
    await expect(review.save(item.id, {status:"done"}, options, visit)).rejects.toThrow(/runtime/);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("reads the reviewed install window back from the persisted board cache", async () => {
    const start = "2099-01-02T18:00";
    const item = action({ id: "install", title: "Install recorder", egregoreProjectId: "p", status: "todo",
      description: "**Now:** Install the recorder.", scheduledStart: start, assignee: { type: "user", id: "earl" } });
    const metadata = installWindowReviewMetadata(item, "deferred");
    const update = vi.fn().mockResolvedValue({ ...item, metadata, updatedAt: 22001 });
    installLensRuntime(createTestRuntime({ actionItems: { update } as never }));
    const review = createActionBoardProjectIntegration().ticketReview!;
    await review.save(item.id, { metadata }, { expectedProjectId: "p", expectedUpdatedAt: 22000 }, lensRuntimeVisit());
    const cached = readActionBoardItems().find(ticket => ticket.id === item.id)!;
    expect(cached.metadata).toEqual(metadata);
    expect(ticketWaitsOnPerson(cached, new Date(start).getTime() - 1)).toBe(false);
    expect(ticketWaitsOnPerson(cached, new Date(start).getTime())).toBe(true);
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

  it("is a list only: the summary strip and the groups, by attention, with no view switch", () => {
    const items = [
      action({ id: "a1", title: "Plan API", status: "todo" }),
      action({ id: "a2", title: "Build UI", status: "in_progress" }),
      action({ id: "a3", title: "Unblock CI", status: "blocked" }),
      action({ id: "a4", title: "Ship docs", status: "done" }),
      action({ id: "a5", title: "Review it", status: "in_review", assignee: { type: "user", id: "earl" } }),
    ];
    render(
      <ActionBoardProjectIntegrationView items={items} mode="expanded" projectId="project-7"
        runtimeLinks={[]} selectedId={null} onSelect={() => undefined} />,
    );
    expect(createActionBoardProjectIntegration().HeaderControls).toBeUndefined();
    expect(screen.queryByRole("button", { name: /^(List|Board|Calendar) view$/ })).toBeNull();
    const strip = screen.getByRole("toolbar", { name: "Summary and filters" });
    expect(strip.textContent).toContain("1need you");
    expect(strip.textContent).toContain("1blocked");
    // No filter chips in the widget (the tab has them).
    expect(within(strip).queryByRole("button", { name: /Type|Assignee|Priority/ })).toBeNull();
    const groups = Array.from(document.querySelectorAll<HTMLElement>(".lens-abl-group"), (group) => group.querySelector(".lens-abl-gn")!.textContent);
    expect(groups).toEqual(["Needs you", "In Progress", "Blocked", "Todo", "Done"]);
    // Done is folded: its row is not drawn.
    expect(screen.queryByText("Ship docs")).toBeNull();
  });

  it("opens a clicked row as the panel's selection and outlines it, never expanding it in place", () => {
    const onSelect = vi.fn();
    render(
      <ActionBoardProjectIntegrationView items={[action({ id: "a1", ref: "T-1", title: "Plan API", status: "todo" })]}
        mode="expanded" projectId="project-7" runtimeLinks={[]} selectedId={null} onSelect={onSelect} />,
    );
    const row = screen.getByRole("button", { name: "Open T-1 Plan API" });
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith("a1");
    expect(row.getAttribute("data-selected")).toBe("true");
    expect(document.querySelector(".lens-project-action-detail")).toBeNull();
    expect(row.getAttribute("aria-expanded")).toBeNull();
  });

  it("shows the owner, the time in status and the ref on each row", () => {
    render(
      <ActionBoardProjectIntegrationView
        items={[action({ id: "a1", ref: "T-42", title: "Ship integration", assignee: { type: "profile", id: "builder" },
          statusChangedAt: Date.now() - 3 * 60_000 })]}
        mode="summary" projectId="project-7" runtimeLinks={[]} selectedId={null} onSelect={() => undefined}
      />,
    );
    const row = screen.getByRole("button", { name: "Open T-42 Ship integration" });
    expect(row.querySelector(".lens-abl-ref")!.textContent).toBe("T-42");
    expect(row.querySelector(".lens-abl-nm")!.textContent).toBe("builder");
    expect(row.querySelector(".lens-abl-age")!.textContent).toBe("3m");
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

  it("puts the same task in the same status on the Overview list and the tab's board", () => {
    const tasks = statuses.map(([status]) => action({ id: status, title: "Task " + status, status }));
    const view = render(<ActionBoardProjectIntegrationView {...project} items={tasks} />);
    for (const fold of screen.queryAllByRole("button", { name: /^Unfold / })) fireEvent.click(fold);
    for (const [status, label] of statuses) {
      const group = screen.getByText("Task " + status).closest("section")!;
      expect(group.querySelector(".lens-abl-gn")!.textContent).toBe(label);
    }
    view.rerender(<KanbanBoard {...tab} items={tasks} onOpenDetail={() => {}} />);
    for (const [status, label] of statuses) {
      const column = screen.getByRole("heading", { name: label }).closest("section")!;
      expect(within(column).getByText("Task " + status)).toBeTruthy();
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
