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
  assignee: { type: "profile", id: "bot" },
};
const conflict = { itemId: "other", ref: "T-15", title: "Active", agentId: "bot" };
const busy = { ok: false, code: "ALREADY_IN_PROGRESS", conflict, message: "Already active" };
let view: ReturnType<typeof render>;
let runtime: LensRuntimeContract;
function setup(overrides: Partial<ActionItem> = {}) {
  const start = vi.fn().mockResolvedValue({ ok: true });
  const pause = vi.fn().mockResolvedValue({ ok: true });
  runtime = { actionItems: { startBoardItem: start, pauseBoardItem: pause } } as unknown as LensRuntimeContract;
  const target = { ...item, ...overrides };
  store.readActionBoardItems.mockReturnValue([target]);
  view = render(<LensRuntimeProvider runtime={runtime}><TicketLifecycle item={target} /></LensRuntimeProvider>);
  return { start, pause };
}
const click = (name: string) => fireEvent.click(screen.getByRole("button", {name}));

it("only parks the confirmed active item and refreshes on success", async () => {
  const { start } = setup();
  start.mockResolvedValueOnce(busy);
  click("Start");
  await screen.findByText(/T-15.*Active/);
  expect(start).toHaveBeenCalledExactlyOnceWith({itemId: "target", agentId: "bot"});
  click("Pause and start");
  await waitFor(() => expect(store.refreshActionBoardItems).toHaveBeenCalledTimes(1));
  expect(start).toHaveBeenLastCalledWith({itemId: "target", agentId: "bot", parkCurrentItemId: "other"});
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
  expect(start).toHaveBeenCalledExactlyOnceWith({itemId: "target", agentId: "bot"});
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

it("stays where it is while its ticket changes, is not left blocked, and starts the ticket as it is now", async () => {
  const { start } = setup();
  let answer: (value: object) => void = () => undefined;
  start.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  const now = (more: Partial<ActionItem>) => {
    const next = { ...item, ...more };
    store.readActionBoardItems.mockReturnValue([next]);
    view.rerender(<LensRuntimeProvider runtime={runtime}><TicketLifecycle item={next} /></LensRuntimeProvider>);
  };
  const button = () => screen.getByRole<HTMLButtonElement>("button", { name: "Start" });
  click("Start");
  expect(button().disabled).toBe(true);
  now({ updatedAt: 3 });
  expect(button().disabled).toBe(true);
  answer({ ok: false, message: "The board is closed" });
  await screen.findByText("The board is closed");
  expect(button().disabled).toBe(false);
  // The refusal was about the ticket as it was.
  now({ updatedAt: 4 });
  expect(screen.queryByText("The board is closed")).toBeNull();
  click("Start");
  await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(button().disabled).toBe(false));
});

it("a question that is open stays for a note, and goes when the ticket belongs to somebody else", async () => {
  const { start } = setup();
  start.mockResolvedValueOnce(busy);
  click("Start");
  await screen.findByText("Pause and start");
  const show = (next: ActionItem) => {
    store.readActionBoardItems.mockReturnValue([next]);
    view.rerender(<LensRuntimeProvider runtime={runtime}><TicketLifecycle item={next} /></LensRuntimeProvider>);
  };
  show({ ...item, updatedAt: 3 });
  click("Pause and start");
  await waitFor(() => expect(start).toHaveBeenLastCalledWith({ itemId: "target", agentId: "bot", parkCurrentItemId: "other" }));
  start.mockResolvedValueOnce(busy);
  await waitFor(() => click("Start"));
  await screen.findByText("Pause and start");
  show({ ...item, updatedAt: 4, assignee: { type: "profile", id: "eve" } });
  expect(screen.queryByText("Pause and start")).toBeNull();
  expect(start).toHaveBeenCalledTimes(3);
});
