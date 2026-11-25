// @vitest-environment jsdom
// The REAL Action Board inside a project page's tab (C35 "Project view",
// C37/C38 embedded instance). The contribution supplies `ProjectView`, the
// same board component tree as the surface with the project fixed. Its
// per-instance UI state (route: view, search, track; selected task; open
// detail) lives in an in-memory scope for that project tab, so it never reads
// or writes the global surface's stored selection (`selected`) or params, and
// the global board never moves it. Its task detail is the same detail
// component, opened inline in the tab: no companion pane, no navigation, no
// right-slot change. Store, track cache, decoder and bridge are real; only
// workbench chrome is stubbed.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
let currentOpener = openSurface;

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useNavigation: () => ({ to: navigateTo, record: vi.fn() }),
  useLayoutMax: () => ({ setSlotOpen }),
  useOpenExtensionSurface: () => currentOpener,
  getMessages: async () => [],
}));

const backend = createFakeActionItemsBackend();
const GLOBAL_SELECTED = "lens:extension:action-board:selected";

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
  Array.from(root.querySelectorAll(".lens-board-triage-title")).map((node) => node.textContent);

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
  currentOpener = openSurface;
  setSlotOpen.mockClear();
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

  it("shows the real board locked to the project, with its views and tracks, and leaves the right slot alone", async () => {
    backend.seedTrack({ project_id: "p1", name: "Design" });
    render(
      <Bridge>
        <Tab />
      </Bridge>,
    );
    await waitFor(() => expect(rowTitles(screen.getByTestId("project-tab"))).toEqual(["Wire it", "Ship it"]));
    expect(tab().getByRole("img", { name: "Scoped to Project One" })).toBeTruthy();
    // The Projects view spans every project, so a locked board does not offer it.
    expect(tab().getByRole("button", { name: "List" })).toBeTruthy();
    expect(tab().queryByRole("button", { name: "Projects" })).toBeNull();
    await waitFor(() =>
      expect(within(tab().getByRole("tablist", { name: "Project tracks" })).getAllByRole("tab").map((node) => node.textContent)).toContain("Design"),
    );
    fireEvent.click(tab().getByRole("button", { name: "Board" }));
    expect(tab().getByRole("button", { name: "Board" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(tab().getByPlaceholderText("Search actions..."), { target: { value: "ship" } });
    await waitFor(() => expect(screen.getByTestId("project-tab").textContent).not.toContain("Wire it"));
    expect(screen.getByTestId("project-tab").textContent).toContain("Ship it");
    expect(setSlotOpen).not.toHaveBeenCalled();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it("opens the task detail inline in the tab, bound to the tab's own selection", async () => {
    render(
      <Bridge>
        <Tab />
      </Bridge>,
    );
    await waitFor(() => expect(tab().getByText("Wire it")).toBeTruthy());
    fireEvent.click(tab().getByText("Wire it"));
    const detail = await tab().findByRole("region", { name: "Wire it" });
    const row = tab().getByRole("button", { name: "Close Wire it" });
    expect(row.nextElementSibling).toBe(detail);
    expect(tab().getAllByRole("button", { name: "Copy task alias T-1" })).toHaveLength(1);
    expect(row.getAttribute("aria-controls")).toBe(detail.id);
    expect(detail.querySelector("h2")).toBeNull();
    expect(row.closest(".u-scroll-y")).toBeNull();
    expect(tab().queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(openSurface).not.toHaveBeenCalled();
    expect(navigateTo).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(GLOBAL_SELECTED)).toBeNull();

    // Saving goes through the same store writer.
    fireEvent.click(tab().getByRole("button", { name: "Edit" }));
    fireEvent.click(tab().getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    fireEvent.change(tab().getByLabelText("Title"), { target: { value: "Wire it well" } });
    fireEvent.click(tab().getByRole("button", { name: "Save" }));
    await waitFor(() => expect(backend.state.updateCalls.at(-1)).toMatchObject({ id: "a1", patch: { title: "Wire it well" } }));

    fireEvent.click(await tab().findByRole("button", { name: "Close Wire it well" }));
    expect(tab().queryByRole("region", { name: "Wire it well" })).toBeNull();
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
    await waitFor(() => expect(tab().getByRole("region", { name: "Wire it" })).toBeTruthy());
    // The global key and the global detail still hold the global selection.
    expect(window.localStorage.getItem(GLOBAL_SELECTED)).toBe("a2");
    const globalDetail = within(screen.getByTestId("global-detail"));
    expect(globalDetail.getByRole("heading", { name: "Ship it" })).toBeTruthy();
    // Selecting on the global board moves only the global detail.
    const globalBoard = within(screen.getByTestId("global-board"));
    fireEvent.click(globalBoard.getByText("Other project"));
    await waitFor(() => expect(globalDetail.getByRole("heading", { name: "Other project" })).toBeTruthy());
    expect(tab().getByRole("region", { name: "Wire it" })).toBeTruthy();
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
    const detail = await tab().findByRole("region", { name: "Wire it" });
    const card = within(detail.closest("article")!);
    expect(card.getAllByRole("button", { name: "Copy task alias T-1" })).toHaveLength(1);
    expect(card.getAllByRole("button", { name: /^Change status/ })).toHaveLength(1);
    expect(card.getByRole("button", { name: "Change status of Wire it: Todo" })).toBeTruthy();
    expect(detail.closest(".lens-board-kanban-col")?.contains(tab().getByRole("button", { name: "Close Wire it" }))).toBe(true);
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

  it("opens the Overview's selected task when the tab is opened with it", async () => {
    render(
      <Bridge>
        <Tab openItemId="a2" />
      </Bridge>,
    );
    await waitFor(() => expect(tab().getByRole("region", { name: "Ship it" })).toBeTruthy());
  });

  it.each(["calendar", "search"])("keeps a selected task readable in the page when %s has no host row", async (cause) => {
    render(<Bridge><Tab openItemId="a2" /></Bridge>);
    await tab().findByRole("region", { name: "Ship it" });
    if (cause === "calendar") {
      fireEvent.click(tab().getByRole("button", { name: "Calendar" }));
    } else {
      fireEvent.change(tab().getByPlaceholderText("Search actions..."), { target: { value: "Unmatched" } });
    }
    const detail = within(tab().getByRole("region", { name: "Ship it" }));
    expect(detail.getByRole("heading", { name: "Ship it" })).toBeTruthy();
    expect(detail.getByRole("button", { name: "Close action detail" })).toBeTruthy();
    expect(detail.getByRole("complementary").classList.contains("lens-board-detail-inline")).toBe(true);
    fireEvent.click(detail.getByRole("button", { name: "Edit" }));
    fireEvent.click(detail.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    expect(detail.getByRole("tab", { name: "Details" })).toBe(document.activeElement);
  });

  it("creates a new task in the locked project", async () => {
    render(
      <Bridge>
        <Tab />
      </Bridge>,
    );
    await waitFor(() => expect(tab().getByText("Wire it")).toBeTruthy());
    fireEvent.click(tab().getByRole("button", { name: "New action" }));
    fireEvent.click(tab().getByRole("button", { name: /manual/i }));
    await waitFor(() =>
      expect(backend.state.calls.some((call) => call.command === "projects.action_item_create")).toBe(true),
    );
    const created = backend.state.calls.find((call) => call.command === "projects.action_item_create")!;
    expect(created.args.item).toMatchObject({ egregoreProjectId: "p1", project: "Project One" });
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
