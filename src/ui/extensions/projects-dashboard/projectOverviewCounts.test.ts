import { expect, it } from "vitest";
import { projectOverviewTicketCounts } from "./projectOverviewCounts";

const ticket = (id: string, status: string, parent_id?: string, blocked = false, egregoreProjectId = "p") =>
  ({ id, status, parent_id, blocked, egregoreProjectId });

it("counts stories and independent tickets in this project's blocked and review totals", () => {
  expect(projectOverviewTicketCounts("p", [
    ticket("story", "in_review"), ticket("child", "in_review", "story"),
    ticket("standalone", "blocked", undefined, true), ticket("legacy", "in_review", "absent", true),
    ticket("closed", "done", undefined, true), ticket("away", "in_review", undefined, false, "q"),
  ])).toEqual({ review: 2, blocked: 2, partial: false });
});

it("marks both counts incomplete until this project's custom status is known", () => {
  expect(projectOverviewTicketCounts("p", [ticket("one", "custom-column")]))
    .toEqual({ review: 0, blocked: 0, partial: true });
});
