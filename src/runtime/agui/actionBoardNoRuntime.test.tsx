// @vitest-environment jsdom
// With no Lens runtime installed, the Action Board never reports track or
// comment work as done: absence shows as an unavailable state and every write
// is refused visibly. No runtime is installed anywhere in this file.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import {
  readActionBoardTracksStatus,
  refreshActionBoardTracks,
  writeSelectedActionId,
} from "@/ui/extensions/action-board/actionBoardStore";
import {
  ActionBoardDetailSurface,
  ActionBoardSurface,
} from "@/ui/extensions/action-board/ActionBoardSurface";

const listProjects = vi.fn(async () => ({ projects: [{ id: "p1", name: "Project One" }] }));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useLayoutMax: () => ({ setSlotOpen: () => undefined }),
  useOpenExtensionSurface: () => () => null,
  useNavigation: () => ({ to: vi.fn(), record: vi.fn() }),
  getMessages: async () => [],
  listProjects: () => listProjects(),
}));

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(async () => {
  cleanup();
  await flush();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

function Board() {
  const [params, setParams] = useState<Record<string, unknown>>({ projectId: "p1", project: "Project One" });
  const update = (patch: Record<string, unknown>) => setParams((current) => ({ ...current, ...patch }));
  return (
    <ActionBoardSurface
      {...({
        contract: { params, capabilities: { layout: { available: true } }, actions: { updateParams: update } },
        pane: { params },
        updateParams: update,
      } as unknown as Parameters<typeof ActionBoardSurface>[0])}
    />
  );
}

describe("Action Board with no runtime", () => {
  it("reports tracks unavailable instead of current, and refuses a track write visibly", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await act(async () => {
      await refreshActionBoardTracks();
    });
    expect(readActionBoardTracksStatus()).toEqual({
      state: "stale",
      error: "Tracks are not available in this window.",
    });

    render(<Board />);
    expect((await screen.findByRole("alert")).textContent).toContain("Tracks are not available in this window.");
    fireEvent.click(screen.getByRole("button", { name: "Add track" }));
    fireEvent.change(screen.getByRole("textbox", { name: "New track name" }), { target: { value: "QA" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() =>
      expect(screen.getAllByRole("alert").map((node) => node.textContent)).toContain(
        "Could not add the track: Tracks are not available in this window.",
      ),
    );
    expect(screen.queryByRole("tab", { name: "QA" })).toBeNull();
  });

  it("Projects view reads no projects without a runtime and says they are unavailable", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    listProjects.mockClear();
    function ProjectsBoard() {
      const [params, setParams] = useState<Record<string, unknown>>({ view: "projects" });
      const update = (patch: Record<string, unknown>) => setParams((current) => ({ ...current, ...patch }));
      return (
        <ActionBoardSurface
          {...({
            contract: { params, capabilities: { layout: { available: true } }, actions: { updateParams: update } },
            pane: { params },
            updateParams: update,
          } as unknown as Parameters<typeof ActionBoardSurface>[0])}
        />
      );
    }
    render(<ProjectsBoard />);
    const outline = await screen.findByRole("region", { name: "Projects outline" });
    expect(within(outline).getByText("Projects are not available in this window.")).toBeTruthy();
    expect(within(outline).getByText("Tracks are not available in this window.")).toBeTruthy();
    await flush();
    // Only the surface's own one-shot read (list colours, the assistant) used
    // the global door; the outline's projects source read nothing.
    expect(listProjects).toHaveBeenCalledTimes(1);
  });

  it("shows the task detail with comments and tracks marked unavailable", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    window.localStorage.setItem(
      "lens:extension:action-board:items:cache:v2",
      JSON.stringify([
        { ...EMPTY_DRAFT, id: "a1", ref: "T-1", title: "Plan", egregoreProjectId: "p1", createdAt: 1, updatedAt: 1 },
      ]),
    );
    writeSelectedActionId("a1");
    render(
      <ActionBoardDetailSurface
        {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<
          typeof ActionBoardDetailSurface
        >[0])}
      />,
    );
    const comments = await screen.findByRole("region", { name: "Task comments" });
    expect(within(comments).getByText("Comments are not available in this window.")).toBeTruthy();
    expect(within(comments).queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    fireEvent.click(screen.getByRole("tab", { name: "Planning" }));
    expect(screen.getByText("Tracks are not available in this window.")).toBeTruthy();
  });
});
