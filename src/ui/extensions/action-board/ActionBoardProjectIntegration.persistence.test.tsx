// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";

const storeMocks = vi.hoisted(() => ({
  items: [] as ActionItem[],
  refresh: vi.fn<() => Promise<ActionItem[]>>(),
  listeners: new Set<() => void>(),
}));
const hostMocks = vi.hoisted(() => ({
  updateActionItem: vi.fn(),
  surfaceUserActionError: vi.fn(),
}));

vi.mock("./actionBoardStore", () => ({
  readActionBoardItems: () => storeMocks.items,
  refreshActionBoardItems: storeMocks.refresh,
  subscribeActionBoardItems: (listener: () => void) => {
    storeMocks.listeners.add(listener);
    return () => storeMocks.listeners.delete(listener);
  },
}));

vi.mock("@/ui/extensions/host", () => ({
  surfaceUserActionError: hostMocks.surfaceUserActionError,
  updateActionItem: hostMocks.updateActionItem,
}));

import { createActionBoardProjectIntegration } from "./ActionBoardProjectIntegration";

afterEach(() => {
  cleanup();
  storeMocks.items = [];
  storeMocks.listeners.clear();
  storeMocks.refresh.mockReset();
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
    const staged = action({ id: "a1", title: "Move me", status: "todo" });
    const authoritative = action({
      id: "a1",
      title: "Move me",
      status: "blocked",
    });
    storeMocks.items = [staged];
    storeMocks.refresh
      .mockResolvedValueOnce([staged])
      .mockResolvedValueOnce([authoritative]);
    hostMocks.updateActionItem.mockResolvedValue(authoritative);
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

    const select = await screen.findByRole("combobox", { name: "Move Move me" });
    fireEvent.change(select, { target: { value: "doing" } });

    await waitFor(() =>
      expect(
        (
          screen.getByRole("combobox", {
            name: "Move Move me",
          }) as HTMLSelectElement
        ).value,
      ).toBe("blocked"),
    );
    expect(hostMocks.updateActionItem).toHaveBeenCalledWith("a1", {
      status: "in_progress",
    });
    expect(storeMocks.refresh).toHaveBeenCalledTimes(2);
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
