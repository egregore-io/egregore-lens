// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type LensRuntimeContract } from "@/runtime";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { TicketLifecycle } from "./TicketLifecycle";

const store = vi.hoisted(() => ({
  readActionBoardItems: vi.fn(),
  readActionBoardReadStatus: () => ({ state: "current" }),
  refreshActionBoardItems: vi.fn(),
}));
vi.mock("./actionBoardStore", () => store);
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const item: ActionItem = {
  ...EMPTY_DRAFT, id: "target", createdAt: 1, updatedAt: 2, acceptance_criteria: "Pass QA",
  assignee: { type: "profile", id: "bravo" },
};
const conflict = { itemId: "other", ref: "T-15", title: "Active", agentId: "bravo" };
const busy = { ok: false, code: "ALREADY_IN_PROGRESS", conflict, message: "Already active" };
function setup(overrides: Partial<ActionItem> = {}) {
  const start = vi.fn().mockResolvedValue({ ok: true });
  const pause = vi.fn().mockResolvedValue({ ok: true });
  const runtime = { actionItems: { startBoardItem: start, pauseBoardItem: pause } } as unknown as LensRuntimeContract;
  const target = { ...item, ...overrides };
  store.readActionBoardItems.mockReturnValue([target]);
  render(<LensRuntimeProvider runtime={runtime}><TicketLifecycle item={target} /></LensRuntimeProvider>);
  return { start, pause };
}
const click = (name: string) => fireEvent.click(screen.getByRole("button", {name}));

it("only parks the confirmed active item and refreshes on success", async () => {
  const { start } = setup();
  start.mockResolvedValueOnce(busy);
  click("Start");
  await screen.findByText(/T-15.*Active/);
  expect(start).toHaveBeenCalledExactlyOnceWith({itemId: "target", agentId: "bravo"});
  click("Pause and start");
  await waitFor(() => expect(store.refreshActionBoardItems).toHaveBeenCalledTimes(1));
  expect(start).toHaveBeenLastCalledWith({itemId: "target", agentId: "bravo", parkCurrentItemId: "other"});
});

it("does not retry a stale switch and surfaces the refusal", async () => {
  const { start } = setup();
  start.mockResolvedValueOnce(busy).mockResolvedValueOnce({...busy, code:"STALE_CONFLICT", message:"Active ticket changed"});
  click("Start");
  fireEvent.click(await screen.findByText("Pause and start"));
  await screen.findByText("Active ticket changed");
  expect(screen.queryByText("Pause and start")).toBeNull();
  expect(start).toHaveBeenCalledTimes(2);
});

it("cancels a conflict without pausing or retrying", async () => {
  const { start, pause } = setup();
  start.mockResolvedValueOnce(busy);
  click("Start");
  fireEvent.click(await screen.findByText("Cancel"));
  expect(screen.queryByText("Pause and start")).toBeNull();
  expect(start).toHaveBeenCalledTimes(1);
  expect(pause).not.toHaveBeenCalled();
});

it("resumes approved UI work through Start", async () => {
  const { start } = setup({status: "paused", metadata: {ui_part:"UI"}, boardLinks:[{
    id:"mock", fromId:"target", toType:"document", kind:"documented_by", toRef:"mockup.html",
    toVersion:"v1", metadata:{docType:"mockup", approved:true}, state:"active", createdAt:1, updatedAt:1,
  }]});
  click("Resume");
  await waitFor(() => expect(store.refreshActionBoardItems).toHaveBeenCalledTimes(1));
  expect(start).toHaveBeenCalledExactlyOnceWith({itemId: "target", agentId: "bravo"});
});

it("does not confirm after reassignment", async () => {
  const { start } = setup();
  start.mockResolvedValueOnce(busy);
  click("Start");
  await screen.findByText("Pause and start");
  store.readActionBoardItems.mockReturnValue([{ ...item, assignee: { type:"profile", id:"eve" } }]);
  click("Pause and start");
  await screen.findByRole("alert");
  expect(start).toHaveBeenCalledTimes(1);
});

it.each([{acceptance_criteria:" "}, {metadata:{ui_part:"Both"}}, {assignee:{type:"user" as const, id:""}}])(
  "gates Start before dispatch: %j", (overrides) => {
    const { start } = setup(overrides);
    click("Start");
    expect(start).not.toHaveBeenCalled();
  },
);

it("allows Pause without a new mock-up and displays PM refusal", async () => {
  const { pause } = setup({status:"in_progress", metadata:{ui_part:"UI"}});
  pause.mockResolvedValueOnce({ok:false, code:"PM_ONLY", message:"PM only"});
  click("Pause");
  await screen.findByText("PM only");
  expect(pause).toHaveBeenCalledExactlyOnceWith({itemId: "target"});
});
