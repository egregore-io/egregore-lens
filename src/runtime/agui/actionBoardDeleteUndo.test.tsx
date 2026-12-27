// @vitest-environment jsdom
// Deleting a ticket where the board keeps it for Undo, and where it does not:
// the real detail, notices, store and bindings on the fake board, with the
// ticket's discussions kept as in Nexus.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/stores/threads/__tests__/parity.setup";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { writeSelectedActionId, readSelectedActionId } from "@/ui/extensions/action-board/actionBoardStore";
import { ActionBoardDetailSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
import { CommentThreads } from "@/ui/features/comments";
import { PhoneBannerProvider } from "@/ui/features/notifications/PhoneBanner";
import { ToastHost } from "@/ui/features/notifications/ToastHost";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import * as domain from "../implementations/tauriDomains";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import { createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime } from "./__tests__/fakeActionItemsBackend";

const backend = createFakeActionItemsBackend();
const close = vi.fn();
const ticket = (id: string, ref: string, title: string, patch: Partial<PersistedActionItem> = {}) => ({
  ...EMPTY_DRAFT, id, ref, title, project: "Project One", egregoreProjectId: "p1", status: "todo",
  createdAt: 1, updatedAt: 1, metadata: {}, ...patch,
}) as PersistedActionItem;

type Board = ReturnType<typeof domainActionItemsRuntime>;
function install(board: Partial<Board> = {}) {
  const actionItems = {
    ...domainActionItemsRuntime(), sharedDiscussionsEnabled: vi.fn(async () => true),
    deleteWithUndo: vi.fn(domain.deleteActionItemWithUndo), undoDelete: vi.fn(domain.undoActionItemDelete), ...board,
  };
  installLensRuntime(createTestRuntime({
    actionItems, comments: domainCommentsRuntime(),
    projects: { list: async () => ({ projects: [{ id: "p1", name: "Project One" }] }) } as never,
  }));
  return actionItems;
}
function Screen() {
  useGlobalAguiBridge();
  return <PhoneBannerProvider>
    <ActionBoardDetailSurface {...({ contract: { actions: { close } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])} />
    <ToastHost />
  </PhoneBannerProvider>;
}
const deletes = () => backend.state.calls.filter(call => call.command === "board.item_delete").map(call => call.args);
async function pressDelete() {
  render(<Screen />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.click(screen.getByRole("button", { name: "More fields" }));
  fireEvent.click(await screen.findByRole("tab", { name: "More" }));
  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
}
const question = () => screen.findByRole("dialog", { name: "Delete T-4?" });
const confirm = async () => fireEvent.click(within(await question()).getByRole("button", { name: "Delete" }));
const notice = async (text: string) => (await screen.findByText(text)).closest<HTMLElement>(".lens-toast")!;
async function deleteIt() {
  await pressDelete();
  await confirm();
  return notice("T-4 deleted");
}

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  backend.table.set("a1", ticket("a1", "T-4", "Plan release", { priority: "high" }));
  writeSelectedActionId("a1");
  close.mockClear();
});
afterEach(async () => {
  vi.useRealTimers();
  document.querySelectorAll<HTMLElement>("[aria-label='Dismiss notification']").forEach(button => fireEvent.click(button));
  cleanup();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  delete window.lensElectron;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute("data-lens-phone");
  document.documentElement.removeAttribute("data-lens-mobile");
});

describe("where a deleted ticket can come back", () => {
  it("always asks, says what goes out of sight, and deletes nothing on Cancel", async () => {
    install();
    await pressDelete();
    const dialog = await question();
    expect(dialog.textContent).toContain("It leaves the board.");
    expect(dialog.textContent).not.toMatch(/cannot be undone|deletes|for good|erase/i);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deletes()).toEqual([]);
    expect(backend.table.has("a1")).toBe(true);
  });

  it("counts the comments, hides them with the ticket, and brings all of it back open", async () => {
    install();
    const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    for (const body of ["One", "Two"]) await domain.appendComment(thread.id, { kind: "note", body });
    const before = structuredClone(backend.table.get("a1"));
    await pressDelete();
    expect((await question()).textContent).toContain("It leaves the board, and its 2 comments are hidden.");
    await confirm();
    const shown = await notice("T-4 deleted");
    expect(shown.getAttribute("role")).toBe("status");
    expect(deletes()).toEqual([{ id: "a1", requireUndo: true, deleteThreads: true }]);
    expect(backend.table.has("a1")).toBe(false);
    expect(close).toHaveBeenCalled();
    expect(readSelectedActionId()).toBeNull();

    const undo = within(shown).getByRole("button", { name: "Undo" });
    fireEvent.click(undo);
    fireEvent.click(undo);
    await screen.findByRole("heading", { name: "Plan release" });
    expect(readSelectedActionId()).toBe("a1");
    expect(backend.table.get("a1")).toEqual(before);
    expect(backend.state.calls.filter(call => call.command === "board.item_undo_delete")).toHaveLength(1);
    await screen.findByText("Two", { selector: ".lens-comments-card-text, .lens-comments-card-text *" });
    expect(screen.queryByText("T-4 deleted")).toBeNull();
  });

  it("keeps the question open and says why when the board refuses", async () => {
    install({ deleteWithUndo: vi.fn(async () => { throw new Error("board.item_delete: a story with subtasks cannot be deleted"); }) });
    await pressDelete();
    await confirm();
    expect((await within(await question()).findByRole("alert")).textContent).toBe("Not deleted: a story with subtasks cannot be deleted");
    expect(screen.queryByText("T-4 deleted")).toBeNull();
  });

  it.each([
    [{ code: "DELETED_AGAIN" }, "T-4 was deleted again in the meantime.", false],
    [{ code: "CHANGED" }, "T-4 was changed in the meantime and could not be brought back.", false],
    [{ code: "CHANGED", parentRef: "T-7" }, "T-4 belongs to T-7, which was deleted too. Bring T-7 back first.", true],
    [{ code: "NOT_FOUND" }, "T-4 is not there any more.", false],
    [{}, "T-4 could not be brought back.", true],
  ])("says plainly why it did not come back: %o", async (refusal, words, again) => {
    const undoDelete = vi.fn(domain.undoActionItemDelete).mockRejectedValueOnce(Object.assign(new Error("no"), refusal));
    install({ undoDelete });
    fireEvent.click(within(await deleteIt()).getByRole("button", { name: "Undo" }));
    const shown = await notice(words);
    if (!again) return expect(within(shown).queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.click(within(shown).getByRole("button", { name: "Try again" }));
    await screen.findByRole("heading", { name: "Plan release" });
    expect(undoDelete.mock.calls[0]).toEqual(undoDelete.mock.calls[1]);
  });

  it.each([
    [["T-7"], "T-4 is back. Its link to T-7 could not be restored."],
    [["T-7", "T-9"], "T-4 is back. Its links to T-7 and T-9 could not be restored."],
  ])("names the links that did not come back: %o", async (skippedLinks, words) => {
    install({ undoDelete: vi.fn(async (receipt: { id: string; deletion: string }) => {
      await domain.undoActionItemDelete(receipt);
      return { restored: true as const, skippedLinks };
    }) });
    fireEvent.click(within(await deleteIt()).getByRole("button", { name: "Undo" }));
    await screen.findByRole("heading", { name: "Plan release" });
    await notice(words);
  });

  it("stays ten seconds, and longer while the pointer or the focus is on it", async () => {
    install();
    const shown = await deleteIt();
    const undo = within(shown).getByRole("button", { name: "Undo" });
    // Holding it starts its ten seconds again, on the clock used here.
    vi.useFakeTimers();
    fireEvent.pointerEnter(shown);
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByText("T-4 deleted")).toBeTruthy();
    act(() => undo.focus());
    fireEvent.pointerLeave(shown);
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByText("T-4 deleted")).toBeTruthy();
    act(() => undo.blur());
    act(() => vi.advanceTimersByTime(9_900));
    expect(screen.getByText("T-4 deleted")).toBeTruthy();
    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByText("T-4 deleted")).toBeNull();
  });

  it("asks and offers Undo in the notice lane of the phone", async () => {
    vi.stubGlobal("matchMedia", (media: string) => ({
      media, matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    }));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    document.documentElement.setAttribute("data-lens-phone", "");
    document.documentElement.setAttribute("data-lens-mobile", "");
    install();
    const shown = await deleteIt();
    expect(shown.closest(".lens-toast-viewport")!.querySelector(".lens-phone-controls")).toBeTruthy();
    // A finger enters and leaves: the notice must not stay for good.
    fireEvent.pointerEnter(shown);
    fireEvent.pointerLeave(shown);
    fireEvent.click(within(shown).getByRole("button", { name: "Undo" }));
    await screen.findByRole("heading", { name: "Plan release" });
    expect(backend.table.has("a1")).toBe(true);
    expect(readSelectedActionId()).toBe("a1");
  });

  it("gives every deleted ticket its own notice", async () => {
    install();
    backend.table.set("b1", ticket("b1", "T-5", "Other task"));
    await deleteIt();
    cleanup();
    writeSelectedActionId("b1");
    await pressDelete();
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Delete T-5?" })).getByRole("button", { name: "Delete" }));
    await notice("T-5 deleted");
    fireEvent.click(within(await notice("T-4 deleted")).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(backend.table.has("a1")).toBe(true));
    expect(backend.table.has("b1")).toBe(false);
  });

  it("treats a hidden discussion as one of a ticket that is gone, until Undo", async () => {
    install();
    const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await domain.appendComment(thread.id, { kind: "note", body: "Still here" });
    render(<CommentThreads subject={{ kind: "task", taskId: "a1" }} />);
    await screen.findAllByText("Still here");
    let deletion!: string;
    await act(async () => { ({ deletion } = await domain.deleteActionItemWithUndo("a1", { delete_threads: true })); });
    act(() => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { id: "a1", deleted: true } })); });
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    await expect(domain.appendComment(thread.id, { kind: "note", body: "No" })).rejects.toThrow(/Ticket not found/);
    await act(async () => { await domain.undoActionItemDelete({ id: "a1", deletion }); });
    act(() => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { id: "a1", restored: true } })); });
    await screen.findByRole("textbox", { name: "Comment on TH-1" });
    expect(screen.getAllByText("Still here").length).toBeGreaterThan(0);
  });
});

describe("where deleting erases the comments", () => {
  const erases = { sharedDiscussionsEnabled: vi.fn(async () => false) };

  it("keeps today's warning and offers no Undo", async () => {
    const board = install({ ...erases });
    await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await pressDelete();
    const dialog = await screen.findByRole("dialog", { name: "Delete this ticket and its comment threads?" });
    expect(dialog.textContent).toMatch(/This cannot be undone\./);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete ticket and 1 comment thread" }));
    await waitFor(() => expect(backend.table.has("a1")).toBe(false));
    expect(board.deleteWithUndo).not.toHaveBeenCalled();
    expect(screen.queryByText("T-4 deleted")).toBeNull();
  });

  it("takes down the old warning when the board switches while it is open", async () => {
    install({ ...erases });
    await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await pressDelete();
    await screen.findByRole("dialog", { name: "Delete this ticket and its comment threads?" });
    act(() => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { sharedDiscussions: true } })); });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(backend.table.has("a1")).toBe(true);
  });

  it("lets the board decide when it does not say which way it is", async () => {
    const unknown = { sharedDiscussionsEnabled: vi.fn(async () => { throw new Error("busy"); }) };
    const refused = vi.fn(async () => { throw new Error("board.item_delete: Undo is unavailable for this ticket"); });
    install({ ...unknown, deleteWithUndo: refused });
    await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await pressDelete();
    await screen.findByRole("dialog", { name: "Delete this ticket and its comment threads?" });
    expect(refused).toHaveBeenCalledOnce();
    cleanup();
    // Where it does keep the ticket, that is what happens, with Undo.
    install(unknown);
    await pressDelete();
    await notice("T-4 deleted");
  });

  it("deletes nothing when the board cannot be asked at all", async () => {
    install({ sharedDiscussionsEnabled: vi.fn(async () => { throw new Error("busy"); }), deleteWithUndo: vi.fn(async () => { throw new Error("The Lens backend is not available"); }) });
    await pressDelete();
    expect((await screen.findByRole("alert")).textContent).toBe("Not deleted: The Lens backend is not available");
    expect(deletes()).toEqual([]);
  });
});
