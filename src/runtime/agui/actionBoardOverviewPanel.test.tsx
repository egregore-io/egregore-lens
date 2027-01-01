// @vitest-environment jsdom
// The Overview's Action Board panel through the REAL path: the real bento
// (`ProjectIntegrationBento`) renders the real Action Board contribution,
// whose cards read the real store (track cache, decoder and bridge real; the
// fake backend behind lensElectron). A card expands its task IN PLACE: the
// same detail panel the project tab mounts (details and comment threads,
// over the same comments port), right under its own row or card. Its
// open task is the panel's own in-memory state per project: never the
// project tab's scope, never the global `selected` key. Its view (List or
// Board) is the panel's own stored choice, apart from the tab's and the
// global board's views. Only workbench chrome is stubbed.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useMemo, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT, toDateKey } from "@/ui/extensions/action-board/actionBoardModel";
import { createActionBoardProjectIntegration } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { resetProjectTabBoardScopesForTest } from "@/ui/extensions/action-board/actionBoardStore";
import {
  ActionBoardDetailSurface,
  ActionBoardHeaderControls,
  ActionBoardProjectView,
  ActionBoardSurface,
} from "@/ui/extensions/action-board/ActionBoardSurface";
import { registerTicketPopupOverlay } from "@/ui/extensions/action-board/ActionBoardTicketPopup";
import { resetTicketOpenForTest } from "@/ui/extensions/action-board/actionBoardTicketOpen";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { ProjectIntegrationBento } from "@/ui/extensions/projects-dashboard/ProjectIntegrationBento";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import * as domain from "../implementations/tauriDomains";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "./__tests__/fakeActionItemsBackend";

const navigateTo = vi.fn();
const openSurface = vi.fn();
const closeRegion = vi.fn();

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useNavigation: () => ({ to: navigateTo, record: vi.fn() }),
  useLayoutPortOptional: () => ({ closeRegion }), useLayoutOnPress: () => ({ closeRegion }),
  useOpenExtensionSurface: () => openSurface,
  getMessages: async () => [],
}));

const backend = createFakeActionItemsBackend();
const GLOBAL_SELECTED = "lens:extension:action-board:selected";

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}<OverlayHost /></>;
}

function item(id: string, patch: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    title: id,
    project: "Project One",
    egregoreProjectId: "p1",
    createdAt: 1,
    updatedAt: 1,
    ...patch,
    metadata: {},
  } as PersistedActionItem;
}

/** The Overview's Action Board panel as the project page mounts it, with its own selection and Go to. */
function Panel({ initiallyExpanded = false, onGoTo = vi.fn() }: { initiallyExpanded?: boolean; onGoTo?: (id: string | null) => void }) {
  const contract = useMemo(() => createActionBoardProjectIntegration(), []);
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  return (
    <div data-testid="overview-panel">
      <ProjectIntegrationBento
        state={{ status: "ready", pluginId: "lens.action-board", version: "1", contract }}
        expanded={expanded}
        projectId="p1"
        runtimeLinks={[]}
        selectedId={selectedId}
        onSelect={setSelectedId}
        onToggle={() => setExpanded((current) => !current)}
        onNavigate={navigateTo}
        onGoTo={onGoTo}
      />
    </div>
  );
}

function GlobalBoard() {
  const [params, setParams] = useState<Record<string, unknown>>({});
  const update = (patch: Record<string, unknown>) => setParams((current) => ({ ...current, ...patch }));
  const props = {
    contract: { params, capabilities: { layout: { available: true } }, actions: { updateParams: update, close: vi.fn() } },
    pane: { params },
    updateParams: update,
  };
  return (
    <div data-testid="global-board">
      {/* The pane header's controls, on the same pane params. */}
      <ActionBoardHeaderControls {...(props as unknown as Parameters<typeof ActionBoardHeaderControls>[0])} />
      <ActionBoardSurface {...(props as unknown as Parameters<typeof ActionBoardSurface>[0])} />
    </div>
  );
}

function GlobalDetail() {
  return (
    <div data-testid="global-detail">
      <ActionBoardDetailSurface
        {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])}
      />
    </div>
  );
}

function Tab() {
  return (
    <div data-testid="project-tab">
      <ActionBoardProjectView projectId="p1" projectName="Project One" />
    </div>
  );
}

const panel = () => within(screen.getByTestId("overview-panel"));
const tab = () => within(screen.getByTestId("project-tab"));
// The open task's region, named by its row (the task's title).
const panelDetail = () => panel().queryByRole("region", { name: /^(Wire it|Ship it)$/ });
const taskHeading = (root: ReturnType<typeof within>, title: string) => root.getByRole("heading", { name: title });

async function flush() {
  await act(async () => {
    for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  resetProjectTabBoardScopesForTest();
  resetTicketOpenForTest();
  registerTicketPopupOverlay();
  backend.install();
  navigateTo.mockClear();
  openSurface.mockClear();
  closeRegion.mockClear();
  installLensRuntime(
    createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      comments: domainCommentsRuntime(),
      projects: { list: domain.listProjects } as unknown as ReturnType<typeof createTestRuntime>["projects"],
    }),
  );
  backend.table.set("a1", item("a1", { ref: "T-1", title: "Wire it", updatedAt: 3 }));
  backend.table.set("a2", item("a2", { ref: "T-2", title: "Ship it", status: "in_progress", updatedAt: 2 }));
  backend.table.set("x1", item("x1", { ref: "T-3", title: "Other project", egregoreProjectId: "p2", project: "Project Two" }));
});

afterEach(async () => {
  cleanup();
  resetTicketOpenForTest();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

// The panel is a list only and a click opens the ticket in the right rail
//; with no workbench layout here, in the pop-up (the same
// ticket component). The row stays a row, outlined. Its in-place expansion,
// List/Board/Calendar views, card status chip and card drag are gone.
describe("Overview Action Board panel: a list that opens tickets outside itself", () => {
  const row = (title: string, ref: string) => panel().findByRole("button", { name: `Open ${ref} ${title}` });

  it.each([["collapsed rows", false], ["expanded", true]] as const)(
    "opens a clicked ticket in the pop-up, outlined in the list, and leaves the page where it is (%s)",
    async (_label, initiallyExpanded) => {
      render(<Bridge><Panel initiallyExpanded={initiallyExpanded} /></Bridge>);
      const opened = await row("Ship it", "T-2");
      fireEvent.click(opened, { ctrlKey: true });
      const popup = await screen.findByRole("dialog");
      expect(taskHeading(within(popup), "Ship it")).toBeTruthy();
      expect(await within(popup).findByRole("region", { name: "Discussion" })).toBeTruthy();
      expect(opened.getAttribute("data-selected")).toBe("true");
      expect(panelDetail()).toBeNull();
      expect(navigateTo).not.toHaveBeenCalled();
      expect(openSurface).not.toHaveBeenCalled();
      // No view switch in its header.
      expect(within(screen.getByTestId("overview-panel").querySelector("header")!).queryByRole("button", { name: /^(List|Board) view$/ })).toBeNull();
    },
  );

  it("closes a Ready ticket through the guarded Close action without opening the ticket", async () => {
    const ready = item("a1", { ref: "T-1", title: "Wire it", updatedAt: 3, status: "ready" });
    backend.table.set("a1", ready);
    const columns = await domain.listActionColumns("p1");
    columns.columns.push({ ...columns.columns[0]!, id:"ready", name:"Ready", kind:"review", position:8 });
    backend.columns.set("p1", columns);
    const closeBoardItem = vi.fn(async () => {
      const canonicalItem = { ...ready, status: "done" };
      backend.table.set("a1", canonicalItem);
      return { ok:true as const, canonicalItem };
    });
    installLensRuntime(createTestRuntime({
      actionItems: { ...domainActionItemsRuntime(), closeBoardItem },
      comments: domainCommentsRuntime(),
      projects: { list: domain.listProjects } as unknown as ReturnType<typeof createTestRuntime>["projects"],
    }));
    render(<Bridge><Panel initiallyExpanded /></Bridge>);
    await flush();
    fireEvent.keyDown(await panel().findByRole("button", { name: "More actions for Wire it" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Close/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Close as Done" }));
    await waitFor(() => expect(closeBoardItem).toHaveBeenCalledWith({itemId:"a1", expectedProjectId:"p1", expectedUpdatedAt:3}));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(backend.state.updateCalls).toEqual([]);
    expect(backend.table.get("x1")?.status).toBe(EMPTY_DRAFT.status);
  });

  it("hands its open ticket to Go to Action Board", async () => {
    const onGoTo = vi.fn();
    render(<Bridge><Panel onGoTo={onGoTo} /></Bridge>);
    fireEvent.click(await row("Ship it", "T-2"));
    fireEvent.click(panel().getByRole("button", { name: "Go to Action Board" }));
    expect(onGoTo).toHaveBeenCalledWith("a2");
  });

  it("keeps its open ticket to itself: the project tab and the global board never move it, nor it them", async () => {
    window.localStorage.setItem(GLOBAL_SELECTED, "a2");
    render(
      <Bridge>
        <GlobalBoard />
        <GlobalDetail />
        <Tab />
        <Panel initiallyExpanded />
      </Bridge>,
    );
    const mine = await row("Wire it", "T-1");
    fireEvent.click(mine, { ctrlKey: true });
    await waitFor(() => expect(mine.getAttribute("data-selected")).toBe("true"));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Close" }));
    // The global key and the global detail are untouched.
    expect(window.localStorage.getItem(GLOBAL_SELECTED)).toBe("a2");
    const globalDetail = within(screen.getByTestId("global-detail"));
    await waitFor(() => expect(taskHeading(globalDetail, "Ship it")).toBeTruthy());

    // The tab's selection moves only the tab.
    const tabRow = await tab().findByRole("button", { name: "Open T-2 Ship it" });
    fireEvent.click(tabRow);
    await waitFor(() => expect(tabRow.getAttribute("data-selected")).toBe("true"));
    expect(mine.getAttribute("data-selected")).toBe("true");
    expect(tab().getByRole("button", { name: "Open T-1 Wire it" }).getAttribute("data-selected")).toBeNull();

    // The global board's selection moves only the global detail.
    fireEvent.click(within(screen.getByTestId("global-board")).getByText("Other project"));
    await waitFor(() => expect(taskHeading(globalDetail, "Other project")).toBeTruthy());
    expect(mine.getAttribute("data-selected")).toBe("true");
    expect(tabRow.getAttribute("data-selected")).toBe("true");
    // Nothing is stored for the panel.
    expect(Object.keys(window.localStorage).filter((key) => /panel|:p1/.test(key))).toEqual([]);
  });
});

it("shows discussion across every board view and the Overview, and clears new across both on open", async () => {
  const preview = "Please verify the recording buffer";
  const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
  await domain.appendComment(thread.id, { kind: "note", body: preview });
  const scheduledPreview = "Discuss the tests";
  backend.table.set("a2", item("a2", { title: "Ship it", dueDate: toDateKey(new Date()) }));
  const scheduled = await domain.openCommentThread({ kind: "task", v: 1, taskId: "a2" });
  await domain.appendComment(scheduled.id, { kind: "note", body: scheduledPreview });
  render(<Bridge><GlobalBoard /><Panel initiallyExpanded /></Bridge>);
  const board = within(screen.getByTestId("global-board"));
  expect((await board.findByTitle(preview)).dataset.unread).toBe("true");
  // The panel's talk column: the count, with the unread dot.
  const talk = async () => (await panel().findByRole("button", { name: "Open T-1 Wire it" })).querySelector<HTMLElement>(".lens-abl-disc")!;
  await waitFor(async () => expect((await talk()).dataset.unread).toBe("true"));
  expect((await talk()).textContent).toBe("1");
  for (const name of ["Board", "Calendar", "List"]) {
    fireEvent.click(board.getByRole("button", { name }));
    expect((await board.findByTitle(preview)).textContent).toBe("1");
    expect((await board.findByTitle(scheduledPreview)).textContent).toBe("1");
  }
  expect(backend.state.calls.filter((call) => call.command === "comments.threads_list")).toHaveLength(0);
  fireEvent.click(panel().getByRole("button", { name: "Open T-1 Wire it" }), { ctrlKey: true });
  await waitFor(() => expect(board.getByTitle(preview).dataset.unread).toBe("false"));
  await waitFor(async () => expect((await talk()).dataset.unread).toBeUndefined());
});
