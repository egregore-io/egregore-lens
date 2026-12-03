// Story 3 (C-103 to C-105, ruling 2): Group by Stories. Epic, story and
// ticket are one record with a kind; a story shows progress from its
// subtasks; a subtask never appears as a top-level row.
import { beforeEach, describe, expect, it } from "vitest";
import { __actionColumnsTest } from "./actionBoardColumns";
import { EMPTY_DRAFT, normalizeActionItem, type ActionItem } from "./actionBoardModel";
import { storyGroups, storyReviewProgress } from "./actionBoardListModel";

let serial = 0;
function ticket(status: string, patch: Partial<ActionItem> = {}): ActionItem {
  serial += 1;
  return {
    ...EMPTY_DRAFT, id: `t${serial}`, ref: `T-${serial}`, title: `Ticket ${serial}`, status,
    egregoreProjectId: "p1", createdAt: serial, updatedAt: serial, statusChangedAt: serial, metadata: {}, ...patch,
  };
}

beforeEach(() => {
  __actionColumnsTest.reset();
  serial = 0;
});

describe("the record's kind", () => {
  it("reads epic, story or ticket, and an older row as a ticket", () => {
    expect(normalizeActionItem({ id: "a", kind: "story" })?.kind).toBe("story");
    expect(normalizeActionItem({ id: "a", kind: "epic" })?.kind).toBe("epic");
    expect(normalizeActionItem({ id: "a" })?.kind).toBe("ticket");
    expect(normalizeActionItem({ id: "a", kind: "saga" })?.kind).toBe("ticket");
    expect(normalizeActionItem({ id: "a", idea: true })?.idea).toBe(true);
  });
});

describe("Group by Stories", () => {
  it("puts each subtask under its story only, and open loose tickets in Not in a story", () => {
    const story = ticket("in_progress", { kind: "story", title: "One window model" });
    const a = ticket("in_progress", { parent_id: story.id });
    const b = ticket("in_review", { parent_id: story.id });
    const c = ticket("done", { parent_id: story.id });
    const legacyParent = ticket("todo");
    const legacyChild = ticket("todo", { parent_id: legacyParent.id });
    const emptyStory = ticket("todo", { kind: "story", title: "Fresh story" });
    const loose = ticket("todo");
    const finished = ticket("done");
    const all = [story, a, b, c, legacyParent, legacyChild, emptyStory, loose, finished];
    const groups = storyGroups(all, all, false);
    const top = groups.flatMap((group) => group.kind === "loose" ? group.rows : group.story ? [group.story] : []);
    for (const subtask of [a, b, c, legacyChild]) expect(top).not.toContain(subtask);
    const byStory = new Map(groups.filter((group) => group.story).map((group) => [group.story!.id, group]));
    expect(byStory.get(story.id)!.rows.map((row) => row.id).sort()).toEqual([a.id, b.id, c.id].sort());
    // A ticket with subtasks is a story too, and a story with none yet still shows (to add them).
    expect(byStory.get(legacyParent.id)!.rows).toEqual([legacyChild]);
    expect(byStory.get(emptyStory.id)!.rows).toEqual([]);
    const notInStory = groups.at(-1)!;
    expect(notInStory.label).toBe("Not in a story");
    expect(notInStory.rows).toEqual([loose]);
  });

  it("shows progress from the subtasks: in review or done, of those not dropped", () => {
    const story = ticket("todo", { kind: "story" });
    const rows = [ticket("in_review", { parent_id: story.id }), ticket("done", { parent_id: story.id }),
      ticket("todo", { parent_id: story.id }), ticket("cancelled", { parent_id: story.id })];
    expect(storyReviewProgress(rows)).toEqual({ done: 2, total: 3 });
    expect(storyGroups([story, ...rows], [story, ...rows], false)[0]!.progress).toEqual({ done: 2, total: 3 });
    expect(storyReviewProgress([])).toBeNull();
  });

  it("while filtering, shows a story with only its kept subtasks", () => {
    const story = ticket("todo", { kind: "story" });
    const kept = ticket("todo", { parent_id: story.id, title: "match" });
    const other = ticket("todo", { parent_id: story.id });
    const unrelated = ticket("todo", { kind: "story" });
    const groups = storyGroups([kept], [story, kept, other, unrelated], true);
    expect(groups.filter((group) => group.story).map((group) => group.story!.id)).toEqual([story.id]);
    expect(groups[0]!.rows).toEqual([kept]);
  });

  it("leaves Ideas out", () => {
    const idea = ticket("todo", { idea: true });
    const ideaStory = ticket("todo", { idea: true, kind: "story" });
    const groups = storyGroups([idea, ideaStory], [idea, ideaStory], false);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows).toEqual([]);
  });
});
