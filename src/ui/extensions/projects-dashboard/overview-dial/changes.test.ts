import { expect, it } from "vitest";
import { changeDays, changesOf, changeWords, CHANGE_DAYS, dayStart, dayTitle, lastHours, type ChangeEntry } from "./changes";

const now = new Date(2030, 5, 14, 11, 30).getTime();
const at = (day: number, hour: number, minute = 0) => new Date(2030, 5, day, hour, minute).getTime();
let id = 0;
const entry = (kind: string, summary: string, created_at: number, ticket = "a"): ChangeEntry =>
  ({ id: `r${++id}`, kind, summary, created_at, actor: "Scout", ticket_id: ticket, ticket_ref: "T-1" });

it("reads both ways a move is written, and leaves out what is no news of a ticket", () => {
  const rows = changesOf([
    entry("ticket_created", "Created A long text", at(14, 9)),
    entry("status_change", "Status: todo -> in_review", at(14, 10)),
    entry("status_change", "Todo → In Progress", at(13, 10)),
    entry("status_change", "Status: todo -> blocked", at(12, 10)),
    entry("status_change", "Status: in_progress -> todo", at(12, 11)),
    entry("status_change", "Status: in_progress -> paused", at(12, 12)),
    entry("note", "Still at it", at(12, 13)),
  ], "p");
  expect(rows.map(row => row.kind)).toEqual(["review", "new", "started", "blocked"]);
  expect(rows[1].title).toBe("A long text");
});

it("counts a closing once, also when its move and its closing time are both recorded", () => {
  const rows = changesOf([
    entry("ticket_closed", "Closed A", at(14, 9) + 300), entry("status_change", "Status: in_review -> done", at(14, 9)),
    entry("ticket_closed", "Closed B", at(14, 8), "b"),
  ], "p");
  expect(rows.map(row => [row.kind, row.ticketId])).toEqual([["closed", "a"], ["closed", "b"]]);
});

it("sorts them into two weeks by the person's own days, and says which days are not known", () => {
  const rows = changesOf([entry("ticket_created", "Created A", at(14, 0)), entry("ticket_created", "Created B", at(13, 23, 59)), entry("ticket_created", "Created C", at(1, 5))], "p");
  const days = changeDays(rows, now, at(3, 0));
  expect(days).toHaveLength(CHANGE_DAYS);
  expect(days[CHANGE_DAYS - 1].hours[0]).toBe(1);
  expect(days[CHANGE_DAYS - 2].hours[23]).toBe(1);
  expect(days.map(day => day.known).indexOf(true)).toBe(2);
  expect(days.reduce((sum, day) => sum + day.rows.length, 0)).toBe(3);
});

it("puts the current hour last", () => {
  const rows = changesOf([entry("ticket_created", "Created A", at(14, 11, 5)), entry("ticket_created", "Created B", at(14, 10, 59)), entry("ticket_created", "Created C", at(13, 11, 59))], "p");
  const hours = lastHours(rows, now);
  expect([hours[23], hours[22], hours.reduce((a, b) => a + b, 0)]).toEqual([1, 1, 2]);
});

it("reads a move by the stage's name as well as by its id", () => {
  const rows = changesOf([entry("status_change", "Moved to Done", 4, "a"), entry("status_change", "Status: In Progress → In Review", 3), entry("status_change", "Moved to Nowhere", 2)], "p");
  expect(rows.map(row => row.kind).sort()).toEqual(["closed", "review"]);
});

it("says it in words", () => {
  expect(changeWords([])).toBe("Nothing happened.");
  const rows = changesOf([entry("ticket_created", "Created A", 1), entry("status_change", "Status: a -> in_review", 2), entry("status_change", "Status: a -> in_progress", 3)], "p");
  expect(changeWords(rows)).toBe("1 new, 1 went to review and 1 started.");
  expect([dayTitle(dayStart(now), now), dayTitle(dayStart(now, 1), now), dayTitle(at(3, 0), now)]).toEqual(["Today", "Yesterday", "Monday the 3rd"]);
});
