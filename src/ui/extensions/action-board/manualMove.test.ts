import { it, expect } from "vitest";
import { canPlan, checkMove } from "./manualMove";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";

it("allows planning in both directions, never workflow transitions", () => {
  expect(canPlan("todo", "backlog")).toBe(true);
  expect(canPlan("backlog", "todo")).toBe(true);
  for (const status of ["in_progress","in_review","paused","blocked","ready","done","cancelled"]) {
    expect(canPlan("todo", status)).toBe(false);
    expect(canPlan(status, "backlog")).toBe(false);
  }
});

it("does not move a parent independently of its subtasks", () => {
  const task = { ...EMPTY_DRAFT, id: "one", status: "todo" } as ActionItem;
  expect(() => checkMove(task, "backlog", [{...task,id:"child",parent_id:task.id}])).toThrow(/subtasks/);
});
