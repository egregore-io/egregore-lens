// @vitest-environment jsdom
// notes saved on a plain folder's pages show again (Notes panel and Canvas pins), a
// published run's `revisions/` notes still do, and a note on a tile too small for the note card
// opens in Focus on that board.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { DesignRunView, type DesignRunHeader, type DesignRunViewProps } from "./DesignRunView";
import { folderRoot, folderRun, sampleRun } from "./designRunTestRun";

vi.mock("../MockupReviewHost", () => ({
  MockupReviewHost: (props: { path: string; initialCanvasMode?: string; openNoteRequest?: { id: string } | null }) => (
    <div data-testid="live-board" data-path={props.path} data-mode={props.initialCanvasMode}
      data-open-note={props.openNoteRequest?.id ?? ""} />
  ),
}));
const runtimeFixture = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("@/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/runtime")>(),
  useLensRuntimeOptional: () => runtimeFixture.runtime,
}));
// Its own file covers Send; here only the notes themselves matter.
vi.mock("./WaitingNotes", () => ({ WaitingNotes: () => null }));
vi.mock("../useMockupOwner", () => ({ useMockupRecipients: () => ({ project: null, standalone: false, delivery: null }) }));
vi.mock("../MobileMockupFrame", () => ({ MobileMockupFrame: () => null }));
// A drawn picture with its page height, so the tiles place pins.
vi.mock("./boardPreviews", () => ({
  BoardPreviewRenderer: () => null,
  previewKey: (path: string) => path,
  useBoardPreview: () => ({ src: "data:image/png;base64,", failed: false, pageHeight: 850 }),
}));

type Node = { name: string; path: string; is_dir: boolean; children?: Node[] };
const fileNode = (path: string): Node => ({ name: path.split("/").at(-1)!, path, is_dir: false });
const dirNode = (path: string, children: Node[]): Node => ({ name: path.split("/").at(-1)!, path, is_dir: true, children });
const saved = (body: string) => ({
  path: "", versions: [{ number: 1 }], suggestions: [],
  marks: [{
    number: 1, thread: { id: `th-${body}`, state: "open" }, version: 1, page: 1, rect: [0.2, 0.3, 0.1, 0.05], sent: false,
    entries: [{ author: { type: "user", id: "user", label: "Director" }, body }],
  }],
});

/** A disk: the tree the backend would read, and the review files the store holds. */
function fakeDisk(tree: Node, reviews: Record<string, ReturnType<typeof saved>>) {
  const readTree = vi.fn(async (path: string) => {
    const find = (node: Node): Node | null => node.path === path ? node : (node.children ?? []).map(find).find(Boolean) ?? null;
    const root = find(tree);
    if (!root) throw new Error(`FileNotFoundError: ${path}`);
    return { path, root, updated_at: 0 };
  });
  const open = vi.fn(async (path: string) => {
    const file = reviews[path];
    if (!file) throw new Error("no review");
    return file;
  });
  runtimeFixture.runtime = { workspace: { readTree }, comments: { review: { open } } };
  return { readTree, open };
}

function setup(overrides: Partial<DesignRunViewProps>) {
  const props: DesignRunViewProps = {
    run: sampleRun, root: "/w/nexus-mockups", manifestPath: "/w/nexus-mockups/design-run.json", target: null,
    lastSelection: null, onSelectionChange: () => undefined, mode: "canvas", onModeChange: () => undefined, ...overrides,
  };
  function Pane() {
    const [h, setH] = useState<DesignRunHeader | null>(null);
    return (
      <>
        {h ? (
          <div data-testid="pane-header">
            <button type="button" aria-label="Notes" aria-pressed={h.notesOpen} onClick={h.onToggleNotes}>{h.openNotes || ""}</button>
          </div>
        ) : null}
        <DesignRunView {...props} onHeaderChange={setH} />
      </>
    );
  }
  return render(<Pane />);
}

const openNotesPanel = () => {
  fireEvent.click(within(screen.getByTestId("pane-header")).getByRole("button", { name: "Notes" }));
  return screen.getByRole("complementary", { name: "Notes" });
};

// The pane is measured, not the window: a narrow pane draws ~156 px Canvas tiles.
function narrowPane(width = 400) {
  if (!globalThis.CSS?.escape) vi.stubGlobal("CSS", { escape: (value: string) => value });
  const w = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
  const h = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(780);
  return () => {
    w.mockRestore();
    h.mockRestore();
  };
}

afterEach(() => {
  cleanup();
  runtimeFixture.runtime = null;
  vi.restoreAllMocks();
});

describe("run notes beside each board's own file", () => {
  it("shows a plain folder's saved note in the Notes panel and as a pin, never reading a revisions/ folder", async () => {
    const page = `${folderRoot}/peek-v2-edit-1.html`;
    const disk = fakeDisk(dirNode(folderRoot, [
      fileNode(`${folderRoot}/peek-v1.html`),
      fileNode(`${folderRoot}/peek-v2.html`),
      fileNode(page),
      fileNode(`${page}.review.json`),
    ]), { [page]: saved("Make the switcher bigger") });
    const { container } = setup({ run: folderRun, root: folderRoot, manifestPath: `${folderRoot}/design-run.json` });
    await waitFor(() => expect(disk.open).toHaveBeenCalledWith(page));
    const pin = await screen.findByRole("button", { name: "Note 1" });
    expect(pin.closest(".dr-tile")?.getAttribute("data-r")).toBe("peek-v2-edit-1");
    expect(container.querySelectorAll(".dr-pin")).toHaveLength(1);
    const notes = openNotesPanel();
    expect(within(notes).getByRole("heading").textContent).toBe("Notes · 1 open");
    expect(within(notes).getByText("Make the switcher bigger")).toBeTruthy();
    // One read of the folder itself, deep enough for its pages; never a revisions/ path.
    expect(disk.readTree).toHaveBeenCalledWith(folderRoot, { maxDepth: 1 });
    for (const [path] of disk.readTree.mock.calls) expect(path).not.toMatch(/\/revisions(\/|$)/);
    expect(disk.open.mock.calls.map(([path]) => path)).toEqual([page]);
  });

  it("still lists a published run's notes from its revisions/ boards (no regression)", async () => {
    const root = "/w/nexus-mockups";
    const run = { ...sampleRun, revisions: sampleRun.revisions.map((r) => ({ ...r, boards: r.boards.map((b) => ({ ...b, entry: `revisions/${r.id}/${b.screen}-${b.state}.html` })) })) };
    const board = `${root}/revisions/c3/agents-default.html`;
    const disk = fakeDisk(dirNode(root, [
      fileNode(`${root}/design-run.json`),
      dirNode(`${root}/revisions`, [dirNode(`${root}/revisions/c3`, [fileNode(board), fileNode(`${board}.review.json`)])]),
    ]), { [board]: saved("Tighten the heading") });
    setup({ run, root, mode: "structured" });
    await waitFor(() => expect(disk.open).toHaveBeenCalledWith(board));
    const notes = openNotesPanel();
    await waitFor(() => expect(within(notes).getByRole("heading").textContent).toBe("Notes · 1 open"));
    expect(within(notes).getByText("Tighten the heading")).toBeTruthy();
    expect(disk.readTree).toHaveBeenCalledWith(root, { maxDepth: 3 });
  });
});

describe("a note on a small Canvas tile", () => {
  it("switches to Focus on that board with Note still on", () => {
    const restore = narrowPane();
    try {
      const { container } = setup({ run: folderRun, root: folderRoot, manifestPath: `${folderRoot}/design-run.json` });
      const tile = container.querySelector<HTMLElement>(".dr-tile.is-selected")!;
      expect(parseFloat(tile.style.width)).toBeLessThan(320);
      fireEvent.click(screen.getByRole("button", { name: "Note" }));
      expect(screen.getByRole("button", { name: "Return to canvas" })).toBeTruthy();
      expect(container.querySelector(".dr-tile")).toBeNull();
      const live = screen.getByTestId("live-board");
      expect(live.getAttribute("data-path")).toBe(`${folderRoot}/peek-v2-edit-1.html`);
      expect(live.getAttribute("data-mode")).toBe("note");
      expect(screen.getByRole("button", { name: "Note" }).getAttribute("aria-pressed")).toBe("true");
    } finally {
      restore();
    }
  });

  it("keeps noting in the tile once it is zoomed big enough for the card", () => {
    const restore = narrowPane();
    try {
      const { container } = setup({ run: folderRun, root: folderRoot, manifestPath: `${folderRoot}/design-run.json` });
      for (let i = 0; i < 6; i++) fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
      const tile = container.querySelector<HTMLElement>(".dr-tile.is-selected")!;
      expect(parseFloat(tile.style.width)).toBeGreaterThanOrEqual(320);
      fireEvent.click(screen.getByRole("button", { name: "Note" }));
      expect(screen.queryByRole("button", { name: "Return to canvas" })).toBeNull();
      expect(within(container.querySelector<HTMLElement>(".dr-tile.is-selected")!).getByTestId("live-board").getAttribute("data-mode")).toBe("note");
    } finally {
      restore();
    }
  });

  it("a pin on a small tile selects its note in the docked panel (Reply sits in the card)", async () => {
    const page = `${folderRoot}/peek-v2-edit-1.html`;
    fakeDisk(dirNode(folderRoot, [fileNode(page), fileNode(`${page}.review.json`)]), { [page]: saved("Make the switcher bigger") });
    const restore = narrowPane();
    try {
      setup({ run: folderRun, root: folderRoot, manifestPath: `${folderRoot}/design-run.json` });
      const pin = await screen.findByRole("button", { name: "Note 1" });
      await act(async () => {
        fireEvent.click(pin);
      });
      expect(screen.queryByRole("button", { name: "Return to canvas" })).toBeNull();
      const notes = screen.getByRole("complementary", { name: "Notes" });
      expect(notes.querySelector('[data-note-card="th-Make the switcher bigger"]')?.className).toContain("is-sel");
    } finally {
      restore();
    }
  });
});
