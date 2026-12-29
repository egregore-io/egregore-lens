// @vitest-environment jsdom
// One open-task card on every surface that opens a task (the Overview's
// Action Board panel, the project tab's List rows and Board cards, the
// detail companion): the meta line, the description, acceptance criteria and
// subtasks when present, then the discussion. A subtask is a full card: it
// opens in place with the same component, and its own subtasks open in turn.
// Store, decoder and bridge are real; the fake backend is behind lensElectron.
import * as ticketNavigation from "@/plugin/ticketOpenDoor";
import { expectDiscussionMarkdown, markdownFollowup, discussionVerification } from "@/runtime/agui/__tests__/discussionMarkdown";
import { openStages } from "@/testing/boardTickets";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useMemo, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { createActionBoardProjectIntegration } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { globalActionBoardSelection, resetProjectTabBoardScopesForTest } from "@/ui/extensions/action-board/actionBoardStore";
import { ActionBoardDetailSurface, ActionBoardProjectView, ActionBoardTicketDetail } from "@/ui/extensions/action-board/ActionBoardSurface";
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

/** The ticket on its own page. */
async function openPage(title: string) {
  const { id } = [...backend.table.values()].find((row) => row.title === title)!;
  const { container } = render(<Bridge><ActionBoardTicketDetail taskId={id} onClose={vi.fn()} /></Bridge>);
  await flush();
  return container;
}

/** What the ticket's own menu offers. */
async function inMenu(name: string) {
  fireEvent.keyDown(screen.getByRole("button", { name: "More ticket actions" }), { key: "Enter" });
  return screen.findByRole("menuitem", { name });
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

  it("opens under its whole title, says how it stands, and marks its row", async () => {
    const region = await openInPanel(TITLE);
    expect(screen.getByRole("button", { name: opener(TITLE) }).getAttribute("data-selected")).toBe("true");
    expect(within(region).getByRole("heading", { name: TITLE })).toBeTruthy();
    const stands = within(region).getByRole("group", { name: "How it stands" });
    expect(stands.textContent).toContain("Todo");
    expect(stands.textContent).toContain("navigator");
    expect(within(region).getByRole("button", { name: "Edit ticket" })).toBeTruthy();
  });

  it("sets the description as paragraphs, one per authored line, and the criteria as a checklist", async () => {
    const page = within(await openPage(TITLE));
    // The Markdown renderer arrives as its own chunk.
    for (const line of ["Hard rule: Nexus is a broker.", "Design: specs/design.md"])
      expect((await page.findByText(line)).closest("p")!.textContent).toBe(line);
    const lines = within(page.getByRole("list", { name: "Acceptance criteria" })).getAllByRole("listitem");
    expect(lines.map((line) => line.textContent)).toEqual(["Writes first", "Never stalls"]);
    expect(lines.map((line) => line.hasAttribute("data-done"))).toEqual([true, false]);
  });

  it("has no empty places for a ticket with only a title", async () => {
    const page = within(await openPage("Only a title"));
    expect(page.getByRole("button", { name: "Say what it is about" })).toBeTruthy();
    expect(page.queryByRole("list", { name: "Acceptance criteria" })).toBeNull();
    expect(page.queryByRole("region", { name: "Subtasks" })).toBeNull();
    expect(page.getByRole("region", { name: /^(Task|Ticket) comments$/ })).toBeTruthy();
  });

  it("lists the subtasks with how many are done", async () => {
    const subtasks = within(await openPage(TITLE)).getByRole("region", { name: "Subtasks" });
    expect(subtasks.textContent).toContain("Subtasks, 1 of 2 done");
    expect(within(subtasks).getAllByRole("listitem").map((line) => line.textContent)).toEqual(["Child done", "Child one"]);
  });

  it("shows a few subtasks, then the rest on request", async () => {
    for (let n = 0; n < 11; n += 1) backend.table.set(`m${n}`, item(`m${n}`, { ref: `T-${20 + n}`, title: `More ${n}`, parent_id: "bare" }));
    const subtasks = within(within(await openPage("Only a title")).getByRole("region", { name: "Subtasks" }));
    const first = subtasks.getAllByRole("listitem").length;
    expect(first).toBeLessThan(11);
    fireEvent.click(subtasks.getByRole("button", { name: `${11 - first} more` }));
    expect(subtasks.getAllByRole("listitem")).toHaveLength(11);
  });

  it("opens a subtask as a ticket of its own", async () => {
    taskTabs = true;
    const page = within(await openPage(TITLE));
    fireEvent.click(page.getByRole("button", { name: "Child one" }));
    expect(openTask).toHaveBeenCalledWith("T-2");
  });
});

describe("changing the owner in place", () => {
  const companion = () => render(<Bridge><ActionBoardDetailSurface {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])} /></Bridge>);

  it("offers Nobody even when there is nobody else to give the task to", async () => {
    globalActionBoardSelection.write("s");
    companion();
    await flush();
    fireEvent.keyDown(screen.getByRole("button", { name: "Change owner: navigator" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Nobody" }));
    await flush();
    expect(backend.table.get("s")!.assignee.id).toBe("");
    expect(screen.getByRole("button", { name: "Change owner: nobody" })).toBeTruthy();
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
    fireEvent.click(await screen.findByRole("menuitem", { name: "Nobody" }));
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

describe("Move to Ideas from the ticket's own menu", () => {
  const close = vi.fn();
  const companion = () => render(<Bridge><ActionBoardDetailSurface {...({ contract: { actions: { close } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])} /></Bridge>);

  it("does not discard an unsent Discussion reply when moving to Ideas", async () => {
    close.mockClear();
    const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "bare" });
    await domain.appendComment(thread.id, { kind: "note", body: "Earlier comment" });
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    const label = /^Comment on /;
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    const draft = await screen.findByRole("textbox", { name: label }) as HTMLTextAreaElement;
    fireEvent.change(draft, { target: { value: "This unsent reply must survive" } });
    expect(draft.value).toBe("This unsent reply must survive");
    fireEvent.click(await inMenu("Move to Ideas"));
    await flush();
    if (!globalActionBoardSelection.read()) {
      await act(async () => { globalActionBoardSelection.write("bare"); });
      await flush();
    }
    const reopened = await screen.findByRole("textbox", { name: label }) as HTMLTextAreaElement;
    expect(reopened.value).toBe("This unsent reply must survive");
  });

  it.each(["Updates", "Comments"])("does not discard unsent progress when moving to Ideas from %s", async (shown) => {
    render(<Bridge><ActionBoardTicketDetail taskId="bare" onClose={close} /></Bridge>);
    await flush();
    const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    const progress = () => screen.getByRole("textbox", { name: "Add progress" }) as HTMLTextAreaElement;
    press("Updates");
    fireEvent.change(progress(), { target: { value: "Keep my progress" } });
    fireEvent.keyDown(screen.getByRole("button", { name: /^Kind of progress:/ }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Sent back" }));
    fireEvent.change(screen.getByRole("textbox", { name: "What was found" }), { target: { value: "Blocking selector" } });
    press(shown);
    fireEvent.click(await inMenu("Move to Ideas"));
    await flush();
    press("Updates");
    expect(progress().value).toBe("Keep my progress");
    expect((screen.getByRole("textbox", { name: "What was found" }) as HTMLInputElement).value).toBe("Blocking selector");
  });

  it("sends the row menu's write and keeps the ticket open with a notice", async () => {
    close.mockClear();
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    fireEvent.click(await inMenu("Move to Ideas"));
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
    await inMenu("Move to Ideas");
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
    fireEvent.click(await inMenu("Move to Ideas"));
    await flush();
    expect(ideaWrites().at(-1)?.args).toMatchObject({ id: "bare", expectedProjectId: "p1" });
  });

  it("holds the status control busy while the move is in flight", async () => {
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    const held = holdUpdates();
    fireEvent.click(await inMenu("Move to Ideas"));
    await flush();
    expect(held.sent).toHaveLength(1);
    expect((screen.getByRole("button", { name: /^Change status: / }) as HTMLButtonElement).disabled).toBe(true);
    await held.release();
    expect((screen.getByRole("button", { name: /^Change status: / }) as HTMLButtonElement).disabled).toBe(false);
    expect(globalActionBoardSelection.read()).toBe("bare");
  });

  it("shows nothing on the ticket when the move lands on a later runtime visit", async () => {
    close.mockClear();
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    const held = holdUpdates();
    fireEvent.click(await inMenu("Move to Ideas"));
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
    fireEvent.click(await inMenu("Move to Ideas"));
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
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    const reply = await screen.findByRole("textbox", { name: /^Comment on / }) as HTMLTextAreaElement;
    fireEvent.change(reply, { target: { value: "Not sent yet" } });
    fireEvent.click(await inMenu("Move to Ideas"));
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
    fireEvent.click(await inMenu("Move to Ideas"));
    await flush();
    expect(held.sent).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    fireEvent.change(await screen.findByRole("textbox", { name: /^Comment on / }), { target: { value: "Typed while it was out" } });
    await held.release();
    expect(backend.table.get("bare")!.idea).toBe(true);
    expect(globalActionBoardSelection.read()).toBe("bare");
    expect(close).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox", { name: /^Comment on / }) as HTMLTextAreaElement).value).toBe("Typed while it was out");
    expect(screen.getByText("Moved to Ideas. It is off the board and out of every count.").getAttribute("role")).toBe("status");
  });

  it("is not offered for a ticket that is already an idea", async () => {
    backend.table.set("bare", item("bare", { ref: "T-7", title: "Only a title", updatedAt: 5, idea: true }));
    globalActionBoardSelection.write("bare");
    companion();
    await flush();
    expect(await inMenu("Move to To do")).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Move to Ideas" })).toBeNull();
  });
});

describe("the same card on every surface", () => {
  const expectCard = (root: HTMLElement) => {
    const page = within(root.querySelector<HTMLElement>("[data-ticket-halves]")!);
    expect(page.getByRole("heading", { name: TITLE })).toBeTruthy();
    expect(page.getByRole("region", { name: "Subtasks" })).toBeTruthy();
    expect(page.getByRole("list", { name: "Acceptance criteria" })).toBeTruthy();
  };

  it.each(["list", "kanban"] as const)("the Overview panel (%s)", async (view) => {
    window.localStorage.setItem(PANEL_VIEW, view);
    expectCard(await openInPanel(TITLE));
  });

  it.each(["list", "kanban"] as const)("the project tab (%s)", async (view) => {
    render(<Bridge><ActionBoardProjectView projectId="p1" projectName="Project One" /></Bridge>);
    await flush();
    if (view === "kanban") {
      fireEvent.click(screen.getByRole("button", { name: "Kanban" }));
      openStages();
    }
    const opened = await screen.findByRole("button", { name: opener(TITLE) });
    fireEvent.click(opened, { ctrlKey: true });
    await flush();
    expectCard(screen.getByRole("dialog"));
    // The row or card is outlined, never expanded in place.
    expect(opened.getAttribute("data-selected")).toBe("true");
    expect(opened.querySelector(".lens-task-open")).toBeNull();
  });

  it("the ticket on its own", async () => {
    render(<Bridge><ActionBoardTicketDetail taskId="s" onClose={vi.fn()} /></Bridge>);
    await flush();
    expectCard(document.body);
  });
});

describe("editing in place", () => {
  const field = (name: string) => screen.getByRole("textbox", { name }) as HTMLTextAreaElement;
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  async function editStory() {
    await openPage(TITLE);
    press("Edit");
  }

  it("keeps the ticket: its subtasks and comments stay, the texts become editable where they stand", async () => {
    await editStory();
    expect(screen.getByRole("region", { name: "Subtasks" })).toBeTruthy();
    expect(screen.getByRole("region", { name: /^(Task|Ticket) comments$/ })).toBeTruthy();
    expect(field("Title").value).toBe(TITLE);
    expect(field("Description").value).toBe("Hard rule: Nexus is a broker.\nDesign: specs/design.md");
    expect(field("Acceptance criteria").value).toBe("- [x] Writes first\n- [ ] Never stalls");
    expect(screen.queryByRole("tab")).toBeNull();
    for (const name of ["Done", "Cancel", "More fields"]) expect(screen.getByRole("button", { name })).toBeTruthy();
  });

  it("saves through the board's item update, then reads again", async () => {
    await editStory();
    fireEvent.change(field("Title"), { target: { value: "Hooks redesign, shorter" } });
    fireEvent.change(field("Description"), { target: { value: "One line now" } });
    const before = backend.state.updateCalls.length;
    press("Done");
    await flush();
    expect(backend.state.updateCalls.length).toBe(before + 1);
    expect(backend.state.updateCalls.at(-1)).toMatchObject({ id: "s", patch: { title: "Hooks redesign, shorter", description: "One line now" } });
    expect(screen.queryByRole("textbox", { name: "Description" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Hooks redesign, shorter" })).toBeTruthy();
    expect(await screen.findByText("One line now")).toBeTruthy();
  });

  it("saves with Ctrl+S from a field", async () => {
    await editStory();
    fireEvent.change(field("Description"), { target: { value: "Saved by key" } });
    fireEvent.keyDown(field("Description"), { key: "s", ctrlKey: true });
    await flush();
    expect(backend.table.get("s")!.description).toBe("Saved by key");
  });

  it.each(["Cancel", "Escape"])("%s asks first when text would be lost, and writes nothing", async (way) => {
    await editStory();
    const before = backend.state.updateCalls.length;
    const leave = () => way === "Cancel" ? press("Cancel") : fireEvent.keyDown(field("Title"), { key: "Escape" });
    fireEvent.change(field("Title"), { target: { value: "Thrown away" } });
    leave();
    press("Keep editing");
    expect(field("Title").value).toBe("Thrown away");
    leave();
    press("Discard");
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(screen.getByRole("heading", { name: TITLE })).toBeTruthy();
    await flush();
    expect(backend.state.updateCalls.length).toBe(before);
    expect(backend.table.get("s")!.title).toBe(TITLE);
  });

  it("Escape on untouched text ends it at once", async () => {
    await editStory();
    fireEvent.keyDown(field("Description"), { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Description" })).toBeNull();
  });

  it("keeps the rarely used fields one click away, in the full form", async () => {
    await editStory();
    press("More fields");
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Details", "Planning", "Links", "More"]);
  });
});

describe("the rest of the design", () => {
  it("adds a subtask from what can be attached", async () => {
    await openPage(TITLE);
    fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Subtask" }));
    const form = screen.getByRole("form", { name: "Subtask" });
    fireEvent.change(within(form).getByRole("textbox"), { target: { value: "Write the cursor file" } });
    fireEvent.submit(form);
    await flush();
    const added = [...backend.table.values()].find((row) => row.title === "Write the cursor file");
    expect(added?.parent_id).toBe("s");
  });

  it("marks a closed story's row with its subtasks done out of total", async () => {
    render(<Bridge><Panel /></Bridge>);
    const row = await screen.findByRole("button", { name: opener(TITLE) });
    const mark = row.querySelector<HTMLElement>(".lens-abl-sub > span")!;
    expect(mark.title).toBe("1 of 2 subtasks done");
    expect(mark.textContent).toBe("1/2");
  });

  it("on its own, shows the story first, with its subtasks done out of total", async () => {
    render(<Bridge><ActionBoardTicketDetail taskId="c1" onClose={vi.fn()} /></Bridge>);
    await flush();
    const story = screen.getByRole("button", { name: /^Part of T-1, / });
    expect(story.textContent).toContain("1 of 2 done");
    const heading = screen.getByRole("heading", { name: "Child one" });
    expect(story.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
