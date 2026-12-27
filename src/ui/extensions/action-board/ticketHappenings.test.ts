import { expect, it } from "vitest";
import type { ActionItemUpdate, BoardActivityEvent, BoardEvent, BoardReviewRound } from "@/runtime/types/projects";
import { dayWord, happenedMatches, sentBack, ticketHappenings, workWords } from "./ticketHappenings";

const at = (minute: number) => new Date(2026, 5, 10, 12, minute).getTime();
const update = (id: string, kind: ActionItemUpdate["kind"], minute: number, more: Partial<ActionItemUpdate> = {}): ActionItemUpdate =>
  ({ id, itemId: "a", kind, body: `${kind} text`, findings: [], author: "worker", source: "cli", auto: false, createdAt: at(minute), ...more });
const event = (id: string, type: string, minute: number, payload: Record<string, unknown> = {}): BoardEvent =>
  ({ id, type, key: "a", payload: { actor: "worker", ...payload }, createdAt: at(minute) / 1000 });
const tool = (id: string, kind: string, minute: number, more: Partial<BoardActivityEvent> = {}): BoardActivityEvent =>
  ({ eventId: id, kind, timestampMs: at(minute), agentId: "worker", summary: id, ...more });
const round = (n: number, verdict: string | null, minute: number): BoardReviewRound => ({
  linkId: `l${n}`, roundRef: `r${n}`, round: n, reviewerId: "checker", verdict, pin: null, receipt: null, repro: "/tmp/see.md",
  state: "active", body: `round ${n}`, createdAt: at(minute) / 1000, updatedAt: at(minute) / 1000,
});

it("tells notes, reviews, work and changes apart, oldest first", () => {
  const rows = ticketHappenings("a", [update("n", "note", 3), update("s", "status_change", 1, { auto: true, body: "Todo → In Progress" })],
    [event("v", "review.verdict", 5, { verdict: "PASS", roundRef: "r1", body: "fine" })], [round(1, "PASS", 5)], [tool("b1", "build.run", 4)]);
  expect(rows.map((row) => row.kind)).toEqual(["line", "note", "work", "review"]);
  expect(rows.filter((row) => happenedMatches(row, "work")).map((row) => row.kind)).toEqual(["note", "work"]);
  expect(rows.filter((row) => happenedMatches(row, "changes"))).toHaveLength(1);
});

it("says a verdict once, with its round and how to see it", () => {
  const rows = ticketHappenings("a", [], [event("v", "review.verdict", 5, { verdict: "HOLD", roundRef: "r2" })], [round(1, "PASS", 2), round(2, "HOLD", 5), round(3, null, 6)]);
  expect(rows).toHaveLength(2);
  expect(rows[1]).toMatchObject({ kind: "review", passed: false, round: 2, who: "checker", text: "round 2", repro: "/tmp/see.md" });
});

it("joins work of one kind that nothing came between", () => {
  const rows = ticketHappenings("a", [update("n", "note", 3)], [], [],
    [tool("b1", "build.run", 1, { exitCode: 0 }), tool("b2", "build.run", 2, { exitCode: 0 }), tool("b3", "build.run", 4, { exitCode: 1 })]);
  expect(rows.map((row) => row.kind === "work" ? row.rows.length : row.kind)).toEqual([2, "note", 1]);
});

it("says how builds went only when every one says so", () => {
  const build = (exitCode?: number) => tool("b", "build.run", 1, exitCode === undefined ? {} : { exitCode });
  expect(workWords("Builds", [build(0), build(0)])).toBe("2 builds, both passed");
  expect(workWords("Builds", [build(0), build(0), build(0)])).toBe("3 builds, all passed");
  expect(workWords("Builds", [build(0), build(1)])).toBe("2 builds, 1 failed");
  expect(workWords("Builds", [build(1), build(1)])).toBe("2 builds, both failed");
  expect(workWords("Builds", [build(1)])).toBe("1 build, failed");
  expect(workWords("Builds", [build(0), build()])).toBe("2 builds");
  expect(workWords("Edits", [build(0)])).toBe("1 change to a file");
});

it("knows when a ticket was sent back, until it goes to review again or passes", () => {
  const back = [update("h", "held", 1)];
  expect(sentBack(ticketHappenings("a", back, [], []))?.text).toBe("held text");
  expect(sentBack(ticketHappenings("a", [...back, update("n", "note", 2)], [], []))).not.toBeNull();
  expect(sentBack(ticketHappenings("a", [...back, update("r", "sent_to_review", 2)], [], []))).toBeNull();
  expect(sentBack(ticketHappenings("a", [...back, update("p", "passed", 2)], [], []))).toBeNull();
});

it("names the day", () => {
  expect(dayWord(at(1), at(30))).toBe("Today");
  expect(dayWord(at(1) - 24 * 3_600_000, at(30))).toBe("Yesterday");
  expect(dayWord(new Date(2025, 11, 3).getTime(), at(30))).toContain("2025");
});
