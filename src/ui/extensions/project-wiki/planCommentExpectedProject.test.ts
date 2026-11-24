// Board successor 4 (Bravo 2026-11-24): every write of the plan-comment sync
// asserts the project it was made for, through the store's expected-project
// precondition (checked inside the update transaction): a ticket moved
// between the read and the write is refused there, never patched.
import { beforeEach, expect, it, vi } from "vitest";
import type { PersistedActionItem, ProjectDoc } from "@/ui/extensions/host";

const host = vi.hoisted(() => ({
  items: [] as PersistedActionItem[],
  update: vi.fn(
    async (id: string, patch: Partial<PersistedActionItem>, _options?: { expectedProjectId?: string }) =>
      ({ id, ...patch }) as PersistedActionItem,
  ),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  createExtensionStorage: () => ({ readJson: (_k: string, fallback: unknown) => fallback, writeJson: () => undefined }),
  listActionItems: async () => ({ items: host.items }),
  createActionItem: vi.fn(async (item: PersistedActionItem) => item),
  updateActionItem: host.update,
}));

import { __actionColumnsTest, builtInActionColumns } from "@/ui/extensions/host";
import { planCommentActionId, syncPlanCommentActionItem } from "./planCommentStore";

const doc = { slug: "roadmap", title: "Roadmap", path: "plans/roadmap.md", owner: "", repo: "" } as unknown as ProjectDoc;
const ticket = (status: string) =>
  ({ id: planCommentActionId("p1", "roadmap"), status, egregoreProjectId: "p1", metadata: {} }) as unknown as PersistedActionItem;

beforeEach(() => {
  host.update.mockClear();
  __actionColumnsTest.reset();
  __actionColumnsTest.publish(builtInActionColumns("p1"));
});

it("the close asserts the project it was made for", async () => {
  host.items = [ticket("todo")];
  expect(await syncPlanCommentActionItem({ doc, openCount: 0, projectId: "p1", live: () => true })).toBe("closed");
  expect(host.update.mock.calls[0]![2]).toEqual({ expectedProjectId: "p1" });
});

it("a move after the last read is refused by the store and reads as moved, not a failure", async () => {
  host.items = [ticket("todo")];
  host.update.mockRejectedValueOnce(
    new Error(
      "Error invoking remote method 'lens:invoke': ActionItemProjectMismatchError: action_item_project_mismatch: " +
        `action item ${planCommentActionId("p1", "roadmap")} is not in the expected project; nothing was written`,
    ),
  );
  expect(await syncPlanCommentActionItem({ doc, openCount: 0, projectId: "p1", live: () => true })).toBe("moved");
  // Any other failure is still a failure.
  host.update.mockRejectedValueOnce(new Error("disk full"));
  await expect(syncPlanCommentActionItem({ doc, openCount: 0, projectId: "p1", live: () => true })).rejects.toThrow(
    "disk full",
  );
});

it("a reopen and a text refresh assert it too", async () => {
  host.items = [ticket("done")];
  await syncPlanCommentActionItem({ doc, openCount: 1, projectId: "p1", live: () => true });
  host.items = [ticket("in_progress")];
  await syncPlanCommentActionItem({ doc, openCount: 1, projectId: "p1", live: () => true });
  expect(host.update.mock.calls.map((call) => call[2])).toEqual([{ expectedProjectId: "p1" }, { expectedProjectId: "p1" }]);
});
