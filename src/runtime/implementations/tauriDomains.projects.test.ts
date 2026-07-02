import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => ({
  invokeBackend: vi.fn(async (command: string, args: Record<string, unknown>) => ({
    command,
    args,
    items: [],
  })),
}));

import { invokeBackend } from "../transports/nativeBackend";
import {
  createActionItem,
  deleteActionItem,
  getProject,
  listActionItems,
  type PersistedActionItem,
  updateActionItem,
} from "./tauriDomains";

describe("projects runtime domain", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
  });

  it("uses the canonical projects wire for project detail", async () => {
    await getProject("project-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "projects.get_project",
    ]);
  });

  it("uses canonical projects wire names for action item commands", async () => {
    const item = { id: "item-1", title: "Review UI" } as PersistedActionItem;

    await listActionItems();
    await createActionItem(item);
    await updateActionItem("item-1", { status: "done" });
    await deleteActionItem("item-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "projects.action_items_list",
      "projects.action_item_create",
      "projects.action_item_update",
      "projects.action_item_delete",
    ]);
  });
});
