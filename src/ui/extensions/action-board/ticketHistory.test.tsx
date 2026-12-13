// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type LensRuntimeContract } from "@/runtime";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import type { ActionItemUpdate, BoardEvent } from "@/runtime/types/projects";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { ticketEvents } from "./ticketEvents";
import { TicketActivity } from "./TicketActivity";
import { TicketReview } from "./TicketReview";

afterEach(cleanup);

const item: ActionItem = { ...EMPTY_DRAFT, id: "i", createdAt: 1000, updatedAt: 2000 };
const update: ActionItemUpdate = {
  itemId: "i", id: "u1", author: "", createdAt: 2000, auto: true, kind: "status_change",
  body: "Status: todo -> done", findings: [], source: "auto",
};
const status: BoardEvent = {
  key: "i", id: "e", createdAt: 2, type: "item.status_changed",
  payload: { before: {status: "todo"}, after: {status: "done"} },
};
function runtime(api: Record<string, unknown>) {
  return { actionItems: { listUpdates: async () => ({ updates: [update] }), ...api } } as unknown as LensRuntimeContract;
}

it("merges legacy and board events without repeating mirrored changes or showing comments or raw payloads", () => {
  const events = ticketEvents("i", [update, {...update, itemId: "other", id: "foreign"}], [
    status,
    { ...status, id: "a", type: "item.assigned", payload: { after: {owner: "Bravo"} }, createdAt: 3 },
    { ...status, id: "r", type: "review.verdict", payload: {verdict: "HOLD", body: "Check inputs", stdout: "private"}, createdAt: 4 },
    { ...status, id: "c", type: "item.commented", payload: {body: "private"} },
    { ...status, id: "d", key: "other" },
  ]);
  expect(events.map(e => e.summary)).toEqual(["HOLD · Check inputs", "Assigned to Bravo", update.body]);
  expect(events[0]?.timestampMs).toBe(4000);
  expect(JSON.stringify(events)).not.toContain("private");
});

it("keeps activity read-only, filters by work kind, refreshes from the board lane", async () => {
  const listBoardEvents = vi.fn(async () => ({ events: [status] }));
  render(<LensRuntimeProvider runtime={runtime({ listBoardEvents })}>
    <TicketActivity item={item} tools={[{
      eventId: "test", timestampMs: 3000, kind: "test.run", agentId: "", summary: "Suite finished",
      exitCode: 0, testTotals: {passed: 5, failed: 0},
    }]} />
  </LensRuntimeProvider>);
  expect(await screen.findByText(update.body)).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"Tests"}));
  expect(screen.queryByText(update.body)).toBeNull();
  expect(screen.getByText("5 passed · 0 failed")).toBeTruthy();
  const before = listBoardEvents.mock.calls.length;
  fireEvent(window, new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT));
  await waitFor(() => expect(listBoardEvents.mock.calls.length).toBeGreaterThan(before));
});

it("projects each round's reviewer and verdict, newest first, without substituting the assignee", async () => {
  const listReviewRounds = vi.fn(async () => ({rounds: [
    { round: 1, roundRef: "a", reviewerId: "triage", pin: "abc123", verdict: "HOLD", body:"Missing test" },
    { round: 2, roundRef: "b", reviewerId: "runner", pin: "def456", verdict: "PASS", body:"Verified" },
  ]}));
  render(<LensRuntimeProvider runtime={runtime({ listReviewRounds })}>
    <TicketReview item={{...item, assignee:{type:"profile",id:"builder"}}} />
  </LensRuntimeProvider>);
  expect(await screen.findByText("Passed · Round 2")).toBeTruthy();
  expect(listReviewRounds).toHaveBeenCalledWith("i");
  expect(screen.getByText("runner")).toBeTruthy();
  expect(screen.getByText("HOLD · Round 1").closest("details")?.open).toBe(false);
  expect(screen.getByText("triage")).toBeTruthy();
  expect(screen.queryByText("builder")).toBeNull();
});
