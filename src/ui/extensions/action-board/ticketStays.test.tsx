// @vitest-environment jsdom
// An open ticket stays as it is while news of it comes in: what is open or half written, and each part read once.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { EMPTY_DRAFT } from "./actionBoardModel";
import { refreshActionBoardItems } from "./actionBoardStore";
import { ActionBoardTicketDetail } from "./ActionBoardSurface";

const backend = createFakeActionItemsBackend();
const pier = { ...EMPTY_DRAFT, id: "pier", ref: "T-12", title: "Mend the pier", description: "Loose planks", priority: "high" as const,
  assignee: { type: "profile" as const, id: "Marlow" }, egregoreProjectId: "harbour", createdAt: 1, updatedAt: 1 };
const crane = { ...pier, id: "crane", ref: "T-31", title: "Oil the crane", description: "It squeaks", priority: "low" as const, assignee: { type: "profile" as const, id: "Juniper" } };
const reads: Record<string, ReturnType<typeof vi.fn>> = {};

async function ready() {
  backend.table.set(pier.id, pier);
  backend.table.set(crane.id, crane);
  const rows = (name: string, answer: object) => (reads[name] = vi.fn(async () => { await Promise.resolve(); return answer; }));
  const runtime = createTestRuntime({ comments: domainCommentsRuntime(), actionItems: {
    ...domainActionItemsRuntime(),
    listAssociations: rows("associations", { item_id: pier.id, documents: [], links: [], blocked: false, blocked_by_refs: [] }),
    listBoardLinks: rows("links", { links: [] }), listReviewRounds: rows("rounds", { rounds: [] }), listBoardEvents: rows("events", { events: [] }),
    listBoardActivity: rows("activity", { events: [] }), listUpdates: rows("updates", { updates: [] }),
  } as never });
  const detail = { project: { id: "harbour", name: "Harbour", metadata: {} }, runtime_links: [], resources: [], sessions: [] };
  runtime.projects = { ...runtime.projects, get: rows("project", detail), getManager: rows("manager", { project_id: "harbour", status: "unset" }) } as never;
  installLensRuntime(runtime);
  await act(async () => { await refreshActionBoardItems(); });
}
const news = (change: object) => act(async () => {
  backend.table.set(pier.id, { ...backend.table.get(pier.id)!, ...change });
  await refreshActionBoardItems({ full: true });
});
const press = (name: RegExp) => fireEvent.pointerDown(screen.getByRole("button", { name }), { button: 0, ctrlKey: false, pointerType: "mouse" });
const settled = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  document.documentElement.dataset.lensTheme = "obsidian-deco";
});
afterEach(async () => {
  cleanup();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  delete window.lensElectron;
  delete document.documentElement.dataset.lensTheme;
});

it("keeps an open menu and a half written comment when the ticket changes, and shows the new values", async () => {
  await ready();
  render(<ActionBoardTicketDetail taskId={pier.id} onClose={() => undefined} />);
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "New comment" });
  fireEvent.change(box, { target: { value: "Use oa" } });
  press(/^Change priority/);
  const menu = await screen.findByRole("menu");
  await news({ updatedAt: 5, dueDate: "2030-02-01" });
  expect(screen.getByRole("menu")).toBe(menu);
  await news({ updatedAt: 6, priority: "urgent" });
  expect(screen.getByRole("menu")).toBe(menu);
  expect(document.querySelector(".ticket-standing")!.textContent).toContain("Urgent");
  expect(document.querySelector(".ticket-standing")!.textContent).toContain("Due");
  await act(async () => { fireEvent.click(within(menu).getByRole("menuitem", { name: "Low" })); });
  expect(backend.state.calls.filter(({ command }) => command === "board.item_update").at(-1)!.args).toMatchObject({ patch: { priority: "low" } });
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "New comment", hidden: true }).value).toBe("Use oa");
});

it("builds the ticket once, from its own values", async () => {
  await ready();
  const gone: string[] = [];
  const watch = new MutationObserver((list) => list.forEach(({ removedNodes }) => removedNodes.forEach((node) => gone.push(node.textContent ?? ""))));
  watch.observe(document.body, { childList: true, subtree: true });
  render(<ActionBoardTicketDetail taskId={pier.id} onClose={() => undefined} />);
  await settled();
  watch.disconnect();
  expect(gone.filter((text) => /Nobody|Say what it is about|Medium/.test(text))).toEqual([]);
  expect(document.querySelector(".ticket-standing")!.textContent).toMatch(/Marlow.*High/);
});

it("reads each part once when it opens, and nothing again for news of another ticket", async () => {
  await ready();
  const asked = () => ({ ...Object.fromEntries(Object.entries(reads).map(([name, read]) => [name, read.mock.calls.length])),
    board: backend.state.calls.filter(({ command }) => /changes_since|items_list$|action_items_list/.test(command)).length });
  const before = asked().board;
  render(<ActionBoardTicketDetail taskId={pier.id} onClose={() => undefined} />);
  await settled();
  const once = { associations: 1, links: 1, rounds: 1, events: 1, activity: 1, updates: 1, project: 1, manager: 1 };
  expect({ ...asked(), board: asked().board - before }).toEqual({ ...once, board: 1 });
  await act(async () => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "item", id: crane.id, updated: true } })); });
  await settled();
  expect(asked()).toMatchObject(once);
  await act(async () => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "update", id: pier.id } })); });
  await settled();
  expect(asked()).toMatchObject({ associations: 2, links: 2, rounds: 2, events: 2, activity: 2, updates: 2 });
});

it("two tickets one after the other never mix", async () => {
  await ready();
  const view = render(<ActionBoardTicketDetail taskId={pier.id} onClose={() => undefined} />);
  fireEvent.change(await screen.findByRole("textbox", { name: "New comment" }), { target: { value: "For the pier" } });
  const gone: string[] = [];
  view.rerender(<ActionBoardTicketDetail taskId={crane.id} onClose={() => undefined} />);
  gone.push(document.body.textContent ?? "");
  await settled();
  gone.push(document.body.textContent ?? "");
  for (const text of gone) expect(text).not.toMatch(/Marlow|Loose planks|Nobody|High/);
  expect(document.querySelector(".ticket-standing")!.textContent).toMatch(/Juniper.*Low/);
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "New comment" }).value).toBe("");
  view.rerender(<ActionBoardTicketDetail taskId={pier.id} onClose={() => undefined} />);
  await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "New comment" }).value).toBe("For the pier"));
});
