// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";

const storeMocks = vi.hoisted(() => ({
  items: [] as ActionItem[],
  refresh: vi.fn<() => Promise<ActionItem[]>>(),
  update: vi.fn(),
  listeners: new Set<() => void>(),
}));
const hostMocks = vi.hoisted(() => ({
  updateActionItem: vi.fn(),
  surfaceUserActionError: vi.fn(),
}));

vi.mock("./actionBoardStore", () => ({
  backendRefusalText: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  readActionBoardItems: () => storeMocks.items,
  readActionBoardItemReadWitness: () => null,
  readActionBoardReadStatus: () => ({ state: "current" }),
  refreshActionBoardItems: storeMocks.refresh,
  subscribeActionBoardItemReadWitness: () => () => undefined,
  updateActionBoardItem: storeMocks.update,
  subscribeActionBoardItems: (listener: () => void) => {
    storeMocks.listeners.add(listener);
    return () => storeMocks.listeners.delete(listener);
  },
  // The panel's own open task (nothing opens here).
  projectPanelSelection: () => ({
    read: () => null,
    write: () => undefined,
    clear: () => undefined,
    subscribe: () => () => undefined,
  }),
  // The panel's own stored view (Board here; nothing switches).
  overviewPanelView: (value: unknown) => (value === "list" ? "list" : "kanban"),
  readOverviewPanelView: () => "kanban",
  writeOverviewPanelView: () => undefined,
  subscribeOverviewPanelView: () => () => undefined,
  // The contribution also carries the dashboard decisions source (C35).
  subscribeDashboardDecisions: vi.fn(() => () => undefined),
  readDashboardDecisions: vi.fn(() => null),
  refreshDashboardDecisions: vi.fn(),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  surfaceUserActionError: hostMocks.surfaceUserActionError,
  updateActionItem: hostMocks.updateActionItem,
  // The contribution also carries the full board (ProjectView), whose
  // modules create their storage on import; nothing here renders it.
  createExtensionStorage: () => ({
    readJson: (_key: string, fallback: unknown) => fallback,
    readText: () => null,
    remove: () => undefined,
    subscribe: () => () => undefined,
    writeJson: () => undefined,
    writeText: () => undefined,
  }),
}));

import { createActionBoardProjectIntegration } from "./ActionBoardProjectIntegration";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";

// Planning moves require both built-in not-started columns.
beforeEach(() => __actionColumnsTest.publish(builtInColumns("project-7")));

afterEach(() => {
  cleanup();
  storeMocks.items = [];
  storeMocks.listeners.clear();
  storeMocks.refresh.mockReset();
  storeMocks.update.mockReset();
  hostMocks.updateActionItem.mockReset();
  hostMocks.surfaceUserActionError.mockReset();
});

describe("Action Board project integration persistence", () => {
  it("hydrates authoritative persisted items when mounted independently", async () => {
    const persisted = action({ id: "persisted", title: "Persisted action" });
    storeMocks.refresh.mockResolvedValue([persisted]);
    const Render = createActionBoardProjectIntegration().Render;

    render(
      <Render
        mode="summary"
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
      />,
    );

    await waitFor(() => expect(screen.getByText("Persisted action")).toBeTruthy());
    expect(storeMocks.refresh).toHaveBeenCalledOnce();
  });

  it("clears optimistic stages after authoritative move reconciliation", async () => {
    const staged = action({ id: "a1", title: "Move me", status: "backlog" });
    const authoritative = action({
      id: "a1",
      title: "Move me",
      status: "blocked",
    });
    storeMocks.items = [staged];
    storeMocks.refresh
      .mockResolvedValueOnce([staged])
      .mockResolvedValueOnce([authoritative]);
    storeMocks.update.mockResolvedValue(authoritative);
    const Render = createActionBoardProjectIntegration().Render;

    render(
      <Render
        mode="expanded"
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
      />,
    );

    fireEvent.keyDown(await screen.findByRole("button", { name: "Change status of Move me: Backlog" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Todo" }));

    // The store's answer wins: the row moves to the group the refresh says.
    expect(await screen.findByRole("button", { name: "Fold Blocked" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Fold Done" })).toBeNull();
    expect(storeMocks.update).toHaveBeenCalledWith("a1", {
      status: "todo",
    });
    expect(hostMocks.updateActionItem).not.toHaveBeenCalled();
    expect(storeMocks.refresh).toHaveBeenCalledTimes(2);
  });

  it("surfaces a failed move with the same report and restores the stored stage", async () => {
    const staged = action({ id: "a1", title: "Move me", status: "backlog" });
    const failure = new Error("action item not found: a1");
    storeMocks.items = [staged];
    storeMocks.refresh.mockResolvedValue([staged]);
    storeMocks.update.mockRejectedValue(failure);
    const Render = createActionBoardProjectIntegration().Render;

    render(
      <Render
        mode="expanded"
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
      />,
    );

    fireEvent.keyDown(await screen.findByRole("button", { name: "Change status of Move me: Backlog" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Todo" }));

    await waitFor(() =>
      expect(hostMocks.surfaceUserActionError).toHaveBeenCalledWith(failure, {
        area: "projects.action-board",
        action: "move",
        message: "Could not move the action.",
        details: { actionId: "a1", projectId: "project-7", stage: "todo" },
      }),
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Fold Backlog" })).toBeTruthy());
    expect(hostMocks.updateActionItem).not.toHaveBeenCalled();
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
