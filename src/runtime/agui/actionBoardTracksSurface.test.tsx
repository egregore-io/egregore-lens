// @vitest-environment jsdom
// The Action Board surface with a project selected: track tabs, the
// overview, track headers and the track writers, over the REAL store, track
// bindings, decoder and global bridge. The fake is the backend behind
// `window.lensElectron`. Only workbench chrome (layout slots, the companion
// opener, navigation) and the project list are stubbed.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { ActionBoardRail } from "@/ui/extensions/action-board/ActionBoardRail";
import { ActionBoardSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import * as domain from "../implementations/tauriDomains";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
} from "./__tests__/fakeActionItemsBackend";

const navigateTo = vi.fn();

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useNavigation: () => ({ to: navigateTo, record: vi.fn() }),
  useOpenExtensionSurface: () => () => null,
  getMessages: async () => [],
  listProjects: async () => ({
    projects: [
      { id: "p1", name: "Project One" },
      { id: "p2", name: "Project Two" },
    ],
  }),
}));

const backend = createFakeActionItemsBackend();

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
  return (
    <ActionBoardSurface
      {...({
        contract: {
          params,
          capabilities: { layout: { available: true } },
          actions: { updateParams: update, close: vi.fn() },
        },
        pane: { params },
        updateParams: update,
      } as unknown as Parameters<typeof ActionBoardSurface>[0])}
    />
  );
}

function renderBoard(initial: Record<string, string> = { projectId: "p1", project: "Project One" }) {
  return render(
    <Bridge>
      <Board initial={initial} />
    </Bridge>,
  );
}

function tabNames() {
  return within(screen.getByRole("tablist", { name: "Project tracks" }))
    .getAllByRole("tab")
    .map((tab) => tab.textContent);
}

function selectedTab() {
  return within(screen.getByRole("tablist", { name: "Project tracks" }))
    .getAllByRole("tab")
    .find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent;
}

/** Finished tickets stand in the list once it shows everything. */
async function showEverything() {
  fireEvent.keyDown(screen.getByRole("button", { name: "View" }), { key: "Enter" });
  fireEvent.keyDown(await screen.findByRole("menuitem", { name: "Show" }), { key: "ArrowRight" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Everything\d/ }));
}

const rowTitles = () => screen.queryAllByRole("button", { name: /^Open / }).map((row) => row.getAttribute("aria-label")!.replace(/^Open (T-\d+ )?/, ""));

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

let design: ReturnType<typeof backend.seedTrack>;
let build: ReturnType<typeof backend.seedTrack>;

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  navigateTo.mockClear();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime() }));
  design = backend.seedTrack({ project_id: "p1", name: "Design", summary: "Shape the release" });
  build = backend.seedTrack({ project_id: "p1", name: "Build" });
  backend.seedTrack({ project_id: "p1", name: "Old ideas", state: "archived" });
  backend.seedTrack({ project_id: "p2", name: "Elsewhere" });
  backend.table.set("d1", item("d1", { title: "Sketch", trackId: design.id, status: "done", updatedAt: 5 }));
  backend.table.set("d2", item("d2", { title: "Review sketch", trackId: design.id, updatedAt: 4 }));
  backend.table.set("b1", item("b1", { title: "Wire it", trackId: build.id, updatedAt: 3 }));
  backend.table.set("n1", item("n1", { title: "Loose in project", updatedAt: 2 }));
  backend.table.set("x1", item("x1", { title: "Other project", egregoreProjectId: "p2", project: "Project Two" }));
});

afterEach(async () => {
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("Action Board track tabs", () => {
  it("shows the selected project's tracks as tabs in order, All tasks by default", async () => {
    renderBoard();
    await waitFor(() =>
      expect(tabNames()).toEqual(["Overview", "Design", "Build", "No track", "All tickets"]),
    );
    expect(selectedTab()).toBe("All tickets");
    await waitFor(() => expect(rowTitles().sort()).toEqual(["Loose in project", "Review sketch", "Wire it"]));
    await showEverything();
    fireEvent.click(await screen.findByRole("button", { name: /done/i, expanded: false }));
    await waitFor(() =>
      expect(rowTitles().sort()).toEqual(["Loose in project", "Review sketch", "Sketch", "Wire it"]),
    );
  });

  it("adds the first track of a project that has none, and lets go of it again", async () => {
    backend.reset();
    backend.install();
    renderBoard();
    await screen.findByRole("toolbar", { name: "Action Board" });
    const ask = async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: "Another way to a new ticket" }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Add a track" }));
      return screen.findByRole("textbox", { name: "New track name" });
    };
    await waitFor(() => expect(document.querySelector("[data-lens-opening-pending]")).toBeNull());
    expect(screen.queryByRole("tablist", { name: "Project tracks" })).toBeNull();
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("tablist", { name: "Project tracks" })).toBeNull();
    fireEvent.change(await ask(), { target: { value: "Foundations" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(selectedTab()).toBe("Foundations"));
  });

  it("shows a track's name, summary, progress and only its tasks", async () => {
    renderBoard();
    fireEvent.click(await screen.findByRole("tab", { name: "Design" }));
    const header = await screen.findByRole("region", { name: "Track Design" });
    expect(within(header).getByRole("heading", { name: "Design" })).toBeTruthy();
    expect(within(header).getByText("Shape the release")).toBeTruthy();
    expect(within(header).getByText("1 / 2 done")).toBeTruthy();
    expect(within(header).getByText(design.ref)).toBeTruthy();
    expect(rowTitles()).toEqual(["Review sketch"]);

    fireEvent.click(screen.getByRole("tab", { name: "No track" }));
    await waitFor(() => expect(rowTitles()).toEqual(["Loose in project"]));
  });

  it("edits a track's summary without a refresh writing over the text", async () => {
    renderBoard({ projectId: "p1", project: "Project One", track: design.id });
    const header = await screen.findByRole("region", { name: "Track Design" });
    fireEvent.click(within(header).getByRole("button", { name: "Edit summary" }));
    const box = within(header).getByRole("textbox", { name: "Track summary" });
    fireEvent.change(box, { target: { value: "Shape it, then ship" } });

    // Another writer renames the track meanwhile; the refresh must keep the text.
    await act(async () => {
      await domain.updateActionTrack(design.id, { name: "Design work" });
    });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Design work" })).toBeTruthy());
    const kept = within(screen.getByRole("region", { name: "Track Design work" })).getByRole("textbox", {
      name: "Track summary",
    }) as HTMLTextAreaElement;
    expect(kept.value).toBe("Shape it, then ship");

    fireEvent.click(screen.getByRole("button", { name: "Save summary" }));
    await waitFor(() => expect(screen.getByText("Shape it, then ship")).toBeTruthy());
    expect(backend.tracks.get(design.id)?.summary).toBe("Shape it, then ship");
  });

  it("lists tracks with summary and progress in the overview, and reorders and archives them", async () => {
    renderBoard({ projectId: "p1", project: "Project One", track: "overview" });
    const overview = await screen.findByRole("region", { name: "Tracks overview" });
    await waitFor(() => expect(within(overview).getByText("Shape the release")).toBeTruthy());
    const designRow = within(overview).getByRole("listitem", { name: "Track Design" });
    expect(within(designRow).getByText("1 / 2 done")).toBeTruthy();
    expect(within(within(overview).getByRole("listitem", { name: "Track Build" })).getByText("0 / 1 done")).toBeTruthy();
    expect(within(overview).getByText("No track: 1 ticket")).toBeTruthy();

    fireEvent.click(within(overview).getByRole("button", { name: "Move Build up" }));
    await waitFor(() =>
      expect(tabNames()).toEqual(["Overview", "Build", "Design", "No track", "All tickets"]),
    );
    const reorder = backend.state.calls.find((call) => call.command === "projects.action_tracks_reorder");
    expect(reorder?.args.project_id).toBe("p1");
    expect((reorder?.args.track_ids as string[]).slice(0, 2)).toEqual([build.id, design.id]);
    expect(reorder?.args.track_ids).toHaveLength(3);

    fireEvent.click(within(overview).getByRole("button", { name: "Archive Design" }));
    await waitFor(() => expect(tabNames()).toEqual(["Overview", "Build", "No track", "All tickets"]));
    const archived = within(screen.getByRole("region", { name: "Tracks overview" })).getByText("Archived tracks");
    expect(archived).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Restore Design" }));
    await waitFor(() =>
      expect(tabNames()).toEqual(["Overview", "Build", "Design", "No track", "All tickets"]),
    );
  });

  it("adds and renames a track, and shows the backend's refusal", async () => {
    renderBoard();
    fireEvent.click(await screen.findByRole("button", { name: "Add track" }));
    fireEvent.change(screen.getByRole("textbox", { name: "New track name" }), { target: { value: "QA" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(selectedTab()).toBe("QA"));
    expect(tabNames()).toEqual(["Overview", "Design", "Build", "QA", "No track", "All tickets"]);
    expect(
      backend.state.calls.find((call) => call.command === "projects.action_track_create")?.args,
    ).toEqual({ project_id: "p1", name: "QA" });

    const header = screen.getByRole("region", { name: "Track QA" });
    fireEvent.click(within(header).getByRole("button", { name: "Rename" }));
    fireEvent.change(within(header).getByRole("textbox", { name: "Track name" }), { target: { value: "   " } });
    fireEvent.click(within(header).getByRole("button", { name: "Save name" }));
    expect((await screen.findByRole("alert")).textContent).toContain("track name cannot be empty");

    fireEvent.change(within(header).getByRole("textbox", { name: "Track name" }), {
      target: { value: "Quality" },
    });
    fireEvent.click(within(header).getByRole("button", { name: "Save name" }));
    await waitFor(() => expect(selectedTab()).toBe("Quality"));
  });

  it("deletes a track after confirming, shows how many tasks lost it, and keeps them in the project", async () => {
    renderBoard({ projectId: "p1", project: "Project One", track: design.id });
    const header = await screen.findByRole("region", { name: "Track Design" });
    fireEvent.click(within(header).getByRole("button", { name: "Delete track" }));
    const dialog = screen.getByRole("dialog", { name: "Delete track Design?" });
    expect(dialog.textContent).toContain("Its 2 tickets stay in Project One without a track.");
    expect(backend.tracks.has(design.id)).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete track" }));

    await waitFor(() =>
      expect(screen.getByRole("status", { name: "Track notice" }).textContent).toBe(
        "Track Design deleted. 2 tickets no longer have a track.",
      ),
    );
    expect(tabNames()).toEqual(["Overview", "Build", "No track", "All tickets"]);
    expect(selectedTab()).toBe("Overview");
    fireEvent.click(screen.getByRole("tab", { name: "No track" }));
    await waitFor(() => expect(rowTitles().sort()).toEqual(["Loose in project", "Review sketch"]));
  });
});

describe("Action Board track writes answered after a project switch", () => {
  it("does not select or announce a track created for the previous project", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const real = domainActionItemsRuntime();
    installLensRuntime(
      createTestRuntime({
        actionItems: {
          ...real,
          createTrack: async (...args: Parameters<typeof real.createTrack>) => {
            await gate;
            return real.createTrack(...args);
          },
        },
      }),
    );
    renderBoard();
    fireEvent.click(await screen.findByRole("button", { name: "Add track" }));
    fireEvent.change(screen.getByRole("textbox", { name: "New track name" }), { target: { value: "Late" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await flush();

    act(() => setBoardParams({ projectId: "p2", project: "Project Two", track: "all" }));
    await waitFor(() => expect(tabNames()).toEqual(["Overview", "Elsewhere", "No track", "All tickets"]));
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();

    expect([...backend.tracks.values()].find((track) => track.name === "Late")?.project_id).toBe("p1");
    expect(tabNames()).toEqual(["Overview", "Elsewhere", "No track", "All tickets"]);
    expect(selectedTab()).toBe("All tickets");
    // The late answer must not move the route, not even to a hidden track id.
    expect(boardParams).toMatchObject({ projectId: "p2", track: "all" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status", { name: "Track notice" }).textContent).toBe("");
  });
});

describe("Action Board loose tasks", () => {
  it("lists tasks with no project, a project name without an id included, under No project", async () => {
    backend.table.set("loose", item("loose", { title: "Water plants", egregoreProjectId: "", project: "" }));
    backend.table.set(
      "named",
      item("named", { title: "Named only", egregoreProjectId: "", project: "Gone project" }),
    );
    render(
      <Bridge>
        <ActionBoardRail
          activePane={{ params: {} } as never}
          contribution={{ id: "action-board-rail" } as never}
          contract={
            {
              composition: { kind: "single", pane: { params: {} } },
              capabilities: { project: { available: false } },
            } as never
          }
          extension={{ id: "lens.action-board" } as never}
        />
        <Board initial={{ filter: "noproject" }} />
      </Bridge>,
    );
    await waitFor(() => expect(rowTitles().sort()).toEqual(["Named only", "Water plants"]));
    expect(screen.queryByRole("tablist", { name: "Project tracks" })).toBeNull();
    const rail = screen.getByRole("button", { name: /^No project\s*2$/ });
    fireEvent.click(rail);
    expect(navigateTo).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ filter: "noproject", projectId: "" }) }),
    );
  });
});
