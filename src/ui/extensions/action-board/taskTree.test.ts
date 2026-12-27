// The task tree an open task draws (C37 stories and subtasks, read as
// associations): children at any depth, the path back to the root, and no
// loop when stored parents form a cycle.
import { describe, expect, it } from "vitest";
import { EMPTY_DRAFT, criteriaLines, storyCards, taskChildren, taskPath, taskType, type ActionItem } from "./actionBoardModel";

const ticket = (id: string, patch: Partial<ActionItem> = {}): ActionItem =>
  ({ ...EMPTY_DRAFT, id, title: id, egregoreProjectId: "p1", createdAt: 1, updatedAt: 1, ...patch }) as ActionItem;

describe("task tree", () => {
  const all = [
    ticket("s"), ticket("c1", { parent_id: "s", status: "backlog" }), ticket("c2", { parent_id: "s", status: "in_progress" }),
    ticket("c3", { parent_id: "s", status: "done" }), ticket("g1", { parent_id: "c1" }), ticket("h1", { parent_id: "g1" }),
  ];

  it("lists an item's children at any depth, work in hand first and finished last", () => {
    expect(taskChildren(all, "s").map((item) => item.id)).toEqual(["c2", "c1", "c3"]);
    expect(taskChildren(all, "c1").map((item) => item.id)).toEqual(["g1"]);
    expect(taskChildren(all, "g1").map((item) => item.id)).toEqual(["h1"]);
    expect(taskChildren(all, "h1")).toEqual([]);
  });

  it("shows one card per tree, its top, however deep the matched item sits", () => {
    expect(storyCards(all).cards.map((item) => item.id)).toEqual(["s"]);
    const deep = storyCards([all[5]], all);
    expect(deep.cards.map((item) => item.id)).toEqual(["s"]);
    expect([...deep.revealed]).toEqual(["s"]);
  });

  it("gives the path from the root down to the parent", () => {
    expect(taskPath(all, all[5]).map((item) => item.id)).toEqual(["s", "c1", "g1"]);
    expect(taskPath(all, all[0])).toEqual([]);
  });

  it("never loops on a cycle: an ancestor is not listed as a child, and the path stops", () => {
    const loop = [ticket("x", { parent_id: "z" }), ticket("y", { parent_id: "x" }), ticket("z", { parent_id: "y" }), ticket("self", { parent_id: "self" })];
    expect(taskChildren(loop, "x", new Set()).map((item) => item.id)).toEqual(["y"]);
    expect(taskChildren(loop, "z", new Set(["x", "y"]))).toEqual([]);
    expect(taskChildren(loop, "self")).toEqual([]);
    expect(taskPath(loop, loop[0]).map((item) => item.id)).toEqual(["y", "z"]);
    expect(taskPath(loop, loop[3])).toEqual([]);
  });

  it("reads the type from a type: label and the criteria from the card's own field", () => {
    expect(taskType(ticket("a", { labels: ["nexus", "type:bug"] }))).toBe("bug");
    expect(taskType(ticket("a", { labels: ["nexus"] }))).toBe("issue");
    expect(taskType(ticket("a", { labels: ["type:chore"] }))).toBe("chore");
    expect(taskType(ticket("a", { labels: ["type:bug"], metadata: { ticketType: "research" } }))).toBe("research");
    expect(taskType(ticket("a", { metadata: { workShape: "general" } }))).toBe("general");
    expect(criteriaLines("- [x] Writes first\n- [ ] Never stalls\n\n* plain\n2. numbered\nbare")).toEqual([
      { text: "Writes first", done: true }, { text: "Never stalls", done: false },
      { text: "plain", done: false }, { text: "numbered", done: false }, { text: "bare", done: false },
    ]);
    expect(criteriaLines("  \n")).toEqual([]);
  });
});
