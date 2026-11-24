// @vitest-environment jsdom
// Board round two (C37): filters that read kinds filter again when a
// board's columns land; the assistant's real create path keeps an absent
// status absent, sends an explicit one as written, and leaves nothing behind
// when the store refuses.
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersistedActionItem } from "@/runtime/types/projects";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import { createAssistantItems } from "./actionBoardAssistant";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { useFilteredActionItems } from "./useBoardFilter";

beforeEach(() => __actionColumnsTest.reset());
afterEach(cleanup);

const ticket = (id: string, status: string): ActionItem =>
  ({ ...EMPTY_DRAFT, id, title: `Ticket ${id}`, status, egregoreProjectId: "p1", createdAt: 1, updatedAt: 1 }) as ActionItem;

function withCustom(kind: "review" | "done") {
  const base = builtInColumns("p1");
  return { ...base, columns: [...base.columns, { id: "col_x", project_scope: "p1", name: "Custom", kind, colour: "", position: 7 }] };
}

describe("filters that read kinds", () => {
  it.each(["review", "done"] as const)("the %s filter includes a custom column's ticket once its board's columns load", (kind) => {
    const items = [ticket("a", "col_x")];
    const view = renderHook(() =>
      useFilteredActionItems(items, { filter: kind, routeProject: "", routeProjectId: "", search: "", track: "all" }),
    );
    expect(view.result.current.map((item) => item.id)).toEqual([]);
    act(() => __actionColumnsTest.publish(withCustom(kind)));
    expect(view.result.current.map((item) => item.id)).toEqual(["a"]);
  });
});

describe("the assistant's create path", () => {
  const created = (item: PersistedActionItem) => ({ ...item, status: item.status || "backlog" }) as PersistedActionItem;

  it("an absent status is sent absent (the store applies the project's own start column); an explicit one as written", async () => {
    const create = vi.fn(async (item: PersistedActionItem) => created(item));
    await createAssistantItems([{ title: "No status", egregoreProjectId: "p1" }, { title: "Doing", egregoreProjectId: "p1", status: "doing" }], {}, create);
    expect(create.mock.calls.map(([item]) => item.status)).toEqual(["", "doing"]);
  });

  it("a refused create leaves no row and no success: it rejects with the store's refusal", async () => {
    const create = vi.fn(async () => {
      throw new Error("unknown column 'shipping' for this board; choose one of: backlog, todo");
    });
    await expect(createAssistantItems([{ title: "Odd", egregoreProjectId: "p1", status: "shipping" }], {}, create)).rejects.toThrow(/shipping/);
  });
});
