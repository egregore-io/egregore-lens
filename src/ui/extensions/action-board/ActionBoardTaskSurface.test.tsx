// @vitest-environment jsdom
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtensionSurfaceRenderProps, RegisteredExtension } from "@/ports";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import * as domain from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { CommentThreads, registerBundledExtension } from "@/ui/extensions/host";
import { readSurfaceHeader } from "@/ui/workbench/frame/surfaceHeader";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { EMPTY_DRAFT } from "./actionBoardModel";
import { closeTicketPopup } from "./actionBoardTicketOpen";
import { readSelectedActionId, writeSelectedActionId } from "./actionBoardStore";
import { ACTION_BOARD_EXTENSION_META, registerActionBoardExtension } from "./register";

const backend = createFakeActionItemsBackend();
const task = {
  ...EMPTY_DRAFT, id: "requested", ref: "T-12", title: "Verify deployment",
  description: "Review the release notes", status: "blocked" as const, createdAt: 1, updatedAt: 1,
};
let extension: RegisteredExtension;

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
  backend.table.set(task.id, task);
  backend.table.set("elsewhere", { ...task, id: "elsewhere", ref: "T-31", title: "Other task" });
  extension = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
});

afterEach(async () => {
  act(() => closeTicketPopup({ restoreFocus: false }));
  cleanup();
  await act(async () => undefined);
  await extension.dispose();
  delete window.lensElectron;
});

async function createThread(body: string) {
  const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: task.id });
  await domain.appendComment(thread.id, { kind: "note", body });
  return thread;
}

function taskTab(threadRef: string | undefined, bindingThreadRef = threadRef, framed: false | true | "main" = false) {
  const surface = extension.surfaces.find((entry) => entry.id === "action-board-task")!;
  const focus = vi.fn();
  const close = vi.fn();
  const updateParams = vi.fn();
  const target = bindingThreadRef ? { taskRef: task.ref, threadRef: bindingThreadRef } : { taskRef: task.ref };
  const params = threadRef ? { taskRef: task.ref, threadRef } : { taskRef: task.ref };
  const props = {
    extension, surface, updateParams,
    pane: { chatBinding: { resolverId: "lens.comments.task-thread", target } },
    contract: { identity: { surfaceId: "ticket-test" }, params, title: task.ref, actions: { close, focus, updateParams } },
  } as unknown as ExtensionSurfaceRenderProps;
  const Render = surface.Render;
  const body = <Render {...props} />;
  const placement = framed === "main" ? "main" : "rail";
  const view = render(framed ? (
    <SurfaceFrame frameKey="ticket-test" placement={placement} title={task.ref}
      policy={() => ({ placement, title: task.ref, handlers: {} })}>
      {body}
    </SurfaceFrame>
  ) : body);
  function reopen() {
    view.rerender(<Render {...props} contract={{
      ...props.contract, params: { ...props.contract.params, threadOpenRequest: "next" },
    }} />);
  }
  return { close, focus, updateParams, reopen };
}

it("shows the ticket's tags beside its metadata and keeps the story and comment draft in the ticket page", async () => {
  backend.table.set(task.id, { ...task, labels: ["type:bug", "gateway", "release"] });
  taskTab(undefined, undefined, true);
  const meta = await screen.findByRole("group", { name: "Task details" });
  expect(within(meta).getByText("gateway")).toBeTruthy();
  expect(within(meta).getByText("release")).toBeTruthy();
  expect(within(meta).queryByText("type:bug")).toBeNull();
  expect(screen.getByRole("heading", { name: "Story" })).toBeTruthy();
  const field = await screen.findByRole("textbox", { name: "Start a comment thread" });
  fireEvent.change(field, {target: {value:"Keep my draft"}});
  const tabs = screen.getByRole("navigation", {name:"Ticket sections"});
  for (const tab of ["Review","Activity"]) {
    fireEvent.click(within(tabs).getByText(tab));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(within(tabs).getByText(tab).getAttribute("aria-pressed")).toBe("true");
  }
  fireEvent.click(within(tabs).getByText("Brief"));
  expect(screen.getByDisplayValue("Keep my draft")).toBe(field);
});

it("keeps the popped ticket and its source on the same live board theme", async () => {
  const projectId = "ticket-owner";
  let accent = "Green";
  const readProject = async (id: string) => ({
    project: { id, metadata: { appearance: {
      defaults: { accent: "Blue" },
      board: { accent, finish: "Outline", layout: "cards" },
    } } },
  });
  const get = vi.fn(readProject);
  installLensRuntime(createTestRuntime({
    actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime(),
    projects: { get, list: async () => ({ projects: [] }) } as never,
  }));
  backend.table.set(task.id, { ...task, egregoreProjectId: projectId });
  render(<OverlayHost />);
  taskTab(undefined, undefined, "main");
  await screen.findByRole("group", { name: "Task details" });
  act(() => readSurfaceHeader("ticket-test")!.popOut!());
  const dialog = await screen.findByRole("dialog", { name: task.ref });
  const tickets = () => [...document.querySelectorAll<HTMLElement>(".lens-board-detail-aside")];
  await waitFor(() => expect(tickets().map(el => el.dataset.pcAccent)).toEqual(["Green", "Green"]));
  expect(get).toHaveBeenCalledWith(projectId);
  expect(dialog.querySelector("[data-pc-finish=Outline]")).toBeTruthy();
  expect(dialog.hasAttribute("data-pc-accent")).toBe(false);
  accent = "Gold";
  window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: projectId } }));
  await waitFor(() => expect(tickets().map(el => el.dataset.pcAccent)).toEqual(["Gold", "Gold"]));
  // A transient read failure keeps the last good theme on both surfaces.
  get.mockRejectedValueOnce(new Error("offline"));
  await act(async () => {
    window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: projectId } }));
  });
  expect(tickets().map(el => el.dataset.pcAccent)).toEqual(["Gold", "Gold"]);
  // A mismatched project must clear the scope on both surfaces.
  get.mockResolvedValueOnce(await readProject("other"));
  window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: projectId } }));
  await waitFor(() => expect(tickets().map(el => el.dataset.pcAccent)).toEqual([undefined, undefined]));
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
});

it("returns a popped-out ticket to its exact main pane and discussion", async () => {
  render(<OverlayHost />);
  await createThread("Other thread");
  const thread = await createThread("Main thread");
  const { close, focus } = taskTab(thread.ref, thread.ref, "main");
  const discussion = await screen.findByRole("article", { name: "Comment thread " + thread.ref });
  act(() => readSurfaceHeader("ticket-test")!.popOut!());
  const dialog = await screen.findByRole("dialog", { name: task.ref });
  expect(close).not.toHaveBeenCalled();
  expect(await within(dialog).findByRole("textbox", { name: "Comment on " + thread.ref })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(focus).toHaveBeenCalledOnce();
  expect(discussion.isConnected).toBe(true);
});

it("the ticket pop-out shows its window × in the header, apart from Close ticket under •••, and closes with × or Esc", async () => {
  act(() => closeTicketPopup({ restoreFocus: false }));
  render(<OverlayHost />);
  const { focus } = taskTab(undefined, undefined, "main");
  await screen.findByRole("group", { name: "Task details" });
  act(() => readSurfaceHeader("ticket-test")!.popOut!());
  let dialog = await screen.findByRole("dialog", { name: task.ref });
  const row = dialog.querySelector<HTMLElement>('[data-surface-frame-row="overlay"]')!;
  const capsule = row.querySelector<HTMLElement>("[data-frame-general]")!;
  expect(capsule.dataset.alwaysVisible).toBe("true");
  const windowClose = within(capsule).getByRole("button", { name: "Close" });
  // Close ticket (the status) lives under ••• in the body, with its own words.
  const more = dialog.querySelector<HTMLElement>("details.ticket-more")!;
  expect(more.querySelector("summary")!.getAttribute("aria-label")).toBe("More ticket actions");
  const closeTicket = within(more).getByRole("button", { name: "Close ticket" });
  expect(closeTicket.textContent).toContain("Close ticket");
  expect(row.contains(closeTicket)).toBe(false);
  expect(more.contains(windowClose)).toBe(false);
  fireEvent.click(windowClose);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(focus).toHaveBeenCalledOnce();

  act(() => readSurfaceHeader("ticket-test")!.popOut!());
  dialog = await screen.findByRole("dialog", { name: task.ref });
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("in the ticket pop-out an unsaved edit takes Esc first (Discard asks), and the pop-out stays open", async () => {
  act(() => closeTicketPopup({ restoreFocus: false }));
  render(<OverlayHost />);
  taskTab(undefined, undefined, "main");
  await screen.findByRole("group", { name: "Task details" });
  act(() => readSurfaceHeader("ticket-test")!.popOut!());
  const dialog = await screen.findByRole("dialog", { name: task.ref });
  fireEvent.click(within(dialog).getByRole("button", { name: "Edit ticket" }));
  const title = await within(dialog).findByDisplayValue(task.title);
  fireEvent.change(title, { target: { value: "Changed title" } });
  fireEvent.keyDown(title, { key: "Escape" });
  expect(await within(dialog).findByRole("group", { name: "Discard changes" })).toBeTruthy();
  expect(screen.getByRole("dialog", { name: task.ref })).toBe(dialog);
});

it("refuses restored params that point at a different discussion than the pane binding", async () => {
  taskTab("TH-1", "TH-2");
  expect((await screen.findByRole("alert")).textContent).toContain("Task discussion unavailable");
  expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("opens a task named by reference (T-12 in a document) with no thread selected", async () => {
  const { updateParams } = taskTab(undefined);

  expect(await screen.findByRole("heading", { name: task.title })).toBeTruthy();
  // The ticket's own rail tab: its number and a short title (hand check 2026-11-25).
  expect(updateParams).toHaveBeenCalledWith({}, { title: "T-12 · Verify deployment" });
  expect(screen.queryByRole("alert")).toBeNull();
});

it("opens the independent right surface at its task and thread, with its title, editor and composer", async () => {
  await createThread("Earlier discussion");
  const thread = await createThread("Check this release");
  writeSelectedActionId("elsewhere");

  const surface = extension.surfaces.find((entry) => entry.id === "action-board-task");
  expect(surface).toMatchObject({
    preferredSlot: "right", regionClaim: "shared", listed: false,
    restorableParams: ["taskRef", "threadRef"],
  });
  expect(surface!.companionOf).toBeUndefined();
  expect(extension.projectIntegrations[0]).toMatchObject({ taskDiscussionSurfaceId: "action-board-task" });
  const { close, updateParams } = taskTab(thread.ref);

  expect(await screen.findByRole("heading", { name: task.title })).toBeTruthy();
  expect(screen.getByText(task.description)).toBeTruthy();
  expect(screen.getByRole("button", { name: /Blocked/ })).toBeTruthy();
  // The ticket's own rail tab: its number and a short title (hand check 2026-11-25).
  expect(updateParams).toHaveBeenCalledWith({}, { title: "T-12 · Verify deployment" });
  // Adapted (task card mock-up): the requested thread is the one on the card; the other is one click away.
  const discussion = await screen.findByRole("article", { name: "Comment thread TH-2" });
  expect(screen.getByRole("button", { name: "Show comment thread TH-1" })).toBeTruthy();
  expect(within(discussion).getByRole("textbox", { name: "Comment on TH-2" })).toBeTruthy();
  expect(screen.getAllByRole("textbox")).toHaveLength(1);
  act(() => writeSelectedActionId("changed-elsewhere"));
  expect(screen.getByRole("heading", { name: task.title })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
  expect(screen.getByDisplayValue(task.title)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Close action detail" }));
  expect(close).toHaveBeenCalledOnce();
  expect(readSelectedActionId()).toBe("changed-elsewhere");
});

it("reselects the addressed thread on a repeat open and retains the sibling’s draft", async () => {
  const cited = await createThread("Cited thread");
  const sibling = await createThread("Another thread");
  const tab = taskTab(cited.ref);
  await screen.findByRole("textbox", { name: "Comment on " + cited.ref });
  const showSibling = () => fireEvent.click(screen.getByRole("button", { name: "Show comment thread " + sibling.ref }));
  showSibling();
  const draft = await screen.findByRole("textbox", { name: "Comment on " + sibling.ref });
  fireEvent.change(draft, { target: { value: "A reply for the sibling" } });
  tab.reopen();
  await screen.findByRole("textbox", { name: "Comment on " + cited.ref });
  showSibling();
  expect((await screen.findByRole("textbox", { name: "Comment on " + sibling.ref }) as HTMLTextAreaElement).value)
    .toBe("A reply for the sibling");
});

it("finds the requested alias beyond the first page and selects it for replies", async () => {
  const chosen = await createThread("Earlier topic");
  for (let i = 0; i < 10; i++) await createThread("Later topic " + i);
  render(<CommentThreads subject={{ kind: "task", taskId: task.id }} presentation="discussion" initialThreadRef={chosen.ref} />);
  const discussion = await screen.findByRole("article", { name: "Comment thread " + chosen.ref });
  expect(discussion.querySelector("details")?.open).toBe(true);
  expect(within(discussion).getByRole("textbox", { name: "Comment on " + chosen.ref })).toBeTruthy();
});

// Hand check 2026-11-25: a chip opened another ticket in the right rail but the
// tab title stayed on the previous ticket. The title follows the ticket the
// tab shows (its number) at once, also when the ticket is still loading or is
// not on this board.
it("a tab that shows another ticket than its title names is re-titled to that ticket, even when it is not on the board", async () => {
  const surface = extension.surfaces.find((entry) => entry.id === "action-board-task")!;
  for (const [ref, expected] of [["T-99", "T-99"], ["T-12", "T-12"]] as const) {
    const updateParams = vi.fn();
    const props = {
      extension, surface, updateParams,
      pane: { chatBinding: { resolverId: "lens.comments.task-thread", target: { taskRef: ref } } },
      contract: { params: { taskRef: ref }, title: "T-31 · Other task", actions: { close: vi.fn(), updateParams } },
    } as unknown as ExtensionSurfaceRenderProps;
    const Render = surface.Render;
    const view = render(<Render {...props} />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    // The ticket's own number leads the title (its short title follows once it is loaded).
    expect(updateParams.mock.calls.some((call) => String(call[1]?.title ?? "").startsWith(expected))).toBe(true);
    expect(updateParams.mock.calls.every((call) => !String(call[1]?.title ?? "").startsWith("T-31"))).toBe(true);
    view.unmount();
  }
});

it("keeps frame controls, status in the header, owner byline and ticket details", async () => {
  backend.table.set(task.id, { ...task, priority: "urgent", assignee: { type: "user", id: "nimbus" }, labels: ["type:bug"] });
  taskTab(undefined, undefined, true);
  await screen.findByRole("heading", { name: task.title });
  const row = within(document.querySelector<HTMLElement>("[data-surface-frame-row]")!);
  const body = within(screen.getByRole("group", { name: "Task details" }));
  expect(body.getByText("nimbus")).toBeTruthy();
  expect(body.queryByText("Urgent")).toBeNull();
  expect(body.queryByTitle(/Updated/)).toBeNull();
  const details = within(screen.getByRole("complementary", { name: "Ticket details" }));
  expect(details.getByText("Kind").nextElementSibling?.textContent).toBe("Ticket · Bug");
  expect(details.getByText("Priority").nextElementSibling?.textContent).toBe("Urgent");
  const header = within(document.querySelector<HTMLElement>(".lens-board-detail-header-row")!);
  expect(header.getByRole("button", { name: /Change status/ })).toBeTruthy();
  expect(row.getByText("Urgent")).toBeTruthy();
  expect(row.getByTitle(/Updated/)).toBeTruthy();
  fireEvent.keyDown(row.getByRole("button", { name: "Change owner: nimbus" }), { key: "ArrowDown" });
  expect(await screen.findByRole("menuitem", { name: "No owner" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  fireEvent.click(row.getByRole("button", { name: "Edit ticket" }));
  expect(screen.getByRole("button", { name: "More fields" })).toBeTruthy();
});

it.each(["page", "pop-out"] as const)("%s can reopen a completed ticket from its status menu", async placement => {
  backend.table.set(task.id, { ...task, status: "done", completedAt: 2 });
  act(() => closeTicketPopup({ restoreFocus: false }));
  render(<OverlayHost />);
  taskTab(undefined, undefined, "main");
  await screen.findByRole("group", { name: "Task details" });
  if (placement === "pop-out") act(() => readSurfaceHeader("ticket-test")!.popOut!());
  const surface = placement === "pop-out" ? within(await screen.findByRole("dialog", { name: task.ref })) : screen;
  fireEvent.keyDown(await surface.findByRole("button", { name: /^Change status/ }), { key: "Enter" });
  const reopen = await screen.findByRole("menuitem", { name: "Reopen" });
  expect(reopen.getAttribute("aria-disabled")).not.toBe("true");
  expect(screen.queryByRole("menuitem", { name: "Done" })).toBeNull();
  fireEvent.click(reopen);
  await waitFor(() => expect(backend.table.get(task.id)?.status).toBe("todo"));
  expect(backend.table.get("elsewhere")?.status).toBe("blocked");
  act(() => closeTicketPopup({ restoreFocus: false }));
});

it("the pop-out opens the close form without forcing a status patch", async () => {
  act(() => closeTicketPopup({ restoreFocus: false }));
  render(<OverlayHost />);
  taskTab(undefined, undefined, "main");
  await screen.findByRole("group", { name: "Task details" });
  act(() => readSurfaceHeader("ticket-test")!.popOut!());
  const popup = within(await screen.findByRole("dialog", { name: task.ref }));
  fireEvent.keyDown(await popup.findByRole("button", { name: /^Change status/ }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Close…" }));
  expect(await popup.findByRole("group", { name: "Close outcome" })).toBeTruthy();
  expect(backend.table.get(task.id)?.status).toBe("blocked");
  act(() => closeTicketPopup({ restoreFocus: false }));
});
