// @vitest-environment jsdom
// The ticket in two halves, over the real store and comments. Only Obsidian Deco has it.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { appendComment, openCommentThread } from "@/runtime/implementations/tauriDomains";
import type { LensActionItemsRuntime } from "@/runtime/LensRuntimeContract";
import {
  createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { wearShipped } from "@/ui/theme-views/wearForTests";
import { beginMovement } from "@/ui/workbench/routing/panelDragSignals";
import { EMPTY_DRAFT } from "./actionBoardModel";
import { refreshActionBoardItems } from "./actionBoardStore";
import { ActionBoardTicketDetail } from "./ActionBoardSurface";

const backend = createFakeActionItemsBackend();
const pier = { ...EMPTY_DRAFT, id: "pier", ref: "T-12", title: "Mend the pier", description: "Loose planks", createdAt: 1, updatedAt: 1 };
const crane = { ...pier, id: "crane", ref: "T-31", title: "Oil the crane" };
let links: Record<string, unknown>[];

const link = (id: string, kind: string) => ({
  id, kind, item_id: pier.id, target_item_id: crane.id, target_ref: crane.ref, target_title: crane.title, target_status_kind: "active", created_at: 1,
});

async function show(more: Partial<LensActionItemsRuntime> = {}, item: object = pier, projects: object = {}) {
  backend.table.set(pier.id, item as typeof pier);
  const runtime = createTestRuntime({ comments: domainCommentsRuntime(), actionItems: {
    ...domainActionItemsRuntime(),
    listAssociations: async () => ({ item_id: pier.id, documents: [], links, blocked: false, blocked_by_refs: [] }) as never,
    ...more,
  } });
  runtime.projects = { ...runtime.projects, ...projects };
  installLensRuntime(runtime);
  await act(async () => { await refreshActionBoardItems(); });
  render(<ActionBoardTicketDetail taskId={pier.id} onClose={() => undefined} />);
  await screen.findByRole("heading", { name: (item as typeof pier).title });
}

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
/** Radix opens its menus on the pointer, not on the click. */
const openMenu = (name: string | RegExp) => {
  const trigger = screen.getByRole("button", { name });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
  return screen.findByRole("menu");
};
const choose = async (menu: HTMLElement, name: string | RegExp) => {
  await act(async () => { fireEvent.click(within(menu).getByRole("menuitem", { name })); });
};
const section = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) });
const sent = (command: string) => backend.state.calls.filter((call) => call.command === command);

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  backend.table.set(crane.id, crane);
  links = [];
  document.documentElement.dataset.lensLayout = "quiet";
});

afterEach(async () => {
  cleanup();
  await wearShipped(null);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  delete window.lensElectron;
  delete document.documentElement.dataset.lensLayout;
});

it("only Obsidian Deco has it", async () => {
  delete document.documentElement.dataset.lensLayout;
  await show();
  expect(document.querySelector("[data-ticket-halves]")).toBeNull();
  expect(screen.getByRole("button", { name: "Brief" })).toBeTruthy();
  await act(async () => { document.documentElement.dataset.lensLayout = "quiet"; });
  await waitFor(() => expect(document.querySelector("[data-ticket-halves]")).not.toBeNull());
  expect(screen.queryByRole("button", { name: "Brief" })).toBeNull();
});

it("opens on the updates when nobody has said anything, and on the comments when somebody has", async () => {
  const updates = async () => ({ updates: [{ id: "u", itemId: pier.id, kind: "note", body: "Two planks done", findings: [], author: "worker", source: "cli", auto: false, createdAt: Date.now() }] });
  await show({ listUpdates: updates as never });
  await waitFor(() => expect(section("Updates").getAttribute("aria-pressed")).toBe("true"));
  expect(await screen.findByText("Two planks done")).toBeTruthy();
  cleanup();
  const thread = await openCommentThread({ kind: "task", v: 1, taskId: pier.id });
  await appendComment(thread.id, { kind: "note", body: "Use oak" });
  await show({ listUpdates: updates as never });
  await waitFor(() => expect(section("Comments").textContent).toBe("Comments1"));
  expect(section("Comments").getAttribute("aria-pressed")).toBe("true");
  // What is said and what happened never stand in one list.
  expect(screen.queryByText("Two planks done")).toBeNull();
  press(/^Updates/);
  expect(within(screen.getByRole("region", { name: "Updates" })).queryByText("Use oak")).toBeNull();
});

it("shows neither part before it knows which one, and never jumps from one to the other", async () => {
  let answer: (value: unknown) => void = () => undefined;
  const wait = new Promise((resolve) => { answer = resolve; });
  await show({ listUpdates: (() => wait) as never });
  const pressed = () => ["Comments", "Updates"].filter((name) => section(name).getAttribute("aria-pressed") === "true");
  // The title is there while the rest is still read.
  expect(await screen.findByRole("status", { name: "Loading what happened" })).toBeTruthy();
  expect(pressed()).toEqual([]);
  const seen = new Set<string>();
  const watch = new MutationObserver(() => pressed().forEach((name) => seen.add(name)));
  watch.observe(document.body, { subtree: true, attributes: true, childList: true });
  await act(async () => { answer({ updates: [{ id: "u", itemId: pier.id, kind: "note", body: "Two planks done", findings: [], author: "worker", source: "cli", auto: false, createdAt: Date.now() }] }); });
  expect(await screen.findByText("Two planks done")).toBeTruthy();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  watch.disconnect();
  expect([...seen]).toEqual(["Updates"]);
  expect(screen.queryByRole("status", { name: "Loading what happened" })).toBeNull();
});

it("builds what happened once its window has arrived", async () => {
  const arrived = beginMovement();
  await show({ listUpdates: (async () => ({ updates: [{ id: "u", itemId: pier.id, kind: "note", body: "Two planks done", findings: [], author: "worker", source: "cli", auto: false, createdAt: Date.now() }] })) as never });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(screen.queryByText("Two planks done")).toBeNull();
  await act(async () => { arrived(); });
  expect(await screen.findByText("Two planks done")).toBeTruthy();
});

it("a part that cannot be read ends the wait and offers to try again", async () => {
  await show({ listUpdates: (async () => { throw new Error("away"); }) as never });
  await waitFor(() => expect(section("Comments").getAttribute("aria-pressed")).toBe("true"));
  press(/^Updates/);
  expect((await screen.findByRole("alert")).textContent).toContain("Lens could not read the progress");
  expect(within(screen.getByRole("alert")).getByRole("button", { name: "Try again" })).toBeTruthy();
});

it("adds progress to the updates, and writes to nobody", async () => {
  await show();
  press(/^Updates/);
  fireEvent.change(screen.getByRole("textbox", { name: "Add progress" }), { target: { value: "Half of it" } });
  await choose(await openMenu(/^Kind of progress/), "Shipped");
  // The other Add gives the ticket something that belongs to it.
  const box = screen.getByRole("textbox", { name: "Add progress" }).closest<HTMLElement>(".ticket-say-box")!;
  await act(async () => { fireEvent.click(within(box).getByRole("button", { name: "Add" })); });
  expect(await screen.findByText("Half of it")).toBeTruthy();
  expect(sent("projects.action_item_update_add")[0]!.args).toMatchObject({ kind: "shipped", body: "Half of it" });
  expect(backend.state.calls.some((call) => /^comments\.(thread_open|entry_append)/.test(call.command))).toBe(false);
});

it("changes one field where it stands, and sends only that one", async () => {
  await show();
  press(/^Details/);
  press("Due");
  const field = screen.getByLabelText("Due");
  fireEvent.change(field, { target: { value: "2030-02-01" } });
  await act(async () => { fireEvent.keyDown(field, { key: "Enter" }); });
  await waitFor(() => expect(screen.getByRole("button", { name: "Due: change" })).toBeTruthy());
  const { patch } = sent("board.item_update")[0]!.args as { patch: object };
  expect(patch).toEqual({ dueDate: "2030-02-01" });
});

it("keeps what was written in a field that is refused, and says why", async () => {
  await show({ update: vi.fn(async () => { throw new Error("The board is closed"); }) as never });
  press(/^Details/);
  press("Branch");
  const field = screen.getByLabelText<HTMLInputElement>("Branch");
  fireEvent.change(field, { target: { value: "fix/pier" } });
  await act(async () => { fireEvent.keyDown(field, { key: "Enter" }); });
  expect((await screen.findByRole("alert")).textContent).toContain("The board is closed");
  expect(screen.getByLabelText<HTMLInputElement>("Branch").value).toBe("fix/pier");
});

it("adds what done means to a ticket that says nothing of it", async () => {
  await show();
  expect(screen.queryByText("Done when")).toBeNull();
  await choose(await openMenu("Add"), /done/);
  const form = screen.getByRole("form", { name: /done/ });
  fireEvent.change(within(form).getByRole("textbox"), { target: { value: "Nobody falls through" } });
  await act(async () => { fireEvent.submit(form); });
  expect(await screen.findByText("Nobody falls through")).toBeTruthy();
  expect(screen.getByText("Done when")).toBeTruthy();
});

it("a marker offers how it belongs, and Remove, which can be taken back", async () => {
  links = [link("k1", "relates_to")];
  const removeLink = vi.fn(async () => { links = []; return true; });
  const addLink = vi.fn(async (input: { kind: string }) => { links = [link("k2", input.kind)]; return links[0]; });
  const updateLink = vi.fn(async (input: { kind: string }) => { links = [link("k1", input.kind)]; return links[0]; });
  await show({ removeLink: removeLink as never, addLink: addLink as never, updateLink: updateLink as never });
  const marker = await screen.findByRole("group", { name: "T-31" });
  fireEvent.click(within(marker).getByRole("button"));
  await choose(await screen.findByRole("menu"), "blocks");
  expect(updateLink).toHaveBeenCalledWith(expect.objectContaining({ id: "k1", kind: "blocks" }));
  fireEvent.click(within(await screen.findByRole("group", { name: "T-31" })).getByRole("button"));
  await choose(await screen.findByRole("menu"), "Remove");
  expect(await screen.findByText(/T-31 is removed/)).toBeTruthy();
  await act(async () => { press("Undo"); });
  expect(addLink).toHaveBeenCalledWith(expect.objectContaining({ target_item_id: crane.id, kind: "blocks" }));
});

it("says that it was sent back, and goes to the review", async () => {
  await show({ listReviewRounds: async () => ({ rounds: [{
    linkId: "l", roundRef: "r", round: 2, reviewerId: "checker", verdict: "HOLD", pin: null, receipt: null, repro: null, state: "active",
    body: "A plank is loose", createdAt: 2, updatedAt: 2,
  }] }) as never }, { ...pier, status: "in_progress" });
  press(/^Details/);
  fireEvent.click(await screen.findByRole("button", { name: /checker sent it back/ }));
  const review = await screen.findByText("round 2");
  expect(section("Updates").getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(review.closest("article"));
});

it("a review proven by a commit says its verdict once and offers no document that does not exist", async () => {
  const commit = "3f".repeat(20);
  const round = { linkId: "l", roundRef: "pier:r1", round: 1, reviewerId: "checker", verdict: "PASS", pin: null, repro: null, state: "active", body: "Holds the load", createdAt: 2, updatedAt: 2 };
  const proof = (id: string, toRef: string) => ({ id, fromId: pier.id, kind: "documented_by", toType: "document", toRef, toVersion: "pier:r1", state: "active",
    metadata: { docType: "review_receipt", roundRef: "pier:r1" }, createdAt: 1, updatedAt: 1 });
  await show({
    listReviewRounds: async () => ({ rounds: [{ ...round, receipt: commit }] }),
    listUpdates: async () => ({ updates: [{ id: "u", itemId: pier.id, kind: "note", body: "Done-check pass [pier:r1] Holds the load", findings: [], author: "checker", source: "cli", auto: false, createdAt: 2001 }] }),
    listBoardLinks: async () => ({ links: [proof("b1", commit), proof("b2", "/work/load-test.md")] }),
  } as never);
  await waitFor(() => expect(document.querySelector('a[href="/work/load-test.md"]')).not.toBeNull());
  expect(screen.queryByText(/3f3f3f/)).toBeNull();
  expect(await screen.findAllByText("Holds the load")).toHaveLength(1);
  expect(screen.queryByText(/pier:r1/)).toBeNull();
  expect(screen.queryByRole("button", { name: "The full review" })).toBeNull();
});

it("says why a ticket cannot be started", async () => {
  const startBoardItem = vi.fn();
  await show({ startBoardItem } as never, { ...pier, status: "todo" });
  press("Start");
  expect(await screen.findByText("Assign an agent before starting.")).toBeTruthy();
  expect(startBoardItem).not.toHaveBeenCalled();
});

it("writes the texts where they stand, and Done saves them once", async () => {
  await show();
  press("Edit");
  const title = screen.getByLabelText<HTMLTextAreaElement>("Title");
  expect(document.activeElement).toBe(title);
  fireEvent.change(title, { target: { value: "Mend the\nold pier" } });
  expect(title.value).toBe("Mend the old pier");
  fireEvent.change(screen.getByLabelText("Acceptance criteria"), { target: { value: "It holds" } });
  expect(sent("board.item_update")).toHaveLength(0);
  await act(async () => { press("Done"); });
  expect(await screen.findByRole("heading", { name: "Mend the old pier" })).toBeTruthy();
  await waitFor(() => expect(backend.table.get(pier.id)).toMatchObject({ title: "Mend the old pier", acceptance_criteria: "It holds" }));
  expect(sent("board.item_update")).toHaveLength(1);
});

it("asks before it throws written text away, and nothing is saved then", async () => {
  await show();
  press("Edit");
  const title = screen.getByLabelText("Title");
  fireEvent.change(title, { target: { value: "Something else" } });
  fireEvent.keyDown(title, { key: "Escape" });
  press("Keep editing");
  expect(screen.getByLabelText<HTMLTextAreaElement>("Title").value).toBe("Something else");
  press("Cancel");
  press("Discard");
  expect(await screen.findByRole("heading", { name: "Mend the pier" })).toBeTruthy();
  expect(sent("board.item_update")).toHaveLength(0);
});

it("says when somebody else changed a text that is being written, and offers theirs", async () => {
  await show();
  press("Edit");
  fireEvent.change(screen.getByLabelText("Description"), { target: { value: "My words" } });
  await act(async () => {
    backend.table.set(pier.id, { ...backend.table.get(pier.id)!, description: "Their words", updatedAt: 9 });
    await refreshActionBoardItems({ full: true });
  });
  expect((await screen.findByRole("status", { name: "Changed elsewhere" })).textContent).toMatch(/Their words.*kept; Done replaces it/);
  expect(screen.getByLabelText<HTMLTextAreaElement>("Description").value).toBe("My words");
  press("Use other version of Description");
  expect(screen.getByLabelText<HTMLTextAreaElement>("Description").value).toBe("Their words");
});

it("keeps the fields open with their text when the save is refused, and says why", async () => {
  await show({ update: vi.fn(async () => { throw new Error("The board is closed"); }) as never });
  press("Edit");
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Something else" } });
  await act(async () => { press("Done"); });
  expect((await screen.findByRole("alert")).textContent).toContain("The board is closed");
  expect(screen.getByLabelText<HTMLTextAreaElement>("Title").value).toBe("Something else");
});

it("text that was left unsaved is there when the ticket opens again", async () => {
  await show();
  press("Edit");
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Something else" } });
  cleanup();
  render(<ActionBoardTicketDetail taskId={pier.id} onClose={() => undefined} />);
  expect(await screen.findByText("What you wrote here is not saved.")).toBeTruthy();
  press("Go on");
  expect(screen.getByLabelText<HTMLTextAreaElement>("Title").value).toBe("Something else");
});

it("asks before it deletes", async () => {
  await show();
  await choose(await openMenu("More task actions"), "Delete…");
  expect(backend.table.has(pier.id)).toBe(true);
  await act(async () => { press("Delete"); });
  await waitFor(() => expect(backend.table.has(pier.id)).toBe(false));
});

it("asks for a reason before it archives", async () => {
  await show();
  await choose(await openMenu("More task actions"), "Archive…");
  const form = screen.getByRole("form", { name: "Archive" });
  expect(within(form).getByRole<HTMLButtonElement>("button", { name: "Archive" }).disabled).toBe(true);
});

it("offers to pause what the agent has in hand, and starts nothing by itself", async () => {
  const startBoardItem = vi.fn(async (_input: object) => ({ ok: false, code: "ALREADY_IN_PROGRESS", message: "",
    conflict: { itemId: crane.id, ref: crane.ref, title: crane.title, agentId: "a_1" } }));
  await show({ startBoardItem } as never, {
    ...pier, status: "todo", acceptance_criteria: "It holds", assignee: { type: "profile", id: "a_1" },
  });
  await act(async () => { press("Start"); });
  await act(async () => { press("Pause T-31 and start this"); });
  expect(startBoardItem).toHaveBeenLastCalledWith(expect.objectContaining({ itemId: pier.id, parkCurrentItemId: crane.id }));
  expect(startBoardItem).toHaveBeenCalledTimes(2);
});

it("takes an idea onto the board", async () => {
  await show({}, { ...pier, idea: true, status: "backlog" });
  await choose(await openMenu("Change status: Idea"), "Move to To do");
  await waitFor(() => expect(backend.table.get(pier.id)).toMatchObject({ idea: false, status: "todo" }));
});

it("closing it asks for a word first, with the field ready to write in", async () => {
  await show({}, { ...pier, status: "in_progress" });
  await choose(await openMenu(/^Change status/), "Give it up…");
  const note = await screen.findByLabelText("Closing note (optional)");
  await waitFor(() => expect(document.activeElement).toBe(note));
  expect(screen.getByRole("button", { name: "Abandon task" })).toBeTruthy();
});

it("a ticket that was only made opens on the comments", async () => {
  await show({ listBoardEvents: async () => ({ events: [{ id: "e", type: "item.created", key: pier.id, payload: { actor: "worker" }, createdAt: 2 }] }) as never });
  await waitFor(() => expect(screen.getByText(/^No comments yet\./)).toBeTruthy());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(section("Comments").getAttribute("aria-pressed")).toBe("true");
});

it("links a decision that is there, and says so of one that is not", async () => {
  const addBoardLink = vi.fn(async (input: object) => ({ id: "n", ...input }));
  await show({ addBoardLink } as never, pier, { lookupRef: vi.fn(async (ref: string) => {
    if (ref !== "D-7") throw new Error("reference not found");
    return { kind: "decision", ref };
  }) });
  await choose(await openMenu("Add"), "Decision");
  const form = screen.getByRole("form", { name: "Decision" });
  fireEvent.change(within(form).getByRole("textbox"), { target: { value: "8" } });
  await act(async () => { fireEvent.submit(form); });
  expect((await screen.findByRole("alert")).textContent).toContain("There is no decision D-8.");
  expect(addBoardLink).not.toHaveBeenCalled();
  fireEvent.change(within(form).getByRole("textbox"), { target: { value: "D-7" } });
  await act(async () => { fireEvent.submit(form); });
  expect(addBoardLink).toHaveBeenCalledWith({ kind: "decides", toType: "decision", toRef: "D-7", fromId: pier.id });
});

it("a ticket whose parts say how it stands is not started by itself", async () => {
  backend.table.set(crane.id, { ...crane, parent_id: pier.id });
  await show({ startBoardItem: vi.fn() } as never, { ...pier, status: "todo" });
  expect(await screen.findByText("Subtasks, 0 of 1 done")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
});

it("a link that came with the board as well can still be removed", async () => {
  const stored = { id: "b1", fromId: pier.id, kind: "decides", toType: "decision", toRef: "D-7", toVersion: null, state: "active", metadata: {}, createdAt: 1, updatedAt: 1 };
  const removeBoardLink = vi.fn(async (_input: object) => ({ removed: true }));
  await show({ removeBoardLink, listBoardLinks: async () => ({ links: [{ ...stored, removable: true }] }) } as never, { ...pier, boardLinks: [stored] });
  fireEvent.click(within(await screen.findByRole("group", { name: "D-7" })).getByRole("button"));
  await choose(await screen.findByRole("menu"), "Remove");
  expect(removeBoardLink).toHaveBeenCalledWith(expect.objectContaining({ itemId: pier.id, linkId: "b1" }));
});

it("leaves the page to a theme that draws it: the talk stands with the work, and everything is still there", async () => {
  await wearShipped("obsidian-starlight");
  backend.table.set(pier.id, pier);
  const thread = await openCommentThread({ kind: "task", v: 1, taskId: pier.id });
  await appendComment(thread.id, { kind: "note", body: "Use oak" });
  links = [link("l", "relates")];
  await show({ listUpdates: (async () => ({ updates: [{ id: "u", itemId: pier.id, kind: "note", body: "Two planks done", findings: [], author: "worker", source: "cli", auto: false, createdAt: Date.now() }] })) as never },
    { ...pier, acceptance_criteria: "- [x] It holds" });
  expect(document.querySelector(".ticket-halves-in")).toBeNull();
  expect(await screen.findByText("Use oak")).toBeTruthy();
  const side = within(screen.getByRole("complementary", { name: "What happened" }));
  expect(await side.findByText("Two planks done")).toBeTruthy();
  expect(side.getByText("It holds")).toBeTruthy();
  expect(side.getByText("Related")).toBeTruthy();
  // The talk stays while another part is looked at.
  fireEvent.click(side.getByRole("button", { name: "Details" }));
  expect(side.queryByText("Two planks done")).toBeNull();
  expect(side.getByText("Priority")).toBeTruthy();
  expect(screen.getByText("Use oak")).toBeTruthy();
  press("Edit");
  fireEvent.change(screen.getByRole("textbox", { name: "Title" }), { target: { value: "Mend the whole pier" } });
  expect(screen.getByRole("textbox", { name: "Acceptance criteria" })).toBeTruthy();
  await act(async () => { press("Done"); });
  expect(await screen.findByRole("heading", { name: "Mend the whole pier" })).toBeTruthy();
});

it("lies in Paper beside the others of its stage, with a stub that says how it stands", async () => {
  await wearShipped("paper");
  backend.table.set(pier.id, pier);
  const thread = await openCommentThread({ kind: "task", v: 1, taskId: pier.id });
  await appendComment(thread.id, { kind: "note", body: "Use oak" });
  await show({}, { ...pier, acceptance_criteria: "- [x] It holds" });
  expect(document.querySelector(".ticket-halves-in")).toBeNull();
  expect(await screen.findByText("Use oak")).toBeTruthy();
  expect(screen.getByText("It holds")).toBeTruthy();
  const mates = document.querySelector(".ticket-mates")!;
  expect(mates.querySelector("[aria-current]")!.textContent).toContain(pier.title);
  const side = within(screen.getByRole("complementary", { name: "Beside it" }));
  fireEvent.click(side.getByRole("button", { name: "Details" }));
  expect(side.getByText("Priority")).toBeTruthy();
});

it("shows the planned reviewer beside the owner before review", async () => {
  await show({}, { ...pier, status: "in_progress", plannedReviewerId: "Reviewer", plannedReviewerSource: "ticket" });
  expect(await screen.findByText(/Reviewer will review it/)).toBeTruthy();
  await choose(await openMenu("Change who will review it: Reviewer"), "Project default");
  expect(sent("board.item_update")[0]?.args).toMatchObject({ patch: { reviewerId: "" } });
});
