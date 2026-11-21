// @vitest-environment jsdom
// The Action Board's Projects view: every project, its tracks, its tasks,
// over the REAL store, track cache, decoder and global bridge. Projects come
// through the REAL extension host door (`listProjects` -> runtime
// projects.list -> transport) and re-read on the bridged `projects_changed`
// event; nothing about projects is stubbed. The fake is the backend behind
// `window.lensElectron`. Only workbench chrome (layout slots, the companion
// opener, navigation) is stubbed.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionSurfaceContribution } from "@/ports";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT, getActionBoardRouteState } from "@/ui/extensions/action-board/actionBoardModel";
import { ActionBoardRail } from "@/ui/extensions/action-board/ActionBoardRail";
import {
  ActionBoardDetailSurface,
  ActionBoardHeaderControls,
  ActionBoardSurface,
} from "@/ui/extensions/action-board/ActionBoardSurface";
import { registerActionBoardExtension } from "@/ui/extensions/action-board/register";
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

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useNavigation: () => ({ to: navigateTo, record: vi.fn() }),
  useLayoutMax: () => ({ setSlotOpen: () => undefined }),
  useOpenExtensionSurface: () => openSurface,
  getMessages: async () => [],
}));

const backend = createFakeActionItemsBackend();
const TRACKS_CACHE = "lens:extension:action-board:tracks:cache:v1";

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

let setBoardParams: (patch: Record<string, unknown>) => void = () => undefined;
let boardParams: Record<string, unknown> = {};

function Board({ initial }: { initial: Record<string, string> }) {
  const [params, setParams] = useState<Record<string, unknown>>(initial);
  const update = (patch: Record<string, unknown>) => setParams((current) => ({ ...current, ...patch }));
  setBoardParams = update;
  boardParams = params;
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
    <>
      <ActionBoardHeaderControls {...(props as unknown as Parameters<typeof ActionBoardHeaderControls>[0])} />
      <ActionBoardSurface {...(props as unknown as Parameters<typeof ActionBoardSurface>[0])} />
    </>
  );
}

function Detail() {
  return (
    <ActionBoardDetailSurface
      {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<
        typeof ActionBoardDetailSurface
      >[0])}
    />
  );
}

function Rail({ params }: { params: Record<string, string> }) {
  return (
    <ActionBoardRail
      activePane={{ params } as never}
      contribution={{ id: "action-board-rail" } as never}
      contract={
        {
          composition: { kind: "single", pane: { params } },
          capabilities: {
            project: { available: true, projects: [{ id: "p1", name: "Project One" }] },
          },
        } as never
      }
      extension={{ id: "lens.action-board" } as never}
    />
  );
}

function renderBoard(initial: Record<string, string> = { view: "projects" }, extra: ReactNode = null) {
  return render(
    <Bridge>
      <Board initial={initial} />
      {extra}
    </Bridge>,
  );
}

const outlineRegion = () => screen.getByRole("region", { name: "Projects outline" });
const projectHeadings = () =>
  within(outlineRegion())
    .queryAllByRole("heading", { level: 2 })
    .map((heading) => heading.textContent);
// Projects and tracks are named groups (one landmark, the outline, not one per group).
const region = (name: string) => screen.getByRole("group", { name });
const trackHeadings = (container: HTMLElement) =>
  within(container)
    .queryAllByRole("heading", { level: 3 })
    .map((heading) => heading.textContent);
const rowTitles = (container: HTMLElement) =>
  Array.from(container.querySelectorAll(".lens-board-triage-title")).map((node) => node.textContent);

function tabNames() {
  return within(screen.getByRole("tablist", { name: "Project tracks" }))
    .getAllByRole("tab")
    .map((tab) => tab.textContent);
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

let design: ReturnType<typeof backend.seedTrack>;
let build: ReturnType<typeof backend.seedTrack>;
let attic: ReturnType<typeof backend.seedTrack>;

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  navigateTo.mockClear();
  openSurface.mockClear();
  installLensRuntime(
    createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      comments: domainCommentsRuntime(),
      // The real projects binding: the host door's listProjects reaches the fake backend.
      projects: { list: domain.listProjects } as unknown as ReturnType<typeof createTestRuntime>["projects"],
    }),
  );
  design = backend.seedTrack({ project_id: "p1", name: "Design", summary: "Shape the release" });
  build = backend.seedTrack({ project_id: "p1", name: "Build" });
  attic = backend.seedTrack({ project_id: "p1", name: "Old ideas", state: "archived" });
  backend.seedTrack({ project_id: "p2", name: "Elsewhere" });
  backend.table.set("d1", item("d1", { ref: "T-1", title: "Sketch", trackId: design.id, status: "done", updatedAt: 5 }));
  backend.table.set("d2", item("d2", { ref: "T-2", title: "Review sketch", trackId: design.id, updatedAt: 4 }));
  backend.table.set("b1", item("b1", { ref: "T-3", title: "Wire it", trackId: build.id, updatedAt: 3 }));
  backend.table.set("n1", item("n1", { ref: "T-4", title: "Loose in project", updatedAt: 2 }));
  backend.table.set("o1", item("o1", { ref: "T-5", title: "Old idea", trackId: attic.id }));
  backend.table.set("x1", item("x1", { ref: "T-6", title: "Other project", egregoreProjectId: "p2", project: "Project Two" }));
  backend.table.set("l1", item("l1", { ref: "T-7", title: "Water plants", egregoreProjectId: "", project: "" }));
  backend.table.set(
    "l2",
    item("l2", { ref: "T-8", title: "Named only", egregoreProjectId: "", project: "Gone project" }),
  );
});

afterEach(async () => {
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("Action Board Projects view: switcher and route", () => {
  it("is the fourth view in the switcher, spans every project, and is restorable", async () => {
    renderBoard({ projectId: "p1", project: "Project One" });
    await waitFor(() => expect(tabNames()).toEqual(["Overview", "Design", "Build", "No track", "All tasks"]));
    expect(Array.from(document.querySelectorAll(".lens-board-view-btn")).map((node) => node.textContent)).toEqual([
      "List",
      "Board",
      "Calendar",
      "Projects",
    ]);
    expect(screen.getByRole("button", { name: "Projects" }).getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(screen.getByRole("button", { name: "Projects" }));
    expect(boardParams).toMatchObject({ view: "projects", project: "", projectId: "" });
    await waitFor(() => expect(projectHeadings()).toEqual(["Project One", "Project Two", "No project"]));
    expect(screen.queryByRole("tablist", { name: "Project tracks" })).toBeNull();
    expect(screen.getByRole("button", { name: "Projects" }).getAttribute("aria-pressed")).toBe("true");

    // Restorable: `view` is a declared restorable param of the board surface,
    // and its value restores this view.
    const surfaces: ExtensionSurfaceContribution[] = [];
    const ignore = { register: () => undefined };
    registerActionBoardExtension({
      surfaces: { register: (surface: ExtensionSurfaceContribution) => surfaces.push(surface) },
      rail: ignore,
      projectIntegrations: ignore,
      dashboardWidgets: ignore,
    } as never);
    const board = surfaces.find((surface) => surface.id === "action-board");
    expect(board?.restorableParams).toContain("view");
    expect(getActionBoardRouteState({ view: String(boardParams.view) }).view).toBe("projects");
  });
});

describe("Action Board Projects view: outline", () => {
  it("renders project, track and task from the store, tracks of every project in one read", async () => {
    renderBoard();
    await waitFor(() => expect(projectHeadings()).toEqual(["Project One", "Project Two", "No project"]));
    const one = region("Project One");
    expect(trackHeadings(one)).toEqual(["TR-1 Design", "TR-2 Build", "No track"]);
    expect(within(one).getByText("4 open · 1 done · 5 total")).toBeTruthy();
    const meter = within(one).getByRole("meter", { name: "Project One progress" });
    expect(meter.getAttribute("aria-valuenow")).toBe("1");
    expect(meter.getAttribute("aria-valuemax")).toBe("5");

    const designGroup = within(one).getByRole("group", { name: "TR-1 Design" });
    expect(rowTitles(designGroup)).toEqual(["Review sketch", "Sketch"]);
    expect(within(designGroup).getByText("Shape the release")).toBeTruthy();
    expect(within(designGroup).getByText("1 / 2 done")).toBeTruthy();
    // The list view's own row: alias, status control.
    expect(within(designGroup).getByRole("button", { name: "Copy task alias T-2" })).toBeTruthy();
    expect(within(designGroup).getByRole("button", { name: "Mark Review sketch done" })).toBeTruthy();
    expect(rowTitles(within(one).getByRole("group", { name: "No track" }))).toEqual(["Loose in project"]);

    // Project Two: its empty track stays visible (no filter), then its loose task.
    expect(trackHeadings(region("Project Two"))).toEqual(["TR-4 Elsewhere", "No track"]);
    expect(within(region("TR-4 Elsewhere")).getByText("No tasks in this track yet.")).toBeTruthy();

    // No project: loose tasks and a task with only a project name.
    expect(rowTitles(region("No project")).sort()).toEqual(["Named only", "Water plants"]);

    // One tracks read for every project (no project id).
    expect(
      backend.state.calls
        .filter((call) => call.command === "projects.action_tracks_list")
        .map((call) => call.args),
    ).toEqual([{}]);
    // Projects were read from the backend (the outline's live source; the
    // surface's existing one-shot read for list colours is the other one).
    expect(backend.state.calls.filter((call) => call.command === "projects.list_projects")).toHaveLength(2);
  });

  it("hides archived tracks until asked, per project", async () => {
    renderBoard();
    await waitFor(() => expect(trackHeadings(region("Project One"))).toEqual(["TR-1 Design", "TR-2 Build", "No track"]));
    expect(rowTitles(region("Project One"))).not.toContain("Old idea");
    const toggle = within(region("Project One")).getByRole("button", { name: "Show archived tracks (1)" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(within(region("Project Two")).queryByRole("button", { name: /Show archived/ })).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(trackHeadings(region("Project One"))).toEqual([
      "TR-1 Design",
      "TR-2 Build",
      "TR-3 Old ideas (archived)",
      "No track",
    ]);
    expect(rowTitles(region("TR-3 Old ideas (archived)"))).toEqual(["Old idea"]);
  });

  it("collapses and expands groups with disclosure buttons, remembered as view state only", async () => {
    renderBoard();
    await waitFor(() => expect(projectHeadings()).toContain("Project One"));
    const projectToggle = within(region("Project One")).getByRole("button", { name: "Project One" });
    expect(projectToggle.tagName).toBe("BUTTON");
    expect(projectToggle.getAttribute("type")).toBe("button");
    expect(projectToggle.getAttribute("aria-expanded")).toBe("true");
    const body = document.getElementById(projectToggle.getAttribute("aria-controls") ?? "");
    expect(body && rowTitles(body).length).toBe(4);

    fireEvent.click(projectToggle);
    expect(projectToggle.getAttribute("aria-expanded")).toBe("false");
    expect(body?.hidden).toBe(true);
    expect(rowTitles(region("Project One"))).toEqual([]);
    expect(rowTitles(region("Project Two"))).toEqual(["Other project"]);

    fireEvent.click(projectToggle);
    const designToggle = within(region("Project One")).getByRole("button", { name: "TR-1 Design" });
    fireEvent.click(designToggle);
    expect(designToggle.getAttribute("aria-expanded")).toBe("false");
    expect(rowTitles(region("Project One"))).toEqual(["Wire it", "Loose in project"]);

    // Remembered across a remount; nothing was written to the tasks.
    cleanup();
    renderBoard();
    await waitFor(() =>
      expect(
        within(region("Project One")).getByRole("button", { name: "TR-1 Design" }).getAttribute("aria-expanded"),
      ).toBe("false"),
    );
    expect(
      within(region("Project One")).getByRole("button", { name: "Project One" }).getAttribute("aria-expanded"),
    ).toBe("true");
    expect(backend.state.calls.filter((call) => /action_item_(create|update|delete)|action_track_/.test(call.command))).toEqual([]);
  });

  it("opens a project in the existing per-project view, as the rail does", async () => {
    renderBoard({ view: "projects" }, <Rail params={{ view: "projects" }} />);
    await waitFor(() => expect(projectHeadings()).toContain("Project One"));
    fireEvent.click(within(region("Project One")).getByRole("button", { name: "Open project Project One" }));
    expect(navigateTo).toHaveBeenCalledTimes(1);
    const ref = navigateTo.mock.calls[0][0];
    expect(ref).toEqual({
      kind: "extension-surface",
      extensionId: "lens.action-board",
      extensionSurfaceId: "action-board",
      params: { filter: "all", project: "Project One", projectId: "p1", q: "", view: "list" },
      title: "Action Board",
    });
    // The rail's own project entry navigates to the same place.
    const railEntry = screen
      .getAllByRole("button", { name: "Project One" })
      .find((button) => button.closest(".lens-board-rail-project-row"));
    fireEvent.click(railEntry!);
    expect(navigateTo.mock.calls[1][0]).toEqual(ref);

    act(() => setBoardParams(ref.params));
    await waitFor(() => expect(tabNames()).toEqual(["Overview", "Design", "Build", "No track", "All tasks"]));
    expect(screen.queryByRole("region", { name: "Projects outline" })).toBeNull();
  });

  // Owner review witness (copied): a renamed project's tasks keep their old
  // display label; opening the project must still show them (by id).
  it("review: opening a renamed project's outline preserves its shown tasks", async () => {
    renderBoard();
    await waitFor(() => expect(rowTitles(region("Project Two"))).toEqual(["Other project"]));
    act(() => backend.renameProject("p2", "Project Deux"));
    await waitFor(() => expect(rowTitles(region("Project Deux"))).toEqual(["Other project"]));
    fireEvent.click(within(region("Project Deux")).getByRole("button", { name: "Open project Project Deux" }));
    const ref = navigateTo.mock.calls.at(-1)![0];
    act(() => setBoardParams(ref.params));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Projects outline" })).toBeNull());
    expect(Array.from(document.querySelectorAll(".lens-board-triage-title")).map((node) => node.textContent)).toContain("Other project");
  });

  it("shows and counts a renamed project's tasks in its own board, by id", async () => {
    renderBoard();
    await waitFor(() => expect(rowTitles(region("Project Two"))).toEqual(["Other project"]));
    act(() => backend.renameProject("p2", "Project Deux"));
    await waitFor(() => expect(projectHeadings()).toContain("Project Deux"));
    fireEvent.click(within(region("Project Deux")).getByRole("button", { name: "Open project Project Deux" }));
    act(() => setBoardParams(navigateTo.mock.calls.at(-1)![0].params));
    await waitFor(() => expect(tabNames()).toEqual(["Overview", "Elsewhere", "No track", "All tasks"]));
    const header = document.querySelector(".lens-board-header-controls") as HTMLElement;
    expect(within(header).getByRole("heading", { level: 1 }).textContent).toBe("Project Deux");
    expect(header.querySelector(".lens-board-header-count")?.textContent).toBe("1");
    expect(Array.from(document.querySelectorAll(".lens-board-triage-title")).map((node) => node.textContent)).toEqual([
      "Other project",
    ]);
  });

  it("opens the same detail panel from a row and marks a task done from it", async () => {
    renderBoard({ view: "projects" }, <Detail />);
    await waitFor(() => expect(rowTitles(region("Project One"))).toContain("Wire it"));
    fireEvent.click(within(region("TR-2 Build")).getByText("Wire it"));
    expect(openSurface).toHaveBeenCalledWith("lens.action-board", "action-board-detail");
    await waitFor(() =>
      expect((screen.getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe("Wire it"),
    );

    fireEvent.click(within(region("TR-2 Build")).getByRole("button", { name: "Mark Wire it done" }));
    await waitFor(() =>
      expect(backend.state.updateCalls.find((call) => call.id === "b1")?.patch.status).toBe("done"),
    );
    await waitFor(() => expect(within(region("Project One")).getByText("3 open · 2 done · 5 total")).toBeTruthy());
  });
});

describe("Action Board Projects view: live updates", () => {
  it("follows task, track and project changes from the backend without a manual refresh", async () => {
    renderBoard();
    await waitFor(() => expect(trackHeadings(region("Project One"))).toEqual(["TR-1 Design", "TR-2 Build", "No track"]));

    await act(async () => {
      await domain.updateActionItem("b1", { trackId: design.id });
    });
    await waitFor(() => expect(rowTitles(region("TR-1 Design"))).toContain("Wire it"));

    await act(async () => {
      await domain.updateActionItem("n1", { egregoreProjectId: "p2", project: "Project Two" });
    });
    await waitFor(() => expect(rowTitles(region("Project Two"))).toContain("Loose in project"));
    expect(rowTitles(region("Project One"))).not.toContain("Loose in project");

    await act(async () => {
      await domain.updateActionTrack(build.id, { name: "Build it" });
    });
    await waitFor(() => expect(trackHeadings(region("Project One"))).toContain("TR-2 Build it"));

    await act(async () => {
      await domain.createActionItem(item("new1", { title: "Brand new", trackId: build.id }));
    });
    await waitFor(() => expect(rowTitles(region("TR-2 Build it"))).toEqual(["Brand new"]));

    await act(async () => {
      await domain.updateActionTrack(design.id, { state: "archived" });
    });
    await waitFor(() => expect(trackHeadings(region("Project One"))).toEqual(["TR-2 Build it"]));
    expect(within(region("Project One")).getByRole("button", { name: "Show archived tracks (2)" })).toBeTruthy();

    act(() => backend.renameProject("p2", "Project Deux"));
    await waitFor(() => expect(projectHeadings()).toEqual(["Project One", "Project Deux", "No project"]));
    act(() => backend.seedProject({ id: "p3", name: "Project Three" }, { emit: true }));
    await waitFor(() => expect(projectHeadings()).toContain("Project Three"));
    expect(within(region("Project Three")).getByText("No tasks in this project yet.")).toBeTruthy();
  });

  it("never lets a late tracks read replace newer tracks", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    renderBoard();
    await waitFor(() => expect(trackHeadings(region("Project One"))).toContain("TR-1 Design"));
    const reads = backend.state.trackListCalls;

    // A read starts and is held with the tracks as they are now.
    backend.state.holdTracks = true;
    act(() => backend.emitFrame("action_items_changed", { kind: "track", change: "updated", projectId: "p1" }));
    await waitFor(() => expect(backend.state.heldTracks).toHaveLength(1));

    // Meanwhile the rename lands and another window caches the newer tracks.
    const renamed = { ...backend.tracks.get(design.id)!, name: "Design v2" };
    backend.tracks.set(design.id, renamed);
    act(() => {
      window.localStorage.setItem(TRACKS_CACHE, JSON.stringify([...backend.tracks.values()]));
      window.dispatchEvent(new StorageEvent("storage", { key: TRACKS_CACHE }));
    });
    await waitFor(() => expect(trackHeadings(region("Project One"))).toContain("TR-1 Design v2"));

    // The held answer (old names) arrives late: it is dropped, and re-read.
    backend.state.holdTracks = false;
    await act(async () => {
      backend.releaseHeldTracks();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(trackHeadings(region("Project One"))).toContain("TR-1 Design v2");
    expect(trackHeadings(region("Project One"))).not.toContain("TR-1 Design");
    expect(backend.state.trackListCalls).toBe(reads + 2);
  });

  it("reads projects one at a time: a burst of changes costs one trailing read", async () => {
    renderBoard();
    await waitFor(() => expect(projectHeadings()).toContain("Project Two"));
    await flush();
    const before = backend.state.projectListCalls;

    backend.state.holdProjects = true;
    act(() => backend.renameProject("p2", "Two A"));
    act(() => backend.renameProject("p2", "Two B"));
    act(() => backend.renameProject("p2", "Two C"));
    await waitFor(() => expect(backend.state.heldProjects).toHaveLength(1));
    expect(backend.state.projectListCalls).toBe(before + 1);

    backend.state.holdProjects = false;
    await act(async () => {
      backend.releaseHeldProjects();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(projectHeadings()).toContain("Two C"));
    await flush();
    expect(backend.state.projectListCalls).toBe(before + 2);
    expect(projectHeadings()).toEqual(["Project One", "Two C", "No project"]);
  });
});

describe("Action Board Projects view: filters, search and empty groups", () => {
  it("applies the search as the list view does and hides groups left empty, unless asked", async () => {
    renderBoard({ view: "projects", q: "sketch" });
    await waitFor(() => expect(projectHeadings()).toEqual(["Project One"]));
    expect(trackHeadings(region("Project One"))).toEqual(["TR-1 Design"]);
    expect(rowTitles(region("Project One"))).toEqual(["Review sketch", "Sketch"]);
    const hide = screen.getByRole("button", { name: "Hide empty projects" });
    expect(hide.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(hide);
    await waitFor(() => expect(projectHeadings()).toEqual(["Project One", "Project Two"]));
    expect(within(region("Project Two")).getByText("No matching tasks.")).toBeTruthy();
    expect(trackHeadings(region("Project One"))).toEqual(["TR-1 Design", "TR-2 Build"]);
    expect(within(region("TR-2 Build")).getByText("No matching tasks.")).toBeTruthy();
  });

  it("applies the board filter, and the rail keeps the Projects view when a filter is picked", async () => {
    renderBoard({ view: "projects", filter: "noproject" }, <Rail params={{ view: "projects" }} />);
    await waitFor(() => expect(projectHeadings()).toEqual(["No project"]));
    expect(rowTitles(region("No project")).sort()).toEqual(["Named only", "Water plants"]);

    fireEvent.click(screen.getByRole("button", { name: /^Today/ }));
    expect(navigateTo).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ filter: "today", view: "projects" }) }),
    );
  });

  it("leaves the rail's other views as they were: a filter opens the list", () => {
    render(<Rail params={{ view: "kanban" }} />);
    fireEvent.click(screen.getByRole("button", { name: /^Today/ }));
    expect(navigateTo).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ filter: "today", view: "list" }) }),
    );
  });

  it("shows a project with no tasks as a note, and hides it on request", async () => {
    backend.seedProject({ id: "p3", name: "Project Three" });
    renderBoard();
    await waitFor(() => expect(projectHeadings()).toEqual(["Project One", "Project Two", "Project Three", "No project"]));
    expect(within(region("Project Three")).getByText("No tasks in this project yet.")).toBeTruthy();
    const hide = screen.getByRole("button", { name: "Hide empty projects" });
    expect(hide.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(hide);
    await waitFor(() => expect(projectHeadings()).toEqual(["Project One", "Project Two", "No project"]));
    // Empty tracks are empty groups too.
    expect(trackHeadings(region("Project Two"))).toEqual(["No track"]);
  });
});
