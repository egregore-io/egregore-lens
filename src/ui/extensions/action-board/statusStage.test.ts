// C37: a ring or dot draws the column's KIND (board successor 2, Bravo
// 2026-11-24): a built-in id keeps its own stage only while its column still
// has the built-in's kind.
import { beforeEach, expect, it } from "vitest";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import { statusStage } from "./ActionBoardShared";
import { normalizeActionItem } from "./actionBoardModel";
import { knownItemKind } from "@/stores/actionColumns/actionColumns";

it("review: a local missing status uses the project's fallback, not a re-kinded todo", () => {
  const base = builtInColumns("p1");
  __actionColumnsTest.publish({ ...base, fallback_id: "backlog", columns: base.columns.map(c =>
    c.id === "todo" ? { ...c, kind: "done" } : c.id === "backlog" ? { ...c, kind: "not_started" } : c) });
  const item = normalizeActionItem({id:"a1", title:"Missing", egregoreProjectId:"p1"})!;
  expect(knownItemKind(item)).toBe("not_started");
});

beforeEach(() => __actionColumnsTest.reset());

it("a done column re-kinded review draws the review stage, never the done check", () => {
  const base = builtInColumns("p1");
  __actionColumnsTest.publish({ ...base, columns: base.columns.map((column) => (column.id === "done" ? { ...column, kind: "review" as const } : column)) });
  expect(statusStage("done", "p1")).toBe("in_review");
});

it("an unchanged built-in column keeps its own stage (positive control)", () => {
  __actionColumnsTest.publish(builtInColumns("p1"));
  expect(statusStage("done", "p1")).toBe("done");
  expect(statusStage("backlog", "p1")).toBe("backlog");
});
