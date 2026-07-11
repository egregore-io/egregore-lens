// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  ActionBoardProjectIntegrationView,
  createActionBoardProjectIntegration,
  projectActionRows,
} from "./ActionBoardProjectIntegration";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";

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

  it("renders a compact summary and the four expanded stages", () => {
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
    for (const heading of ["Staged", "Doing", "Blocked", "Done"]) {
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
    expect(screen.getByText("LENS-42")).toBeTruthy();
    expect(screen.getByText(/1m/)).toBeTruthy();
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
