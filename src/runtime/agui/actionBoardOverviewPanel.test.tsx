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
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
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
const setSlotOpen = vi.fn();

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useNavigation: () => ({ to: navigateTo, record: vi.fn() }),
  useLayoutMax: () => ({ setSlotOpen }),
  useOpenExtensionSurface: () => openSurface,
  getMessages: async () => [],
}));

const backend = createFakeActionItemsBackend();
const GLOBAL_SELECTED = "lens:extension:action-board:selected";
const PANEL_VIEW = "lens:extension:action-board:overview-panel:view:v1";

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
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
  backend.install();
  navigateTo.mockClear();
  openSurface.mockClear();
  setSlotOpen.mockClear();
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
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("Overview Action Board panel: a card expands its task in place", () => {
  it.each([
    ["collapsed rows", false],
    ["Board", true],
    ["List", true],
  ] as const)(
    "shows the task's details and comment thread with its composer, and leaves the page where it is (%s)",
    async (view, initiallyExpanded) => {
      if (view === "List") window.localStorage.setItem(PANEL_VIEW, "list");
      const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "a2" });
      await domain.appendComment(thread.id, { kind: "note", body: "About shipping" });
      const onGoTo = vi.fn();
      render(
        <Bridge>
          <Panel initiallyExpanded={initiallyExpanded} onGoTo={onGoTo} />
        </Bridge>,
      );
      if (initiallyExpanded) {
        expect(panel().getByRole("button", { name: `${view} view` }).getAttribute("aria-pressed")).toBe("true");
      }
      fireEvent.click(await panel().findByRole("button", { name: "Open Ship it" }));

      const region = panelDetail()!;
      expect(region).toBeTruthy();
      const detail = within(region);
      expect(detail.queryByRole("textbox", { name: "Title" })).toBeNull();
      await waitFor(() => expect(taskHeading(detail, "Ship it")).toBeTruthy());
      const discussion = await detail.findByRole("article", { name: "Thread TH-1" });
      expect(discussion.querySelector("summary")?.textContent).toContain("About shipping");
      expect(await detail.findByRole("textbox", { name: "Comment on TH-1" })).toBeTruthy();
      expect(onGoTo).not.toHaveBeenCalled();
      expect(navigateTo).not.toHaveBeenCalled();
      expect(openSurface).not.toHaveBeenCalled();
      expect(setSlotOpen).not.toHaveBeenCalled();

      // The detail's own close collapses the task and returns focus to its card.
      fireEvent.click(detail.getByRole("button", { name: "Close action detail" }));
      expect(panelDetail()).toBeNull();
      expect(document.activeElement).toBe(panel().getByRole("button", { name: "Open Ship it" }));
    },
  );

  it("comments from the panel through the same comments port", async () => {
    render(
      <Bridge>
        <Panel />
      </Bridge>,
    );
    fireEvent.click(await panel().findByRole("button", { name: "Open Wire it" }));
    await waitFor(() => expect(taskHeading(within(panelDetail()!), "Wire it")).toBeTruthy());
    await waitFor(() =>
      expect(backend.state.calls.find((call) => call.command === "comments.threads_list")?.args).toMatchObject({
        subject: { kind: "task", taskId: "a1" },
      }),
    );
  });

  it("moves a task with the card's status select without expanding it", async () => {
    render(
      <Bridge>
        <Panel initiallyExpanded />
      </Bridge>,
    );
    fireEvent.change(await panel().findByRole("combobox", { name: "Move Wire it" }), { target: { value: "done" } });
    await waitFor(() => expect(backend.state.updateCalls.at(-1)).toMatchObject({ id: "a1", patch: { status: "done" } }));
    expect(panelDetail()).toBeNull();
  });

  it("hands its open task to Go to Action Board", async () => {
    const onGoTo = vi.fn();
    render(
      <Bridge>
        <Panel onGoTo={onGoTo} />
      </Bridge>,
    );
    fireEvent.click(await panel().findByRole("button", { name: "Open Ship it" }));
    fireEvent.click(panel().getByRole("button", { name: "Go to Action Board" }));
    expect(onGoTo).toHaveBeenCalledWith("a2");
  });

  it("keeps its open task to itself: the project tab and the global board never move it, nor it them", async () => {
    window.localStorage.setItem(GLOBAL_SELECTED, "a2");
    render(
      <Bridge>
        <GlobalBoard />
        <GlobalDetail />
        <Tab />
        <Panel />
      </Bridge>,
    );
    fireEvent.click(await panel().findByRole("button", { name: "Open Wire it" }));
    await waitFor(() => expect(taskHeading(within(panelDetail()!), "Wire it")).toBeTruthy());
    // The global key, the global detail and the tab are untouched.
    expect(window.localStorage.getItem(GLOBAL_SELECTED)).toBe("a2");
    const globalDetail = within(screen.getByTestId("global-detail"));
    await waitFor(() => expect(taskHeading(globalDetail, "Ship it")).toBeTruthy());
    expect(tab().queryByRole("button", { name: "Close action detail" })).toBeNull();

    // The tab's selection moves only the tab.
    await waitFor(() => expect(tab().getByText("Ship it")).toBeTruthy());
    fireEvent.click(tab().getByText("Ship it"));
    await waitFor(() => expect(taskHeading(tab(), "Ship it")).toBeTruthy());
    expect(taskHeading(within(panelDetail()!), "Wire it")).toBeTruthy();

    // The global board's selection moves only the global detail.
    fireEvent.click(within(screen.getByTestId("global-board")).getByText("Other project"));
    await waitFor(() => expect(taskHeading(globalDetail, "Other project")).toBeTruthy());
    expect(taskHeading(within(panelDetail()!), "Wire it")).toBeTruthy();
    expect(taskHeading(tab(), "Ship it")).toBeTruthy();

    // Closing the panel's task clears neither.
    fireEvent.click(panel().getByRole("button", { name: "Close Wire it" }));
    expect(panelDetail()).toBeNull();
    expect(window.localStorage.getItem(GLOBAL_SELECTED)).toBe("x1");
    expect(taskHeading(tab(), "Ship it")).toBeTruthy();
    // Nothing is stored for the panel.
    expect(Object.keys(window.localStorage).filter((key) => /panel|:p1/.test(key))).toEqual([]);
  });
});

describe("Overview Action Board panel: its own view", () => {
  const panelHeader = () => within(screen.getByTestId("overview-panel").querySelector("header")!);
  const toolbarView = (root: ReturnType<typeof within>, name: string) =>
    root.getByRole("button", { name }).getAttribute("aria-pressed");

  it("never changes the project tab's or the global board's view, nor they it", async () => {
    render(
      <Bridge>
        <GlobalBoard />
        <Tab />
        <Panel initiallyExpanded />
      </Bridge>,
    );
    await waitFor(() => expect(panel().getByRole("button", { name: "Open Wire it" })).toBeTruthy());
    await waitFor(() => expect(tab().getByText("Wire it")).toBeTruthy());
    const global = within(screen.getByTestId("global-board"));
    expect(toolbarView(tab(), "List")).toBe("true");
    expect(toolbarView(global, "List")).toBe("true");
    expect(toolbarView(panelHeader(), "Board view")).toBe("true");

    // The panel's List leaves the tab and the global board where they are.
    fireEvent.click(panelHeader().getByRole("button", { name: "List view" }));
    expect(toolbarView(panelHeader(), "List view")).toBe("true");
    expect(window.localStorage.getItem(PANEL_VIEW)).toBe("list");
    // Its own key: never the global `selected` key, nothing per project.
    expect(window.localStorage.getItem(GLOBAL_SELECTED)).toBeNull();
    expect(Object.keys(window.localStorage).filter((key) => /view|panel|:p1/.test(key))).toEqual([PANEL_VIEW]);
    fireEvent.click(tab().getByRole("button", { name: "Board" }));
    expect(toolbarView(tab(), "Board")).toBe("true");
    expect(toolbarView(global, "List")).toBe("true");
    // The tab's Board did not move the panel; the global board's Calendar moves neither.
    expect(toolbarView(panelHeader(), "List view")).toBe("true");
    fireEvent.click(global.getByRole("button", { name: "Calendar" }));
    expect(toolbarView(global, "Calendar")).toBe("true");
    expect(toolbarView(tab(), "Board")).toBe("true");
    expect(toolbarView(panelHeader(), "List view")).toBe("true");
    expect(window.localStorage.getItem(PANEL_VIEW)).toBe("list");
    // The panel's Board leaves the tab's Board and the global Calendar.
    fireEvent.click(panelHeader().getByRole("button", { name: "Board view" }));
    expect(toolbarView(tab(), "Board")).toBe("true");
    expect(toolbarView(global, "Calendar")).toBe("true");
    fireEvent.click(panelHeader().getByRole("button", { name: "List view" }));
    // Opening a task works in the panel's List view.
    fireEvent.click(panel().getByRole("button", { name: "Open Ship it" }));
    await waitFor(() => expect(taskHeading(within(panelDetail()!), "Ship it")).toBeTruthy());
  });

  it("adds no window listener: the store's one items listener is shared, and the view notifies in memory", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const active = () =>
      add.mock.calls.filter(([name]) => name === LENS_ACTION_ITEMS_REFRESH_EVENT).length -
      remove.mock.calls.filter(([name]) => name === LENS_ACTION_ITEMS_REFRESH_EVENT).length;
    const view = render(
      <Bridge>
        <GlobalBoard />
        <Panel initiallyExpanded />
      </Bridge>,
    );
    await waitFor(() => expect(panel().getByRole("button", { name: "Open Wire it" })).toBeTruthy());
    await flush();
    expect(active()).toBe(1);
    // Net window listeners (React's dev build adds and removes a transient
    // `error` listener per dispatched event).
    const net = () => add.mock.calls.length - remove.mock.calls.length;
    const before = net();
    fireEvent.click(panelHeader().getByRole("button", { name: "List view" }));
    fireEvent.click(panelHeader().getByRole("button", { name: "Board view" }));
    fireEvent.click(panelHeader().getByRole("button", { name: "List view" }));
    await flush();
    expect(net()).toBe(before);
    expect(active()).toBe(1);
    expect(add.mock.calls.filter(([name]) => String(name).includes("overview-panel"))).toEqual([]);
    view.unmount();
    expect(active()).toBe(0);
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
  expect((await panel().findByTitle(preview)).dataset.unread).toBe("true");
  for (const name of ["Board", "Calendar", "Projects", "List"]) {
    fireEvent.click(board.getByRole("button", { name }));
    expect((await board.findByTitle(preview)).textContent).toBe("1");
    expect((await board.findByTitle(scheduledPreview)).textContent).toBe("1");
  }
  fireEvent.click(panel().getByRole("button", { name: "List view" }));
  expect(panel().getByTitle(preview).textContent).toBe("1");
  expect(backend.state.calls.filter((call) => call.command === "comments.threads_list")).toHaveLength(0);
  fireEvent.click(panel().getByRole("button", { name: "Open Wire it" }));
  await waitFor(() => expect(board.getByTitle(preview).dataset.unread).toBe("false"));
});
