// @vitest-environment jsdom
// One open-task card on every surface that opens a task (the Overview's
// Action Board panel, the project tab's List rows and Board cards, the
// detail companion): the meta line, the description, acceptance criteria and
// subtasks when present, then the discussion. A subtask is a full card: it
// opens in place with the same component, and its own subtasks open in turn.
// Store, decoder and bridge are real; the fake backend is behind lensElectron.
import * as ticketNavigation from "@/plugin/ticketOpenDoor";
import { expectDiscussionMarkdown, markdownFollowup, discussionVerification } from "@/runtime/agui/__tests__/discussionMarkdown";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useMemo, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { createActionBoardProjectIntegration } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { globalActionBoardSelection, resetProjectTabBoardScopesForTest } from "@/ui/extensions/action-board/actionBoardStore";
import { ActionBoardDetailSurface, ActionBoardProjectView } from "@/ui/extensions/action-board/ActionBoardSurface";
import { registerTicketPopupOverlay } from "@/ui/extensions/action-board/ActionBoardTicketPopup";
import { resetTicketOpenForTest } from "@/ui/extensions/action-board/actionBoardTicketOpen";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { ProjectIntegrationBento } from "@/ui/extensions/projects-dashboard/ProjectIntegrationBento";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import * as domain from "../implementations/tauriDomains";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import { createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime } from "./__tests__/fakeActionItemsBackend";

const openTask = vi.fn();
let taskTabs = false;

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useNavigation: () => ({ to: vi.fn(), record: vi.fn() }),
  useOpenExtensionSurface: () => vi.fn(),
  useOpenTaskTabOptional: () => (taskTabs ? openTask : null),
  getMessages: async () => [],
}));

const backend = createFakeActionItemsBackend();
const PANEL_VIEW = "lens:extension:action-board:overview-panel:view:v1";
const TITLE = "Hooks redesign: write events down first; observers read from the record, and nothing an observer does can hold up a send";

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}<OverlayHost /></>;
}

function item(id: string, patch: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return { ...EMPTY_DRAFT, id, title: id, project: "Project One", egregoreProjectId: "p1", createdAt: 1, updatedAt: 1, ...patch, metadata: {} } as PersistedActionItem;
}

function Panel() {
  const contract = useMemo(() => createActionBoardProjectIntegration(), []);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  return (
    <ProjectIntegrationBento
      state={{ status: "ready", pluginId: "lens.action-board", version: "1", contract }}
      expanded projectId="p1" runtimeLinks={[]} selectedId={selectedId} onSelect={setSelectedId}
      onToggle={() => undefined} onNavigate={vi.fn()} onGoTo={vi.fn()}
    />
  );
}

async function flush() {
  await act(async () => {
    for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** The open card of `title` (the outermost one when cards are nested). */
const card = (root: HTMLElement) => root.querySelector<HTMLElement>(".lens-task-open")!;

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  window.localStorage.setItem(PANEL_VIEW, "list");
  resetProjectTabBoardScopesForTest();
  resetTicketOpenForTest();
  registerTicketPopupOverlay();
  backend.install();
  openTask.mockClear();
  taskTabs = false;
  installLensRuntime(createTestRuntime({
    actionItems: domainActionItemsRuntime(),
    comments: domainCommentsRuntime(),
    projects: { list: domain.listProjects } as unknown as ReturnType<typeof createTestRuntime>["projects"],
  }));
  backend.table.set("s", item("s", {
    ref: "T-1", title: TITLE, updatedAt: 9, priority: "high", labels: ["type:feature"], assignee: { type: "user", id: "navigator" },
    description: "Hard rule: Nexus is a broker.\nDesign: specs/design.md", acceptance_criteria: "- [x] Writes first\n- [ ] Never stalls",
  }));
  backend.table.set("c1", item("c1", { ref: "T-2", title: "Child one", parent_id: "s", status: "in_progress", labels: ["type:bug"] }));
  backend.table.set("c2", item("c2", { ref: "T-3", title: "Child done", parent_id: "s", status: "done" }));
  backend.table.set("g1", item("g1", { ref: "T-4", title: "Grandchild", parent_id: "c1" }));
  backend.table.set("h1", item("h1", { ref: "T-5", title: "Great grandchild", parent_id: "g1" }));
  backend.table.set("i1", item("i1", { ref: "T-6", title: "Fourth level", parent_id: "h1" }));
  backend.table.set("bare", item("bare", { ref: "T-7", title: "Only a title", updatedAt: 5 }));
});

afterEach(async () => {
  cleanup();
  resetTicketOpenForTest();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

/** A list row or Board card's open button: "Open <T-n> <title>". */
const opener = (title: string) => new RegExp(`^Open (T-\\d+ )?${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

/**
 * Open a task from the Overview panel. A click opens it in the right rail
 *; with no workbench layout here, in the pop-up: the same
 * ticket component either way. Returns the pop-up.
 */
async function openInPanel(title: string) {
  render(<Bridge><Panel /></Bridge>);
  fireEvent.click(await screen.findByRole("button", { name: opener(title) }), { ctrlKey: true });
  await flush();
  return screen.getByRole("dialog");
}

describe("the open task card", () => {
  it("renders the Builder verification table and referenced follow-up in the open card discussion", async () => {
    const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "s" });
    for (const body of [discussionVerification, markdownFollowup]) await domain.appendComment(thread.id, { kind: "note", body });
    const region = await openInPanel(TITLE);
    const openRail = vi.spyOn(ticketNavigation, "openTicketAnywhere").mockReturnValue("rail");
    await expectDiscussionMarkdown(within(region).getByRole("region", { name: /^(Task|Ticket) comments$/ }), alias => {
      expect(openRail).toHaveBeenCalledWith(alias, "rail", expect.any(HTMLElement));
    });
  });

  it("shows status in the ticket header, type in Ticket details, and priority, owner, age and Edit in the ticket frame", async () => {
    const region = await openInPanel(TITLE);
    // The row stays a row, outlined as the open one; the whole title heads the ticket.
    expect(screen.getByRole("button", { name: opener(TITLE) }).getAttribute("data-selected")).toBe("true");
    expect(region.querySelector(".lens-board-detail-title")!.textContent).toBe(TITLE);
    const titleRow = within(region.querySelector<HTMLElement>(".lens-board-detail-header-row")!);
    expect(titleRow.getByRole("button", { name: "Change status: Todo" })).toBeTruthy();
    const details = within(within(region).getByRole("complementary", { name: "Ticket details" }));
    expect(details.getByText(/Feature/)).toBeTruthy();
    const header = within(region.querySelector<HTMLElement>("[data-surface-frame-row]")!);
    expect(header.getByTitle("High")).toBeTruthy();
    expect(header.getByTitle("Owner: navigator").textContent).toContain("navigator");
    expect(header.getByTitle(/^Updated /)).toBeTruthy();
    expect(header.getByRole("button", { name: "Edit ticket" })).toBeTruthy();
  });

  it("sets the description as paragraphs, one per authored line, and the criteria as a checklist", async () => {
    const region = await openInPanel(TITLE);
    const text = card(region).querySelector(".lens-board-detail-description")!;
    // The Markdown renderer arrives as its own chunk.
    await waitFor(() => expect([...text.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["Hard rule: Nexus is a broker.", "Design: specs/design.md"]));
    const criteria = within(region).getByRole("list", { name: "Acceptance criteria" });
    const lines = within(criteria).getAllByRole("listitem");
    expect(lines.map((line) => line.textContent)).toEqual(["Writes first", "Never stalls"]);
    expect(lines.map((line) => line.getAttribute("data-done"))).toEqual(["true", "false"]);
  });

  it("shows nothing but the meta line and the discussion for a task with only a title", async () => {
    const region = await openInPanel("Only a title");
    expect(within(region).getByRole("group", { name: "Ticket details" })).toBeTruthy();
    expect(card(region).querySelector(".lens-board-detail-description")).toBeNull();
    expect(within(region).queryByRole("list", { name: "Acceptance criteria" })).toBeNull();
    expect(within(region).queryByRole("list", { name: /^Subtasks/ })).toBeNull();
    expect(within(region).getByRole("region", { name: "Discussion" })).toBeTruthy();
  });

  it("lists the subtasks with status, number and progress, finished ones folded, before the discussion", async () => {
    const region = await openInPanel(TITLE);
    const list = within(region).getByRole("list", { name: "Subtasks of T-1" });
    expect(within(list).getAllByRole("listitem").map((line) => line.textContent)).toEqual(["T-2Child one"]);
    const bar = within(region).getByRole("progressbar", { name: "Subtasks of T-1 done" });
    expect([bar.getAttribute("aria-valuenow"), bar.getAttribute("aria-valuemax")]).toEqual(["1", "2"]);
    expect(bar.parentElement!.textContent).toBe("Subtasks1/2");
    fireEvent.click(within(region).getByRole("button", { name: "Show 1 finished subtask" }));
    expect(within(list).getAllByRole("listitem").map((line) => line.textContent)).toEqual(["T-2Child one", "T-3Child done"]);
    const comments = within(region).getByRole("region", { name: "Discussion" });
    expect(list.compareDocumentPosition(comments) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows six subtasks, then the rest on request", async () => {
    for (let n = 0; n < 8; n += 1) backend.table.set(`m${n}`, item(`m${n}`, { ref: `T-${20 + n}`, title: `More ${n}`, parent_id: "bare" }));
    const region = await openInPanel("Only a title");
    const list = within(region).getByRole("list", { name: "Subtasks of T-7" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(6);
    fireEvent.click(within(region).getByRole("button", { name: "Show 2 more subtasks" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(8);
  });

  it("opens a subtask in place as a full card, and its subtasks in turn, to any depth", async () => {
    const region = await openInPanel(TITLE);
    fireEvent.click(within(region).getByRole("button", { name: "Open Child one" }));
    await flush();
    const child = region.querySelector<HTMLElement>('.lens-task-open[data-depth="1"]')!;
    expect(within(child).getByRole("button", { name: "Change status: In Progress" })).toBeTruthy();
    expect(within(child).getByTitle("Type: Bug")).toBeTruthy();
    expect(within(child).getByRole("button", { name: "Edit" })).toBeTruthy();
    expect(within(child).getByRole("region", { name: "Discussion" })).toBeTruthy();
    fireEvent.click(within(child).getByRole("button", { name: "Open Grandchild" }));
    await flush();
    const grandchild = child.querySelector<HTMLElement>('.lens-task-open[data-depth="2"]')!;
    fireEvent.click(within(grandchild).getByRole("button", { name: "Open Great grandchild" }));
    await flush();
    const great = grandchild.querySelector<HTMLElement>('.lens-task-open[data-depth="3"]')!;
    expect(within(great).getByRole("button", { name: "Open Fourth level" })).toBeTruthy();
    // Closing a level closes what is inside it.
    fireEvent.click(within(child).getByRole("button", { name: "Close Grandchild" }));
    expect(region.querySelector('.lens-task-open[data-depth="2"]')).toBeNull();
  });

  it("past the nesting cap, opens the subtask on its own, where its path is the first line", async () => {
    taskTabs = true;
    const region = await openInPanel(TITLE);
    fireEvent.click(within(region).getByRole("button", { name: "Open Child one" }));
    await flush();
    fireEvent.click(within(region).getByRole("button", { name: "Open Grandchild" }));
    await flush();
    fireEvent.click(within(region).getByRole("button", { name: "Open Great grandchild" }));
    expect(openTask).toHaveBeenCalledWith("T-5");
    expect(region.querySelector('.lens-task-open[data-depth="3"]')).toBeNull();
    cleanup();
    // On its own (the detail companion): the path back to the root, each step openable.
    globalActionBoardSelection.write("h1");
    render(<Bridge><ActionBoardDetailSurface {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])} /></Bridge>);
    await flush();
    const path = within(screen.getByRole("navigation", { name: "Parent tasks" }));
    expect(path.getAllByRole("button").map((step) => step.textContent)).toEqual([`T-1${TITLE}`, "T-2Child one", "T-4Grandchild"]);
    fireEvent.click(path.getByRole("button", { name: "Open T-4 Grandchild" }));
    expect(openTask).toHaveBeenLastCalledWith("T-4");
  });
});

describe("changing the owner in place", () => {
  const companion = () => render(<Bridge><ActionBoardDetailSurface {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])} /></Bridge>);

  it("offers No owner even when there is nobody else to give the task to", async () => {
    globalActionBoardSelection.write("s");
    companion();
    await flush();
    fireEvent.keyDown(screen.getByRole("button", { name: "Change owner: navigator" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "No owner" }));
    await flush();
    expect(backend.table.get("s")!.assignee.id).toBe("");
    expect(screen.getByTitle("No owner")).toBeTruthy();
  });

  it("does not stay disabled on the next task when the task changes while a change is in flight", async () => {
    backend.table.set("other", item("other", { ref: "T-8", title: "Other owned", assignee: { type: "user", id: "pilot" } }));
    globalActionBoardSelection.write("s");
    companion();
    await flush();
    // The owner change is sent and never answered while the task changes.
    const invoke = window.lensElectron!.invoke;
    const sent: Array<() => void> = [];
    window.lensElectron!.invoke = ((command: string, args: Record<string, unknown>) => {
      if (command !== "board.item_update") return invoke(command, args);
      return new Promise((resolve) => sent.push(() => resolve(invoke(command, args))));
    }) as typeof invoke;
    fireEvent.keyDown(screen.getByRole("button", { name: "Change owner: navigator" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "No owner" }));
    await flush();
    expect(sent).toHaveLength(1);
    act(() => globalActionBoardSelection.write("other"));
    await flush();
    expect((screen.getByRole("button", { name: "Change owner: pilot" }) as HTMLButtonElement).disabled).toBe(false);
    window.lensElectron!.invoke = invoke;
    await act(async () => { for (const answer of sent) answer(); });
    await flush();
  });
});

describe("Move to Ideas from the ticket's own status menu", () => {
  const close = vi.fn();
  const companion = () => render(<Bridge><ActionBoardDetailSurface {...({ contract: { actions: { close } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])} /></Bridge>);

  it("does not unmount an unsent nested subtask draft when Ideas detaches it from the parent", async () => {
    backend.table.set("leaf", item("leaf", { ref: "T-20", title: "Leaf subtask", parent_id: "s" }));
    // Model production's atomic parent_id=null on a leaf's Ideas move.
    const invoke = window.lensElectron!.invoke;
    window.lensElectron!.invoke = ((command: string, args: Record<string, unknown>) => {
      const patch = args.patch as Record<string, unknown> | undefined;
      if (command === "board.item_update" && args.id === "leaf" && patch?.idea === true) {
        return invoke(command, { ...args, patch: { ...patch, parent_id: null } });
      }
      return invoke(command, args);
    }) as typeof invoke;
    globalActionBoardSelection.write("s");
    const { container } = companion();
    await flush();
    fireEvent.click(await screen.findByRole("button", { name: "Open Leaf subtask" }));
    const nested = container.querySelector<HTMLElement>('.lens-task-open[data-depth="1"]')!;
    fireEvent.click(within(nested).getByRole("button", { name: "update" }));
    const draft = await within(nested).findByRole("textbox", { name: "Write an update" }) as HTMLInputElement;
    fireEvent.change(draft, { target: { value: "Do not discard this leaf update" } });
    fireEvent.keyDown(within(nested).getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    await screen.findAllByRole("menuitem");
    const move = screen.queryByRole("menuitem", { name: "Move to Ideas" });
    if (move) {
      fireEvent.click(move);
      await flush();
    }
    expect((screen.getByRole("textbox", { name: "Write an update" }) as HTMLInputElement).value)
      .toBe("Do not discard this leaf update");
  });

  it("does not discard an unsent Discussion reply when moving to Ideas", async () => {
    close.mockClear();
    const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "bare" });
    await domain.appendComment(thread.id, { kind: "note", body: "Earlier comment" });
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    const label = /^Comment on /;
    const draft = await screen.findByRole("textbox", { name: label }) as HTMLTextAreaElement;
    fireEvent.change(draft, { target: { value: "This unsent reply must survive" } });
    expect(draft.value).toBe("This unsent reply must survive");
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move to Ideas" }));
    await flush();
    if (!globalActionBoardSelection.read()) {
      await act(async () => { globalActionBoardSelection.write("bare"); });
      await flush();
    }
    const reopened = await screen.findByRole("textbox", { name: label }) as HTMLTextAreaElement;
    expect(reopened.value).toBe("This unsent reply must survive");
  });

  it("does not discard an unsent Updates draft when moving to Ideas", async () => {
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Updates" }));
    fireEvent.click(screen.getByRole("button", { name: "update" }));
    const update = await screen.findByRole("textbox", { name: "Write an update" }) as HTMLInputElement;
    fireEvent.change(update, { target: { value: "Keep my progress update" } });
    expect(update.value).toBe("Keep my progress update");
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move to Ideas" }));
    await flush();
    // Move to Ideas refuses while an unsent Updates draft exists and preserves the typed text.
    expect(screen.getByRole("alert").textContent).toContain("Not moved to Ideas");
    if (!globalActionBoardSelection.read()) {
      await act(async () => { globalActionBoardSelection.write("bare"); });
      await flush();
    }
    if (!screen.queryByRole("textbox", { name: "Write an update" })) {
      fireEvent.click(screen.getByRole("button", { name: "Updates" }));
      if (!screen.queryByRole("textbox", { name: "Write an update" })) {
        fireEvent.click(screen.getByRole("button", { name: "update" }));
      }
    }
    const reopened = await screen.findByRole("textbox", { name: "Write an update" }) as HTMLInputElement;
    expect(reopened.value).toBe("Keep my progress update");
  });

  it("does not discard a hidden Activity Updates draft when moving to Ideas from Brief", async () => {
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Updates" }));
    fireEvent.click(screen.getByRole("button", { name: "update" }));
    const update = await screen.findByRole("textbox", { name: "Write an update" }) as HTMLInputElement;
    fireEvent.change(update, { target: { value: "Keep hidden tab draft" } });
    // Switch back to Brief before triggering Move to Ideas from the status menu.
    fireEvent.click(screen.getByRole("button", { name: "Brief" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move to Ideas" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Not moved to Ideas");
    fireEvent.click(screen.getByRole("button", { name: "Updates" }));
    const reopened = await screen.findByRole("textbox", { name: "Write an update" }) as HTMLInputElement;
    expect(reopened.value).toBe("Keep hidden tab draft");
  });

  it("does not discard an unsent Held findings draft when moving to Ideas", async () => {
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Updates" }));
    fireEvent.click(screen.getByRole("button", { name: "update" }));
    fireEvent.keyDown(screen.getByRole("button", { name: /^Update kind:/ }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Held/ }));
    const findings = await screen.findByRole("textbox", { name: "Held findings" }) as HTMLInputElement;
    fireEvent.change(findings, { target: { value: "Blocking selector bug" } });
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move to Ideas" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Not moved to Ideas");
    const reopened = await screen.findByRole("textbox", { name: "Held findings" }) as HTMLInputElement;
    expect(reopened.value).toBe("Blocking selector bug");
  });

  it("does not discard an old Discussion reply hidden by a blank new-thread composer", async () => {
    const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "bare" });
    await domain.appendComment(thread.id, { kind: "note", body: "Earlier comment" });
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    const label = /^Comment on /;
    const draft = await screen.findByRole("textbox", { name: label }) as HTMLTextAreaElement;
    fireEvent.change(draft, { target: { value: "Keep the old thread reply" } });
    expect(draft.value).toBe("Keep the old thread reply");
    fireEvent.click(screen.getByRole("button", { name: "New comment thread" }));
    expect(screen.queryByRole("textbox", { name: label })).toBeNull();
    expect((await screen.findByRole("textbox", { name: "First comment of a new comment thread" }) as HTMLTextAreaElement).value).toBe("");
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move to Ideas" }));
    await flush();
    if (!globalActionBoardSelection.read()) {
      await act(async () => { globalActionBoardSelection.write("bare"); });
      await flush();
    }
    const cancelNew = screen.queryByRole("button", { name: /cancel/i });
    if (cancelNew) fireEvent.click(cancelNew);
    const reopened = await screen.findByRole("textbox", { name: label }) as HTMLTextAreaElement;
    expect(reopened.value).toBe("Keep the old thread reply");
  });

  it("offers Move to Ideas after the columns, sends the row menu's write and keeps the ticket open with a notice", async () => {
    close.mockClear();
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    const items = (await screen.findAllByRole("menuitem")).map((node) => node.textContent);
    expect(items.at(-1)).toBe("Move to Ideas");
    expect(items).toContain("Backlog");
    expect(items).toContain("Close…");
    expect(items).not.toContain("In Progress");
    const move = screen.getByRole("menuitem", { name: "Move to Ideas" });
    expect(move.getAttribute("title")).toBe("Takes it off the board and out of every count");
    fireEvent.click(move);
    await flush();
    const update = backend.state.calls.filter((call) => call.command === "board.item_update").at(-1);
    expect(update?.args).toMatchObject({ id: "bare", patch: { idea: true } });
    expect(backend.table.get("bare")!.idea).toBe(true);
    // Off the board, but the open ticket stays open (no draft in it can be lost) and says so.
    expect(globalActionBoardSelection.read()).toBe("bare");
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByText("Moved to Ideas. It is off the board and out of every count.").getAttribute("role")).toBe("status");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("refuses Move to Ideas if the ticket changed project after the menu opened", async () => {
    close.mockClear();
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    await screen.findByRole("menuitem", { name: "Move to Ideas" });
    await act(async () => {
      await domain.updateActionItem("bare", { egregoreProjectId: "p2" });
    });
    await flush();
    expect(backend.table.get("bare")!.egregoreProjectId).toBe("p2");
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to Ideas" }));
    await flush();
    const moves = backend.state.calls.filter((call) =>
      call.command === "board.item_update" &&
      (call.args.patch as { idea?: boolean } | undefined)?.idea === true,
    );
    expect(moves).toEqual([]);
    expect(globalActionBoardSelection.read()).toBe("bare");
    expect(close).not.toHaveBeenCalled();
  });

  /** Hold every action_item_update until released; returns the release. */
  function holdUpdates() {
    const invoke = window.lensElectron!.invoke;
    const sent: Array<() => void> = [];
    window.lensElectron!.invoke = ((command: string, args: Record<string, unknown>) => {
      if (command !== "board.item_update") return invoke(command, args);
      return new Promise((resolve) => sent.push(() => resolve(invoke(command, args))));
    }) as typeof invoke;
    return {
      sent,
      release: async () => {
        window.lensElectron!.invoke = invoke;
        await act(async () => { for (const answer of sent) answer(); });
        await flush();
      },
    };
  }

  const ideaWrites = () => backend.state.calls.filter((call) =>
    call.command === "board.item_update" &&
    (call.args.patch as { idea?: boolean } | undefined)?.idea === true,
  );

  it("names the ticket's project as the expected one in the write", async () => {
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move to Ideas" }));
    await flush();
    expect(ideaWrites().at(-1)?.args).toMatchObject({ id: "bare", expectedProjectId: "p1" });
  });

  it("holds the status control busy while the move is in flight", async () => {
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    const held = holdUpdates();
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move to Ideas" }));
    await flush();
    expect(held.sent).toHaveLength(1);
    expect((screen.getByRole("button", { name: "Change status: Todo" }) as HTMLButtonElement).disabled).toBe(true);
    await held.release();
    expect((screen.getByRole("button", { name: "Change status: Todo" }) as HTMLButtonElement).disabled).toBe(false);
    expect(globalActionBoardSelection.read()).toBe("bare");
  });

  it("shows nothing on the ticket when the move lands on a later runtime visit", async () => {
    close.mockClear();
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    const held = holdUpdates();
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move to Ideas" }));
    await flush();
    expect(held.sent).toHaveLength(1);
    // Lens moves to a new runtime visit while the write is out.
    act(() => installLensRuntime(createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      comments: domainCommentsRuntime(),
      projects: { list: domain.listProjects } as unknown as ReturnType<typeof createTestRuntime>["projects"],
    })));
    await held.release();
    expect(globalActionBoardSelection.read()).toBe("bare");
    expect(close).not.toHaveBeenCalled();
    expect(screen.queryByText("Moved to Ideas. It is off the board and out of every count.")).toBeNull();
  });

  it("refuses the move while the ticket has unsaved edits, and keeps them", async () => {
    close.mockClear();
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await flush();
    fireEvent.change(screen.getByRole("textbox", { name: "Title" }), { target: { value: "Only a title, edited" } });
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move to Ideas" }));
    await flush();
    expect(ideaWrites()).toEqual([]);
    expect(screen.getByRole("alert").textContent).toBe("Not moved to Ideas: save or cancel your edits first.");
    expect((screen.getByRole("textbox", { name: "Title" }) as HTMLTextAreaElement).value).toBe("Only a title, edited");
    expect(globalActionBoardSelection.read()).toBe("bare");
    expect(close).not.toHaveBeenCalled();
  });

  it("refuses the move while a Discussion reply is unsent, and keeps the reply", async () => {
    close.mockClear();
    const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "bare" });
    await domain.appendComment(thread.id, { kind: "note", body: "Earlier comment" });
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    const reply = await screen.findByRole("textbox", { name: /^Comment on / }) as HTMLTextAreaElement;
    fireEvent.change(reply, { target: { value: "Not sent yet" } });
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move to Ideas" }));
    await flush();
    expect(ideaWrites()).toEqual([]);
    expect(screen.getByRole("alert").textContent).toBe("Not moved to Ideas: send or clear your Discussion reply first.");
    expect((screen.getByRole("textbox", { name: /^Comment on / }) as HTMLTextAreaElement).value).toBe("Not sent yet");
    expect(globalActionBoardSelection.read()).toBe("bare");
    expect(close).not.toHaveBeenCalled();
  });

  it("keeps the ticket open, reply and all, when a reply is typed while the move is out", async () => {
    close.mockClear();
    const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "bare" });
    await domain.appendComment(thread.id, { kind: "note", body: "Earlier comment" });
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    const held = holdUpdates();
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move to Ideas" }));
    await flush();
    expect(held.sent).toHaveLength(1);
    fireEvent.change(await screen.findByRole("textbox", { name: /^Comment on / }), { target: { value: "Typed while it was out" } });
    await held.release();
    expect(backend.table.get("bare")!.idea).toBe(true);
    expect(globalActionBoardSelection.read()).toBe("bare");
    expect(close).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox", { name: /^Comment on / }) as HTMLTextAreaElement).value).toBe("Typed while it was out");
    expect(screen.getByText("Moved to Ideas. It is off the board and out of every count.").getAttribute("role")).toBe("status");
  });

  it("moves only from the ticket's own detail: inline, a subtask's entry writes nothing and points there", async () => {
    backend.table.set("leaf", item("leaf", { ref: "T-20", title: "Leaf subtask", parent_id: "s" }));
    globalActionBoardSelection.write("s");
    const { container } = companion();
    await flush();
    fireEvent.click(await screen.findByRole("button", { name: "Open Leaf subtask" }));
    const nested = container.querySelector<HTMLElement>('.lens-task-open[data-depth="1"]')!;
    fireEvent.keyDown(within(nested).getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move to Ideas" }));
    await flush();
    expect(ideaWrites()).toEqual([]);
    expect(backend.table.get("leaf")!.idea).toBe(false);
    expect(within(nested).getByText(
      "To move T-20 to Ideas, open it on its own: here it would leave this story and close this card.",
    ).getAttribute("role")).toBe("status");
    expect(container.querySelector('.lens-task-open[data-depth="1"]')).toBe(nested);
  });

  it("is not offered for a ticket that is already an idea", async () => {
    backend.table.set("bare", item("bare", { ref: "T-7", title: "Only a title", updatedAt: 5, idea: true }));
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status: Todo" }), { key: "Enter" });
    await screen.findAllByRole("menuitem");
    expect(screen.queryByRole("menuitem", { name: "Move to Ideas" })).toBeNull();
  });
});

describe("the same card on every surface", () => {
  const expectCard = (root: HTMLElement) => {
    const open = card(root);
    expect(open).toBeTruthy();
    expect(within(open).getAllByRole("group", { name: "Ticket details" }).length).toBeGreaterThan(0);
    expect(within(open).getByRole("list", { name: "Subtasks of T-1" })).toBeTruthy();
    expect(within(open).getByRole("list", { name: "Acceptance criteria" })).toBeTruthy();
  };

  it.each(["list", "kanban"] as const)("the Overview panel (%s)", async (view) => {
    window.localStorage.setItem(PANEL_VIEW, view);
    expectCard(await openInPanel(TITLE));
  });

  it.each(["list", "kanban"] as const)("the project tab (%s)", async (view) => {
    render(<Bridge><ActionBoardProjectView projectId="p1" projectName="Project One" /></Bridge>);
    await flush();
    if (view === "kanban") fireEvent.click(screen.getByRole("button", { name: /Board/ }));
    const opened = await screen.findByRole("button", { name: opener(TITLE) });
    fireEvent.click(opened, { ctrlKey: true });
    await flush();
    expectCard(screen.getByRole("dialog"));
    // The row or card is outlined, never expanded in place.
    expect(opened.getAttribute("data-selected")).toBe("true");
    expect(opened.querySelector(".lens-task-open")).toBeNull();
  });

  it("the detail companion, which carries the title itself", async () => {
    globalActionBoardSelection.write("s");
    render(<Bridge><ActionBoardDetailSurface {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])} /></Bridge>);
    await flush();
    expectCard(document.body);
    expect(screen.getByRole("heading", { name: TITLE })).toBeTruthy();
  });
});

describe("the card as designed", () => {
  it("draws an empty discussion as one reply row: field, recipient and send on one line, no heading", async () => {
    const region = await openInPanel("Only a title");
    const comments = within(region).getByRole("region", { name: /^(Task|Ticket) comments$/ });
    // No visible heading: only the spoken one (where focus returns on recovery).
    expect(comments.querySelector(".lens-comments-card-head")).toBeNull();
    expect(within(comments).getByRole("heading", { name: "Discuss" }).className).toContain("lens-comments-sr-only");
    const rows = comments.querySelectorAll(".lens-comments-reply-row");
    expect(rows).toHaveLength(1);
    expect(within(rows[0] as HTMLElement).getByRole("textbox", { name: "Start a comment thread" })).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByRole("button", { name: "Save comment" })).toBeTruthy();
  });

  // Adapted: a Board card never opens in place, so its
  // four-subtask cut is gone; opened from a card, the ticket shows six, as everywhere.
  it("shows six subtasks of a ticket opened from a Board card before the rest", async () => {
    for (let n = 0; n < 8; n += 1) backend.table.set(`m${n}`, item(`m${n}`, { ref: `T-${20 + n}`, title: `More ${n}`, parent_id: "bare" }));
    window.localStorage.setItem(PANEL_VIEW, "kanban");
    const region = await openInPanel("Only a title");
    const list = within(region).getByRole("list", { name: "Subtasks of T-7" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(6);
    fireEvent.click(within(region).getByRole("button", { name: "Show 2 more subtasks" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(8);
  });

  it("names finished subtasks as done", async () => {
    const region = await openInPanel(TITLE);
    expect(within(region).getByRole("button", { name: "Show 1 finished subtask" }).textContent).toBe("1 done");
  });
});

describe("editing in place (Operator: Edit makes the content editable, it does not load another look)", () => {
  async function editStory() {
    const region = await openInPanel(TITLE);
    const open = card(region);
    fireEvent.click(within(region).getByRole("button", { name: "Edit ticket" }));
    return { region, open };
  }

  it("keeps the card: its meta line, subtasks and discussion stay, the title and description become editable where they stand", async () => {
    const { region, open } = await editStory();
    expect(card(region)).toBe(open);
    expect(open.getAttribute("data-editing")).toBe("inline");
    expect(within(open).getAllByRole("group", { name: "Ticket details" }).length).toBeGreaterThan(0);
    expect(within(open).getByRole("list", { name: "Subtasks of T-1" })).toBeTruthy();
    expect(within(open).getByRole("region", { name: "Discussion" })).toBeTruthy();
    expect((within(open).getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe(TITLE);
    expect((within(open).getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement).value)
      .toBe("Hard rule: Nexus is a broker.\nDesign: specs/design.md");
    expect((within(open).getByRole("textbox", { name: "Acceptance criteria" }) as HTMLTextAreaElement).value)
      .toBe("- [x] Writes first\n- [ ] Never stalls");
    expect(within(open).queryByRole("tab")).toBeNull();
    const actions = within(within(open).getByRole("group", { name: "Edit in place" }));
    expect((actions.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    expect(actions.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(actions.getByRole("button", { name: "More fields" })).toBeTruthy();
  });

  it("saves through the board's item update, then reads again", async () => {
    const { open } = await editStory();
    fireEvent.change(within(open).getByRole("textbox", { name: "Title" }), { target: { value: "Hooks redesign, shorter" } });
    fireEvent.change(within(open).getByRole("textbox", { name: "Description" }), { target: { value: "One line now" } });
    const before = backend.state.updateCalls.length;
    fireEvent.click(within(open).getByRole("button", { name: "Save" }));
    await flush();
    expect(backend.state.updateCalls.length).toBe(before + 1);
    expect(backend.state.updateCalls.at(-1)).toMatchObject({ id: "s", patch: { title: "Hooks redesign, shorter", description: "One line now" } });
    expect(backend.table.get("s")!.title).toBe("Hooks redesign, shorter");
    expect(within(open).queryByRole("textbox", { name: "Description" })).toBeNull();
    expect([...open.querySelectorAll(".lens-board-detail-description p")].map((p) => p.textContent)).toEqual(["One line now"]);
  });

  it("saves with Ctrl+S from a field", async () => {
    const { open } = await editStory();
    const field = within(open).getByRole("textbox", { name: "Description" });
    fireEvent.change(field, { target: { value: "Saved by key" } });
    fireEvent.keyDown(field, { key: "s", ctrlKey: true });
    await flush();
    expect(backend.table.get("s")!.description).toBe("Saved by key");
  });

  it("Cancel, or Escape in a field (asking first when text would be lost), restores the card as it was and writes nothing", async () => {
    const { region, open } = await editStory();
    const before = backend.state.updateCalls.length;
    fireEvent.change(within(open).getByRole("textbox", { name: "Description" }), { target: { value: "Thrown away" } });
    fireEvent.click(within(open).getByRole("button", { name: "Cancel" }));
    expect(within(open).queryByRole("textbox", { name: "Description" })).toBeNull();
    expect([...open.querySelectorAll(".lens-board-detail-description p")].map((p) => p.textContent))
      .toEqual(["Hard rule: Nexus is a broker.", "Design: specs/design.md"]);
    fireEvent.click(within(region).getByRole("button", { name: "Edit ticket" }));
    fireEvent.change(within(open).getByRole("textbox", { name: "Title" }), { target: { value: "Also thrown away" } });
    fireEvent.keyDown(within(open).getByRole("textbox", { name: "Title" }), { key: "Escape" });
    // Unsaved text: Escape asks; Keep editing keeps it, Discard throws it away.
    fireEvent.click(within(open).getByRole("button", { name: "Keep editing" }));
    expect((within(open).getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe("Also thrown away");
    fireEvent.keyDown(within(open).getByRole("textbox", { name: "Title" }), { key: "Escape" });
    fireEvent.click(within(open).getByRole("button", { name: "Discard" }));
    expect(within(open).queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(region.querySelector(".lens-board-detail-title")!.textContent).toBe(TITLE);
    await flush();
    expect(backend.state.updateCalls.length).toBe(before);
    expect(backend.table.get("s")!.description).toBe("Hard rule: Nexus is a broker.\nDesign: specs/design.md");
  });

  it("puts Cancel and Save right under the edited text, there at once, and Escape on untouched text cancels at once", async () => {
    const { open } = await editStory();
    const actions = within(open).getByRole("group", { name: "Edit in place" });
    const description = within(open).getByRole("textbox", { name: "Description" });
    const criteria = within(open).getByRole("textbox", { name: "Acceptance criteria" });
    expect(description.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(criteria.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(actions.closest(".lens-task-edit-bar")).toBeTruthy();
    expect(within(actions).getByRole("button", { name: "Cancel" }).className).toContain("lens-task-cancel");
    expect((within(actions).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(false);
    // The meta line no longer carries the edit actions or the pencil while editing.
    const meta = within(open).getAllByRole("group", { name: "Ticket details" })[0]!;
    expect(within(meta).queryByRole("button", { name: /^(Save|Cancel|Edit)$/ })).toBeNull();
    fireEvent.keyDown(description, { key: "Escape" });
    expect(within(open).queryByRole("button", { name: "Discard" })).toBeNull();
    expect(within(open).queryByRole("textbox", { name: "Description" })).toBeNull();
  });

  it("keeps the rarely used fields one click away, in the full form", async () => {
    const { open } = await editStory();
    fireEvent.click(within(open).getByRole("button", { name: "More fields" }));
    expect(within(open).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Details", "Planning", "Links", "More"]);
  });
});

describe("the rest of the design", () => {
  it("adds a subtask from the quiet + at the end of the Subtasks head", async () => {
    const region = await openInPanel(TITLE);
    fireEvent.click(within(region).getByRole("button", { name: "Add subtask to T-1" }));
    const field = within(region).getByRole("textbox", { name: "Subtask title" });
    fireEvent.change(field, { target: { value: "Write the cursor file" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await flush();
    const added = [...backend.table.values()].find((row) => row.title === "Write the cursor file");
    expect(added?.parent_id).toBe("s");
    expect(within(region).queryByRole("textbox", { name: "Subtask title" })).toBeNull();
  });

  it("offers no + on a subtask (the board stores one level)", async () => {
    const region = await openInPanel(TITLE);
    fireEvent.click(within(region).getByRole("button", { name: "Open Child one" }));
    await flush();
    const child = region.querySelector<HTMLElement>('.lens-task-open[data-depth="1"]')!;
    expect(within(child).queryByRole("button", { name: /^Add subtask/ })).toBeNull();
  });

  it("marks a closed story's row with its subtasks done out of total", async () => {
    render(<Bridge><Panel /></Bridge>);
    const row = await screen.findByRole("button", { name: opener(TITLE) });
    const mark = row.querySelector<HTMLElement>(".lens-abl-sub > span")!;
    expect(mark.title).toBe("1 of 2 subtasks done");
    expect(mark.textContent).toBe("1/2");
  });

  it("draws the status ring in the ticket identity beside the status chip", async () => {
    const region = await openInPanel(TITLE);
    const identity = region.querySelector(".ticket-identity");
    expect(identity?.querySelector("svg.lens-board-status-ring")).toBeTruthy();
    const chip = within(region).getByRole("button", { name: "Change status: Todo" });
    expect(chip.querySelector(".lens-project-action-dot")).toBeTruthy();
  });

  it("on its own, shows the story first, with its subtasks done out of total", async () => {
    globalActionBoardSelection.write("c1");
    render(<Bridge><ActionBoardDetailSurface {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])} /></Bridge>);
    await flush();
    const path = screen.getByRole("navigation", { name: "Parent tasks" });
    expect(path.querySelector(".lens-task-path-progress")!.textContent).toBe("1/2");
    const heading = screen.getByRole("heading", { name: "Child one" });
    expect(path.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
