// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ExtensionHost,
  PersistedActionItem,
  ProjectDashboardWidgetContribution,
  ProjectDashboardWidgetRenderProps,
} from "@/ui/extensions/host";
import { EMPTY_DRAFT } from "./actionBoardModel";

const storeMocks = vi.hoisted(() => ({
  update: vi.fn(),
  writeSelectedActionId: vi.fn(),
}));
const hostMocks = vi.hoisted(() => ({
  updateActionItem: vi.fn(),
}));

vi.mock("./actionBoardStore", () => ({
  updateActionBoardItem: storeMocks.update,
  writeSelectedActionId: storeMocks.writeSelectedActionId,
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  updateActionItem: hostMocks.updateActionItem,
  useNavigation: () => ({ to: vi.fn(), record: vi.fn() }),
  useOpenExtensionSurface: () => vi.fn(),
}));

import { registerActionBoardDashboardWidget } from "./ActionBoardDashboardWidget";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";

it("review: dashboard Mark done uses the project's done-kind column", async () => {
  const result = builtInColumns("p1");
  __actionColumnsTest.publish({...result, columns: result.columns.flatMap(c => c.id !== "done" ? [c] : [{...c, kind:"active" as const}, {...c, id:"shipped",name:"Shipped"}])});
  storeMocks.update.mockResolvedValue(action({status:"shipped"}));
  renderWidget([action({status:"todo"})]);
  await act(async () => { fireEvent.click(screen.getByRole("checkbox", {name:'Mark "Ship docs" done'})); });
  expect(storeMocks.update).toHaveBeenCalledWith("a1", {status:"shipped"}, undefined, {expectedProjectId:"p1", expectedUpdatedAt:2});
});

afterEach(() => {
  cleanup();
  storeMocks.update.mockReset();
  storeMocks.writeSelectedActionId.mockReset();
  hostMocks.updateActionItem.mockReset();
});

function widget(): ComponentType<ProjectDashboardWidgetRenderProps> {
  let registered: ProjectDashboardWidgetContribution | undefined;
  registerActionBoardDashboardWidget({
    dashboardWidgets: {
      register: (contribution: ProjectDashboardWidgetContribution) => {
        registered = contribution;
      },
    },
  } as unknown as ExtensionHost);
  if (!registered) throw new Error("widget not registered");
  return registered.Render;
}

function action(patch: Partial<PersistedActionItem>): PersistedActionItem {
  return {
    ...EMPTY_DRAFT,
    id: "a1",
    title: "Ship docs",
    egregoreProjectId: "p1",
    createdAt: 1,
    updatedAt: 2,
    ...patch,
    metadata: {},
  } as PersistedActionItem;
}

function renderWidget(actions: PersistedActionItem[]) {
  const Widget = widget();
  return render(
    <Widget
      actions={actions}
      onOpenProject={() => undefined}
      projects={[]}
      scope={{ kind: "project", projectId: "p1" } as never}
      {...({} as Omit<
        ProjectDashboardWidgetRenderProps,
        "actions" | "onOpenProject" | "projects" | "scope"
      >)}
    />,
  );
}

describe("Action Board dashboard widget", () => {
  // Adapted (lane): these existing tests read p1's board as the built-ins
  // (done is the done kind); Reviewer's test above published a re-kinded board.
  beforeEach(() => __actionColumnsTest.publish(builtInColumns("p1")));
  it("uses the stored status label even while an action waits on the user", () => {
    const item = { ...action({ status: "in_progress" }), metadata: { waiting_on: "user" } };
    renderWidget([item]);
    expect(screen.getByText("In Progress", { selector: ".lens-projects-stage-chip" })).toBeTruthy();
  });

  it("marks an action done through the Action Board store", async () => {
    storeMocks.update.mockResolvedValue(action({ status: "done" }));
    renderWidget([action({})]);

    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: 'Mark "Ship docs" done' }));
    });

    expect(storeMocks.update).toHaveBeenCalledWith("a1", { status: "done" }, undefined, {expectedProjectId:"p1", expectedUpdatedAt:2});
    expect(hostMocks.updateActionItem).not.toHaveBeenCalled();
    expect(
      (screen.getByRole("checkbox", { name: 'Mark "Ship docs" done' }) as HTMLInputElement)
        .checked,
    ).toBe(true);
  });

  it("restores the row when the store write fails", async () => {
    storeMocks.update.mockRejectedValue(new Error("offline"));
    renderWidget([action({})]);

    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: 'Mark "Ship docs" done' }));
    });

    expect(storeMocks.update).toHaveBeenCalledOnce();
    expect(
      (screen.getByRole("checkbox", { name: 'Mark "Ship docs" done' }) as HTMLInputElement)
        .checked,
    ).toBe(false);
  });

  it("drops a completed action once the dashboard passes the store's updated items", () => {
    const view = renderWidget([action({}), action({ id: "a2", title: "Other" })]);
    expect(screen.getByText("Ship docs")).toBeTruthy();

    const Widget = widget();
    view.rerender(
      <Widget
        actions={[action({ status: "done" }), action({ id: "a2", title: "Other" })]}
        onOpenProject={() => undefined}
        projects={[]}
        scope={{ kind: "project", projectId: "p1" } as never}
        {...({} as Omit<
          ProjectDashboardWidgetRenderProps,
          "actions" | "onOpenProject" | "projects" | "scope"
        >)}
      />,
    );
    expect(screen.queryByText("Ship docs")).toBeNull();
    expect(screen.getByText("Other")).toBeTruthy();
  });
});
