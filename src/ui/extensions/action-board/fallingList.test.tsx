// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const update = vi.fn();
vi.mock("./actionBoardStore", async (original) => ({ ...await original<typeof import("./actionBoardStore")>(), gestureVisit: () => undefined, updateActionBoardItem: (...args: unknown[]) => update(...args) }));

import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import { ActionBoardList } from "./ActionBoardList";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { countActionBoardItems } from "./ActionBoardRail";
import { plainUpdate } from "./actionBoardListModel";
import { said, wordOf } from "@/lib/boardWord";
import { ticketDue } from "./ticketDue";
import { TicketReviewerMenu } from "./TicketStanding";

const NOW = Date.now();
let serial = 0;
function ticket(status: string, patch: Partial<ActionItem> = {}): ActionItem {
  serial += 1;
  return { ...EMPTY_DRAFT, id: `t${serial}`, ref: `T-${serial}`, title: `Ticket ${serial}`, status, egregoreProjectId: "p1",
    createdAt: NOW, updatedAt: NOW - serial, statusChangedAt: NOW, ...patch };
}
const mine = { id: "you", type: "profile" } as ActionItem["assignee"], theirs = { id: "a1", type: "profile" } as ActionItem["assignee"];
const asked = (reviewerId: string | null) => ({ roundRef: "r1", round: 1, reviewerId });
const list = (items: ActionItem[], cap?: number) => render(
  <ActionBoardList falling items={items} scope="p1" openId={null} rowCap={cap} onOpen={vi.fn()} onMove={vi.fn()} />);
const heads = () => [...document.querySelectorAll(".board-fall-head > button")].map(head => head.textContent);

beforeEach(() => {
  serial = 0;
  update.mockReset();
  __actionColumnsTest.reset();
  __actionColumnsTest.publish(builtInColumns("p1"));
  window.localStorage.clear();
});
afterEach(async () => { cleanup(); await act(async () => undefined); });

it("falls from what waits for the person to what has not begun, and claims no review nobody asked them for", () => {
  list([
    ticket("backlog"), ticket("todo"), ticket("in_progress"), ticket("blocked"),
    ticket("in_review", { assignee: theirs }),
    ticket("in_review", { assignee: theirs, activeReview: asked("a2") }),
    ticket("in_review", { assignee: theirs, activeReview: asked("you") }),
    ticket("in_review", { assignee: mine }),
    ticket("in_review", { assignee: mine, activeReview: asked("a2") }),
    ticket("oversight_ready", { assignee: theirs, activeReview: asked("a2") }),
  ]);
  expect(heads()).toEqual(["3wait for your yes", "3In review", "1Blocked", "1In progress", "1To do", "1Backlog"]);
  expect(screen.getAllByRole("button", { name: /^Yes, close/ })).toHaveLength(3);
  expect(screen.queryByText("Nothing waits for you")).toBeNull();
});

it("does not say that nothing waits while a ticket at work is with the person", () => {
  list([ticket("in_progress", { assignee: mine })]);
  expect(screen.queryByText("Nothing waits for you")).toBeNull();
  expect(screen.getByText("You")).toBeTruthy();
});

it("says quietly that nothing waits, and shows a long stage in full on request", () => {
  list(Array.from({ length: 7 }, () => ticket("in_review", { assignee: theirs })), 5);
  expect(screen.getByText("Nothing waits for you")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: /^Open T-/ })).toHaveLength(5);
  fireEvent.click(screen.getByRole("button", { name: "2 more" }));
  expect(screen.getAllByRole("button", { name: /^Open T-/ })).toHaveLength(7);
  fireEvent.click(screen.getByRole("button", { name: "Fewer" }));
  expect(screen.getAllByRole("button", { name: /^Open T-/ })).toHaveLength(5);
});

it("Yes closes each ticket it is pressed on, and a refusal stays in its own row", async () => {
  update.mockImplementation(async (id: string) => { if (id === "t2") throw new Error("Its tests have not passed."); return ticket("done", { id }); });
  list([ticket("in_review", { assignee: mine }), ticket("in_review", { assignee: mine })]);
  for (const button of screen.getAllByRole("button", { name: /^Yes, close/ })) fireEvent.click(button);
  const refused = await screen.findByRole("alert");
  expect(refused.textContent).toBe("Its tests have not passed.");
  expect(refused.closest("[data-ticket]")?.getAttribute("data-ticket")).toBe("t2");
  expect(update.mock.calls.map(([id, patch]) => [id, patch.status])).toEqual([["t1", "done"], ["t2", "done"]]);
});

it("Not yet asks what is missing and sends the ticket back to work with those words", async () => {
  update.mockImplementation(async (id: string) => ticket("in_progress", { id }));
  list([ticket("in_review", { assignee: mine })]);
  fireEvent.click(screen.getByRole("button", { name: /^Not yet/ }));
  const form = screen.getByRole("form", { name: "What is missing in T-1" });
  expect(update).not.toHaveBeenCalled();
  expect((within(form).getByRole("button", { name: "Send back" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(within(form).getByRole("textbox"), { target: { value: "The phone view" } });
  fireEvent.submit(form);
  await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
  const [id, patch, , options] = update.mock.calls[0];
  expect([id, patch.status, patch.completedAt, options.updateNote]).toEqual(["t1", "in_progress", null, "The phone view"]);
});

it("a ticket says when it is due, and that the day has passed only while it is open", () => {
  const noon = new Date("2026-12-26T12:00").getTime();
  const on = (dueDate: string, status = "todo") => ticketDue(ticket(status, { dueDate }), noon);
  expect(on("")).toBeNull();
  expect([on("2026-12-26")?.late, on("2026-12-25")?.late, on("2026-12-25", "done")?.late]).toEqual([false, true, false]);
});

it("shows the last update only when it begins in plain words", () => {
  const said = (body: string) => plainUpdate({ latestUpdate: { id: "u", kind: "note", body, author: "a", createdAt: NOW, auto: false } as unknown as ActionItem["latestUpdate"] });
  expect(said("In your Lens. Say yes or no.")).toBe("In your Lens. Say yes or no.");
  expect(said("Works on Linux/Windows and/or the phone")).not.toBeNull();
  for (const body of ["Checked at bd51b2c4c: it still applies.", "See src/threads/store.ts first", "useShelf.ts is done", "Log: /home/me/x"]) expect(said(body)).toBeNull();
});

it("the rail counts what the list it opens shows, subtasks too", () => {
  const items = [ticket("in_review", { id: "s" }), ticket("in_review", { parent_id: "s" }), ticket("todo", { assignee: theirs }), ticket("done"), ticket("cancelled")];
  expect(countActionBoardItems(items, true)).toMatchObject({ all: 3, review: 2, done: 1, staging: 2 });
  expect(countActionBoardItems(items)).toMatchObject({ review: 1 });
});

it("a ticket in review says who is asked, and asks somebody else", async () => {
  const onAsk = vi.fn();
  const item = ticket("in_review", { assignee: theirs });
  const menu = (now: ActionItem, name: string) => <TicketReviewerMenu item={now} name={name} candidates={[{ id: "a1", label: "Maker" }, { id: "a2", label: "Reader" }]} onAsk={onAsk} />;
  const page = render(menu(item, ""));
  fireEvent.keyDown(screen.getByRole("button", { name: "Change who reviews it: nobody is asked yet" }), { key: "Enter" });
  expect((await screen.findAllByRole("menuitem")).map(choice => choice.textContent)).toEqual(["You", "Reader"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "You" }));
  expect(onAsk).toHaveBeenLastCalledWith("you");
  page.rerender(menu({ ...item, activeReview: asked("you") }, "You"));
  expect(screen.getByRole("button", { name: "Change who reviews it: You" })).toBeTruthy();
});

it("calls it a ticket only inside a project", () => {
  expect([wordOf("p1"), wordOf(""), wordOf(null)]).toEqual(["ticket", "task", "task"]);
  expect([said("p1", "Tickets: 1 ticket"), said(null, "Tickets: 1 ticket")]).toEqual(["Tickets: 1 ticket", "Tasks: 1 task"]);
  const page = render(<ActionBoardList items={[]} scope={null} openId={null} onOpen={vi.fn()} />);
  expect(screen.getByText("No tasks.")).toBeTruthy();
  page.rerender(<ActionBoardList items={[]} scope="p1" openId={null} onOpen={vi.fn()} />);
  expect(screen.getByText("No tickets.")).toBeTruthy();
});
