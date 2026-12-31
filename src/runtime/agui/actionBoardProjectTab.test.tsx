// @vitest-environment jsdom
// The REAL Action Board inside a project page's tab (C35 "Project view",
// C37/C38 embedded instance). The contribution supplies `ProjectView`, the
// same board component tree as the surface with the project fixed. Its
// per-instance UI state (route: view, search, track; selected task; open
// ticket) lives in an in-memory scope for that project tab, so it never reads
// or writes the global surface's stored selection (`selected`) or params, and
// the global board never moves it. Ticket details open in the right rail.
// Store, track cache, decoder and bridge are real; only
// workbench chrome is stubbed.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeScope } from "@/ui/design/ThemeScope";
import * as phoneBoard from "@/ui/extensions/action-board/usePhoneBoard";
import { subscribeActionItemsRefresh } from "@/lib/actionItemsRefresh";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { createActionBoardProjectIntegration } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { resetProjectTabBoardScopesForTest } from "@/ui/extensions/action-board/actionBoardStore";
import {
  ActionBoardDetailSurface,
  ActionBoardProjectView,
  ActionBoardSurface,
} from "@/ui/extensions/action-board/ActionBoardSurface";
import { registerTicketPopupOverlay } from "@/ui/extensions/action-board/ActionBoardTicketPopup";
import { resetTicketOpenForTest } from "@/ui/extensions/action-board/actionBoardTicketOpen";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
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
let currentOpener = openSurface;
const openRail = vi.fn((ref: string) => "ticket:" + ref);
let withRail = false;

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useOpenTaskTabReplacing: () => withRail ? openRail : null,
  useNavigation: () => ({ to: navigateTo, record: vi.fn() }),
  useLayoutPortOptional: () => ({ closeRegion }),
  useOpenExtensionSurface: () => currentOpener,
  useOpenTiledExtensionSurface: () => currentOpener,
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

/** The global surface as the workbench mounts it, with its own pane params. */
function GlobalBoard({ initial = {} }: { initial?: Record<string, string> }) {
  const [params, setParams] = useState<Record<string, unknown>>(initial);
  const update = (patch: Record<string, unknown>) => setParams((current) => ({ ...current, ...patch }));
  const props = {
    contract: {
      params,
      capabilities: { layout: { available: true } },
      actions: { updateParams: update, close: vi.fn() },
    },
    pane: { params },
    updateParams: update,
  };
  return (
    <div data-testid="global-board">
      <ActionBoardSurface {...(props as unknown as Parameters<typeof ActionBoardSurface>[0])} />
    </div>
  );
}

function GlobalDetail() {
  return (
    <div data-testid="global-detail">
      <ActionBoardDetailSurface
        {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<
          typeof ActionBoardDetailSurface
        >[0])}
      />
    </div>
  );
}

function Tab({ projectId = "p1", projectName = "Project One", openItemId }: { projectId?: string; projectName?: string; openItemId?: string | null }) {
  return (
    <div data-testid="project-tab">
      <ActionBoardProjectView projectId={projectId} projectName={projectName} openItemId={openItemId} />
    </div>
  );
}

const tab = () => within(screen.getByTestId("project-tab"));
const rowTitles = (root: HTMLElement) =>
  // The redrawn list's rows.
  Array.from(root.querySelectorAll(".lens-abl-tt")).map((node) => node.textContent);

async function flush() {
  await act(async () => {
    for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  withRail = false;
  openRail.mockClear();
  backend.reset();
  window.localStorage.clear();
  resetProjectTabBoardScopesForTest();
  resetTicketOpenForTest();
  registerTicketPopupOverlay();
  backend.install();
  navigateTo.mockClear();
  openSurface.mockClear();
  currentOpener = openSurface;
  closeRegion.mockClear();
  installLensRuntime(
    createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      comments: domainCommentsRuntime(),
      projects: { list: domain.listProjects } as unknown as ReturnType<typeof createTestRuntime>["projects"],
    }),
  );
  backend.table.set("a1", item("a1", { ref: "T-1", title: "Wire it", updatedAt: 3 }));
  backend.table.set("a2", item("a2", { ref: "T-2", title: "Ship it", updatedAt: 2 }));
  backend.table.set("x1", item("x1", { ref: "T-3", title: "Other project", egregoreProjectId: "p2", project: "Project Two" }));
  backend.table.set("l1", item("l1", { ref: "T-4", title: "Loose", egregoreProjectId: "", project: "" }));
});

afterEach(async () => {
  cleanup();
  resetTicketOpenForTest();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("Action Board in a project tab", () => {
  it("opens the stored task targeted by a discussion tile", async () => {
    const board = () => <Bridge><GlobalBoard initial={{ taskRef: "T-2" }} /></Bridge>;
    const { rerender } = render(board());
    await waitFor(() => expect(openSurface).toHaveBeenCalledWith("lens.action-board", "action-board-detail"));
    expect(window.localStorage.getItem(GLOBAL_SELECTED)).toBe("a2");
    // Opening the companion changes the live layout port and its opener.
    currentOpener = vi.fn();
    rerender(board());
    expect(currentOpener).not.toHaveBeenCalled();
  });

  it("is supplied by the contribution as its host-only project view", () => {
    expect(typeof ActionBoardProjectView).toBe("function");
    expect(createActionBoardProjectIntegration().ProjectView).toBe(ActionBoardProjectView);
  });

  it("keeps the locked project's view and search when Action Board changes layout", async () => {
    const boardLayout = (layout: string) => (
      <Bridge>
        <div data-board-layout={layout}><Tab /></div>
      </Bridge>
    );
    const { rerender } = render(boardLayout("comfortable"));
    await waitFor(() => expect(rowTitles(screen.getByTestId("project-tab"))).toEqual(["Wire it", "Ship it"]));
    expect(tab().getByRole("heading", { name: "Action Board" })).toBeTruthy();
    fireEvent.click(tab().getByRole("button", { name: "Board" }));
    fireEvent.change(tab().getByRole("textbox", { name: "Search tickets" }), { target: { value: "ship" } });
    for (const layout of ["compact", "cards"]) {
      rerender(boardLayout(layout));
      expect(tab().getByRole("button", { name: "Board" }).getAttribute("aria-pressed")).toBe("true");
      expect(tab().getByRole("toolbar", { name: "Project One board" })).toBeTruthy();
      expect(tab().getByDisplayValue("ship")).toBeTruthy();
      await waitFor(() => expect(screen.getByTestId("project-tab").textContent).not.toContain("Wire it"));
      expect(screen.getByTestId("project-tab").textContent).toContain("Ship it");
    }
  });

  it("shows the real board locked to the project, with its views and tracks, and leaves the right slot alone", async () => {
    backend.seedTrack({ project_id: "p1", name: "Design" });
    render(
      <Bridge>
        <Tab />
      </Bridge>,
    );
    await waitFor(() => expect(rowTitles(screen.getByTestId("project-tab"))).toEqual(["Wire it", "Ship it"]));
    // Adapted (iteration 2, C-095): the project board has one toolbar row, its project fixed.
    expect(tab().getByRole("toolbar", { name: "Project One board" })).toBeTruthy();
    // The Projects view spans every project, so a locked board does not offer it.
    expect(tab().getByRole("button", { name: "List" })).toBeTruthy();
    expect(tab().queryByRole("button", { name: "Projects" })).toBeNull();
    await waitFor(() =>
      expect(within(tab().getByRole("tablist", { name: "Project tracks" })).getAllByRole("tab").map((node) => node.textContent)).toContain("Design"),
    );
    fireEvent.click(tab().getByRole("button", { name: "Board" }));
    expect(tab().getByRole("button", { name: "Board" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(tab().getByRole("textbox", { name: "Search tickets" }), { target: { value: "ship" } });
    await waitFor(() => expect(screen.getByTestId("project-tab").textContent).not.toContain("Wire it"));
    expect(screen.getByTestId("project-tab").textContent).toContain("Ship it");
    expect(closeRegion).not.toHaveBeenCalled();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  // Adapted: a click opens the ticket in the right rail
  // (here, with no workbench layout, the pop-up: the same ticket component);
  // the row stays a row, outlined; nothing expands in place.
  it("opens a clicked ticket outside the list, bound to its own selection, the row outlined", async () => {
    render(
      <Bridge>
        <Tab />
      </Bridge>,
    );
    await waitFor(() => expect(tab().getByText("Wire it")).toBeTruthy());
    fireEvent.click(tab().getByText("Wire it"), { ctrlKey: true });
    const popup = await screen.findByRole("dialog");
    const row = tab().getByRole("button", { name: /^Open (T-1 )?Wire it$/ });
    expect(row.getAttribute("data-selected")).toBe("true");
    expect(tab().queryByRole("region", { name: "Wire it" })).toBeNull();
    expect(within(popup).getByRole("heading", { name: "Wire it" })).toBeTruthy();
    expect(openSurface).not.toHaveBeenCalled();
    expect(navigateTo).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(GLOBAL_SELECTED)).toBeNull();

    // Saving goes through the same store writer.
    fireEvent.click(within(popup).getByRole("button", { name: "Edit ticket" }));
    fireEvent.click(within(popup).getByRole("button", { name: "More fields" }));
    fireEvent.change(within(popup).getByLabelText("Title"), { target: { value: "Wire it well" } });
    fireEvent.click(within(popup).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(backend.state.updateCalls.at(-1)).toMatchObject({ id: "a1", patch: { title: "Wire it well" } }));

    fireEvent.click(within(popup).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("never shares selection with the global board or its detail, either way", async () => {
    window.localStorage.setItem(GLOBAL_SELECTED, "a2");
    render(
      <Bridge>
        <GlobalBoard />
        <GlobalDetail />
        <Tab />
      </Bridge>,
    );
    await waitFor(() => expect(tab().getByText("Wire it")).toBeTruthy());
    // The tab does not adopt the global selection.
    expect(tab().queryByRole("button", { name: "Close action detail" })).toBeNull();
    fireEvent.click(tab().getByText("Wire it"));
    const opened = tab().getByRole("button", { name: /^Open (T-1 )?Wire it$/ });
    await waitFor(() => expect(opened.getAttribute("data-selected")).toBe("true"));
    // The global key and the global detail still hold the global selection.
    expect(window.localStorage.getItem(GLOBAL_SELECTED)).toBe("a2");
    const globalDetail = within(screen.getByTestId("global-detail"));
    expect(globalDetail.getByRole("heading", { name: "Ship it" })).toBeTruthy();
    // Selecting on the global board moves only the global detail.
    const globalBoard = within(screen.getByTestId("global-board"));
    fireEvent.click(globalBoard.getByText("Other project"));
    await waitFor(() => expect(globalDetail.getByRole("heading", { name: "Other project" })).toBeTruthy());
    expect(opened.getAttribute("data-selected")).toBe("true");
    // Nothing new is stored for the tab: the global state stays byte-compatible.
    expect(Object.keys(window.localStorage).filter((key) => /project-tab|:p1/.test(key))).toEqual([]);
  });

  it("keeps each project tab's state to itself and restores it when the tab comes back", async () => {
    const view = render(
      <Bridge>
        <Tab />
      </Bridge>,
    );
    await waitFor(() => expect(tab().getByText("Wire it")).toBeTruthy());
    fireEvent.click(tab().getByRole("button", { name: "Board" }));
    fireEvent.click(tab().getByText("Wire it"));
    // The card stays a card, outlined: nothing unfolds in its column.
    const card = tab().getByRole("button", { name: /^Open (T-1 )?Wire it$/ });
    await waitFor(() => expect(card.getAttribute("data-selected")).toBe("true"));
    expect(card.closest(".lens-board-kanban-col")?.querySelector(".lens-task-open")).toBeNull();
    view.rerender(
      <Bridge>
        <Tab projectId="p2" projectName="Project Two" />
      </Bridge>,
    );
    await waitFor(() => expect(tab().getByText("Other project")).toBeTruthy());
    expect(tab().getByRole("button", { name: "List" }).getAttribute("aria-pressed")).toBe("true");
    expect(tab().queryByRole("button", { name: "Close action detail" })).toBeNull();
    view.unmount();
    render(
      <Bridge>
        <Tab />
      </Bridge>,
    );
    await waitFor(() => expect(tab().getByRole("button", { name: "Board" }).getAttribute("aria-pressed")).toBe("true"));
  });

  it("opens a linked ticket once in the rail and keeps subsequent list, card and calendar selections out of the centre", async () => {
    withRail = true;
    render(<Bridge><Tab openItemId="a2" /></Bridge>);
    await tab().findByRole("button", { name: "Open T-2 Ship it" });
    await waitFor(() => expect(openRail.mock.calls.map(([ref]) => ref)).toEqual(["T-2"]));
    fireEvent.click(tab().getByRole("button", { name: "Open T-1 Wire it" }));
    fireEvent.click(tab().getByRole("button", { name: "Board" }));
    fireEvent.click(tab().getByRole("button", { name: "Open T-2 Ship it" }));
    fireEvent.click(tab().getByRole("button", { name: "Calendar view" }));
    fireEvent.click(tab().getByText("Wire it"));
    expect(openRail.mock.calls.map(([ref]) => ref)).toEqual(["T-2", "T-1", "T-2", "T-1"]);
    expect(tab().queryByRole("complementary")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the project total and restores each view’s own selected filters", async () => {
    backend.table.set("a2", item("a2", { ref: "T-2", title: "Ship it", status: "in_review" }));
    render(<Bridge><Tab /></Bridge>);
    const review = await tab().findByRole("button", { name: "1 in review" });
    fireEvent.click(review);
    expect(tab().queryByRole("button", { name: "Open T-1 Wire it" })).toBeNull();
    fireEvent.click(tab().getByRole("button", { name: "Board" }));
    expect(tab().getByRole("button", { name: "1 in review" }).getAttribute("aria-pressed")).toBe("false");
    expect(tab().getByRole("button", { name: "Open T-1 Wire it" })).toBeTruthy();
    expect(tab().getByRole("button", { name: "Open T-2 Ship it" })).toBeTruthy();
    fireEvent.change(tab().getByRole("textbox", { name: "Search tickets" }), { target: { value: "Ship" } });
    // Adapted (iteration 2, C-095/C-097): the project total is the All pill; grouping is a segment.
    expect(tab().getByRole("button", { name: "All: 2 counted" })).toBeTruthy();
    fireEvent.click(tab().getByRole("button", { name: "List" }));
    const priority = within(tab().getByRole("group", { name: "Group by" })).getByRole("button", { name: "Priority" });
    fireEvent.click(priority);
    expect(priority.getAttribute("aria-pressed")).toBe("true");
    expect(tab().getByRole("button", { name: "1 in review" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("opens manual creation in the locked project without writing a blank ticket", async () => {
    render(
      <Bridge>
        <Tab />
      </Bridge>,
    );
    await waitFor(() => expect(tab().getByText("Wire it")).toBeTruthy());
    const fab = tab()
      .getAllByRole("button", { name: "New ticket" })
      .find((button) => button.classList.contains("lens-board-fab"));
    expect(fab).toBeTruthy();
    fireEvent.click(fab!);
    fireEvent.click(tab().getByRole("button", { name: /manual/i }));
    expect(openSurface).toHaveBeenCalledWith("lens.action-board", "action-board-new",
      expect.objectContaining({ projectId: "p1", project: "Project One" }));
    expect(backend.state.calls.some(call => call.command === "board.item_create")).toBe(false);
  });

  it("resyncs the board if a sibling view throws during refresh", async () => {
    const error = new Error("view refresh failed");
    const reported: unknown[] = [];
    const capture = (event: ErrorEvent) => {
      if (event.error === error) {
        reported.push(event.error);
        event.preventDefault();
      }
    };
    window.addEventListener("error", capture);
    const unsubscribe = subscribeActionItemsRefresh(() => { throw error; });
    try {
      render(<Bridge><GlobalBoard /><Tab /></Bridge>);
      await flush();
      const resync = async () => {
        const before = backend.state.listCalls;
        act(() => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { resync: true } })); });
        await flush();
        return backend.state.listCalls - before;
      };
      const withSibling = await resync();
      expect(reported).toEqual([error]);
      unsubscribe();
      const withoutSibling = await resync();
      expect(withoutSibling).toBeGreaterThan(0);
      expect(withSibling).toBeGreaterThan(0);
    } finally {
      unsubscribe();
      window.removeEventListener("error", capture);
    }
  });

  it("shares the store's one window listener with the global board", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const active = () =>
      add.mock.calls.filter(([name]) => name === LENS_ACTION_ITEMS_REFRESH_EVENT).length -
      remove.mock.calls.filter(([name]) => name === LENS_ACTION_ITEMS_REFRESH_EVENT).length;
    const view = render(
      <StrictMode>
        <Bridge>
          <GlobalBoard />
          <Tab />
        </Bridge>
      </StrictMode>,
    );
    await flush();
    expect(active()).toBe(1);
    const reads = backend.state.listCalls;
    act(() => {
      window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { id: "a1" } }));
      window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { id: "a2" } }));
      window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { id: "a1" } }));
    });
    await flush();
    expect(backend.state.listCalls - reads).toBeLessThanOrEqual(2);
    view.unmount();
    expect(active()).toBe(0);
  });
});

it.each([true, false])("renders the Deco project lanes on phone=%s", async phone => {
  vi.spyOn(phoneBoard, "usePhoneBoard").mockReturnValue(phone);
  render(<Bridge><ThemeScope value={{ "data-pc-design": "deco", "data-pc-layout": "comfortable" }}><Tab /></ThemeScope></Bridge>);
  await flush();
  if (phone) {
    const lanes = await tab().findByRole("region", { name: "Status columns" });
    expect(lanes.textContent).toContain("Wire it");
    expect(lanes.textContent).not.toContain("Other project");
    return;
  }
  await waitFor(() => expect(tab().getByText("Wire it")).toBeTruthy());
  expect(tab().queryByText("Other project")).toBeNull();
  fireEvent.click(tab().getByRole("button", { name: "Kanban" }));
  const stages = await tab().findByRole("group", { name: "Stages" });
  expect(stages.textContent).not.toContain("Other project");
});
