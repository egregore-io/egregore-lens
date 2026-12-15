// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TicketProjectAudit } from "./TicketProjectAudit";
import type { ActionItem } from "./actionBoardModel";

const state = vi.hoisted(() => ({
  visit: 1, list: vi.fn(), resolve: vi.fn(), project: vi.fn(), witness: vi.fn(),
}));
const board = { listBoardUnattributed: state.list, resolveBoardUnattributed: state.resolve };
vi.mock("./actionBoardStore", () => ({
  subscribeActionBoardItemReadWitness: () => () => {},
  readActionBoardItemReadWitness: state.witness,
}));
vi.mock("@/ui/extensions/host", () => ({
  PersonChip: ({ name }: { name: string }) => <span>{name}</span>,
  currentActionItemsDoor: () => board,
  currentActionItemsVisit: () => state.visit,
  getProject: state.project,
  captureBoardIntent: () => ({ visit: state.visit }),
  boardIntentCurrent: (intent: { visit: number }) => intent.visit === state.visit,
  dispatchBoardGesture: async (_intent: unknown, write: () => Promise<unknown>, opts: { writable(): string | null }) => {
    if (opts.writable()) throw new Error("Retired");
    return write();
  },
}));

const item = { id: "t", ref: "T-7", title: "Real ticket", egregoreProjectId: "p" } as ActionItem;
const snapshot = { visit: 1, items: [item, { ...item, id: "idea", idea: true, title: "Idea" },
  { ...item, id: "other", egregoreProjectId: "other", title: "Other ticket" }] };
const row = { id: "a", label: "Plan", kind: "document", pathOrRef: "/work/p/plan.md", seenAtMs: 100 };
beforeEach(() => {
  state.visit = 1;
  state.witness.mockReturnValue(snapshot);
  state.project.mockResolvedValue({ project: { id: "p" }, resources: [
    { kind:"repo", project_id:"p", path:"/work/p/" },
    { kind:"folder", role:"internal", project_id:"p", path:"/internal" },
    { kind:"folder", project_id:"other", path:"/other" },
  ] });
  state.list.mockResolvedValue({ items: [row, ...["/work/peer/file", "/work/p/../other", "/internal/doc", "/other/doc", "unscoped"]
    .map((pathOrRef, n) => ({ ...row, id: String(n), label: "Foreign", pathOrRef }))] });
  state.resolve.mockResolvedValue({ ok: true });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

function show() {
  const back = vi.fn();
  render(<TicketProjectAudit item={item} project="Atlas" onBack={back} />);
  return back;
}

it("shows only the project's post-grace paths and links only to its Board tickets", async () => {
  const back = show();
  await screen.findByText("Plan");
  expect(state.list).toHaveBeenCalledWith({ includeWithinGrace: false, limit: 500 });
  expect(screen.queryByText("Foreign")).toBeNull();
  fireEvent.click(screen.getByText("Link to ticket"));
  expect(screen.queryByText(/Other ticket|Idea/)).toBeNull();
  state.list.mockResolvedValue({ items: [] });
  fireEvent.click(screen.getByRole("button", { name: /T-7 Real ticket/ }));
  expect(await screen.findByText("Linked to T-7")).toBeTruthy();
  expect(state.resolve).toHaveBeenCalledWith({ id: "a", action: "link", itemId: "t" });
  fireEvent.click(screen.getByText("Back to ticket"));
  expect(back).toHaveBeenCalledOnce();
});

it("refuses a stale visit before dispatching", async () => {
  show();
  const dismiss = await screen.findByText("Dismiss");
  state.visit++;
  fireEvent.click(dismiss);
  expect(state.resolve).not.toHaveBeenCalled();
});

it("refreshes after a successful dismissal", async () => {
  show();
  const dismiss = await screen.findByText("Dismiss");
  state.list.mockResolvedValue({ items: [] });
  fireEvent.click(dismiss);
  await waitFor(() => expect(state.list).toHaveBeenCalledTimes(2));
  expect(state.resolve).toHaveBeenCalledWith({ id: "a", action: "dismiss" });
  expect(screen.queryByText("Plan")).toBeNull();
});

it("keeps the entry after a rejected write", async () => {
  state.resolve.mockResolvedValue({ ok: false, code: "NOT_FOUND" });
  show();
  fireEvent.click(await screen.findByText("Dismiss"));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByText("Plan")).toBeTruthy();
});

it("withholds the queue until an authoritative project witness exists", () => {
  state.witness.mockReturnValue(null);
  show();
  expect(state.list).not.toHaveBeenCalled();
  expect(screen.getByRole("status").textContent).toMatch(/unavailable/);
});
