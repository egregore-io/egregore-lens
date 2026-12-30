// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { DesignRunView, type DesignRunHeader, type DesignRunViewProps } from "./DesignRunView";
import type { DesignRunManifest, DesignRunSelection } from "./designRunModel";
import { sampleRun } from "./designRunTestRun";

// The live board and previews need Electron guests; their own tests cover them.
// hostHeader.owner, when set, is the owner chip the live board reports through onHeaderChange.
const hostHeader = vi.hoisted(() => ({ owner: null as null | string, saved: null as null | Record<string, unknown> }));
// Its own file covers Send; here only the notes themselves matter.
vi.mock("./WaitingNotes", () => ({ WaitingNotes: () => null }));
vi.mock("../useMockupOwner", () => ({ useMockupRecipients: () => ({ project: null, standalone: false, delivery: null }) }));
vi.mock("../MockupReviewHost", async () => {
  const { useEffect } = await import("react");
  return {
    MockupReviewHost: (props: {
      path: string;
      boardLabel?: React.ReactNode;
      initialNotesOpen?: boolean;
      onHeaderChange?: (state: unknown) => void;
      onFileChange?: (path: string, file: never) => void;
    }) => {
      const { onHeaderChange, onFileChange, path } = props;
      useEffect(() => {
        if (hostHeader.owner) onHeaderChange?.({ ownerControl: <button type="button">{hostHeader.owner}</button> });
      }, [onHeaderChange]);
      useEffect(() => {
        if (hostHeader.saved) onFileChange?.(path, hostHeader.saved as never);
      }, [onFileChange, path]);
      return (
        <div data-testid="live-board" data-path={props.path} data-notes-open={String(Boolean(props.initialNotesOpen))}>
          {props.boardLabel}
        </div>
      );
    },
  };
});
const runtimeFixture = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("@/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/runtime")>(),
  useLensRuntimeOptional: () => runtimeFixture.runtime,
}));
vi.mock("../MobileMockupFrame", () => ({
  MobileMockupFrame: (props: { url: string; name: string }) => <div data-testid="mobile-frame" data-url={props.url}>{props.name}</div>,
}));
vi.mock("./boardPreviews", () => ({
  BoardPreviewRenderer: () => null,
  previewKey: (path: string) => path,
  useBoardPreview: () => ({ src: null, failed: false }),
}));

function setup(overrides: Partial<DesignRunViewProps> = {}) {
  const selections: DesignRunSelection[] = [];
  const props: DesignRunViewProps = {
    run: sampleRun,
    root: "/w/nexus-mockups",
    manifestPath: "/w/nexus-mockups/design-run.json",
    target: null,
    lastSelection: null,
    onSelectionChange: (sel) => selections.push(sel),
    mode: "canvas",
    onModeChange: () => undefined,
    ...overrides,
  };
  // G1: the run's header controls are drawn by the pane header (MockupsSurface); this stands in for it.
  function Pane(extra: Partial<DesignRunViewProps>) {
    const [h, setH] = useState<DesignRunHeader | null>(null);
    return (
      <>
        {h ? (
          <div data-testid="pane-header">
            <button type="button" aria-label="Navigator" aria-pressed={h.navOpen} onClick={h.onToggleNav} />
            <h1>{h.title}</h1>
            <span>{h.ticket}</span>
            <button type="button" aria-label="Canvas" aria-pressed={h.mode === "canvas"} onClick={() => h.onMode("canvas")} />
            <button type="button" aria-label="Structured" aria-pressed={h.mode === "structured"} onClick={() => h.onMode("structured")} />
            <button type="button" aria-label="Notes" aria-pressed={h.notesOpen} onClick={h.onToggleNotes}>{h.openNotes || ""}</button>
            <button type="button" aria-label={h.approved ? "Approved" : "Approve"} onClick={h.onApprove} />
            <button type="button" aria-label="Version history" onClick={h.onHistory} />
            <button type="button" aria-label={h.branchLabel} onClick={h.onBranch} />
          </div>
        ) : null}
        <DesignRunView {...props} {...extra} onHeaderChange={setH} />
      </>
    );
  }
  const view = render(<Pane />);
  const rerender = (next: Partial<DesignRunViewProps>) => view.rerender(<Pane {...next} />);
  return { ...view, rerender, props, selections, last: () => selections.at(-1) };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  hostHeader.owner = null;
  hostHeader.saved = null;
  runtimeFixture.runtime = null;
});

describe("DesignRunView (3.1)", () => {
  it("puts V2's header controls in the pane header and draws the navigator and board head", () => {
    const view = setup();
    expect(screen.getByRole("heading", { name: "Nexus redesign" })).toBeTruthy();
    expect(within(screen.getByTestId("pane-header")).getByText("T-1514")).toBeTruthy();
    // G1: one header. The run draws no header bar of its own.
    expect(view.container.querySelector(".dr-header")).toBeNull();
    const nav = screen.getByRole("complementary", { name: "Navigator" });
    expect(within(nav).getByRole("button", { name: "Agents" }).className).toContain("is-active");
    expect(within(nav).getByRole("button", { name: /C3 · Activity/ }).className).toContain("is-active");
    expect(screen.getByText("5 artboards")).toBeTruthy();
    // draws Branch in the navigator footer and in the board head; the pane's ⋯ menu adds a third.
    expect(screen.getAllByRole("button", { name: "Branch from C3" })).toHaveLength(3);
  });

  it("collapses and reveals the navigator", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Navigator" }));
    expect(screen.queryByRole("complementary", { name: "Navigator" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Navigator" }));
    expect(screen.getByRole("complementary", { name: "Navigator" })).toBeTruthy();
  });

  it("changes state and viewport on the same selection, and restores the pane's last selection", () => {
    const { last } = setup({ lastSelection: { revision: "c2", screen: "manager", state: "default", viewport: "desktop" } });
    expect(last()).toEqual({ revision: "c2", screen: "manager", state: "default", viewport: "desktop" });
    fireEvent.click(screen.getByRole("button", { name: "Filled" }));
    expect(last()).toMatchObject({ state: "empty" });
    fireEvent.click(screen.getByRole("button", { name: "Phone" }));
    expect(last()).toEqual({ revision: "c2", screen: "manager", state: "empty", viewport: "phone" });
  });

  it("keeps two panes' selections independent", () => {
    const a = setup();
    const b = setup();
    fireEvent.click(within(a.container).getByRole("button", { name: "Accounts" }));
    expect(a.last()).toMatchObject({ screen: "manager" });
    expect(b.last()).toMatchObject({ screen: "agents" });
  });

  it("uses V2's keys and never takes typing from a focused control", () => {
    // a wide pane, so the Canvas tiles hold the note card and N notes on the Canvas.
    if (!globalThis.CSS?.escape) vi.stubGlobal("CSS", { escape: (value: string) => value });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(2400);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(1600);
    const { container } = setup();
    const root = screen.getByTestId("design-run");
    const note = screen.getByRole("button", { name: "Note" });
    fireEvent.keyDown(root, { key: "n" });
    expect(note.getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(root, { key: "Escape" });
    expect(note.getAttribute("aria-pressed")).toBe("false");
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Screen" }), { key: "n" });
    expect(note.getAttribute("aria-pressed")).toBe("false");
    fireEvent.keyDown(container.querySelector('.dr-tile[data-r="c2"]')!, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Return to canvas" })).toBeTruthy();
  });

  const withNewer = (change: Partial<DesignRunManifest> = {}): DesignRunManifest => ({
    ...sampleRun,
    generation: 3,
    revisions: [...sampleRun.revisions, { ...sampleRun.revisions[4]!, id: "c4", label: "C4", title: "Rail", parent: "c3" }],
    order: [...sampleRun.order, "c4"],
    ...change,
  });
  const place = (container: HTMLElement, revision: string) => {
    const tile = container.querySelector<HTMLElement>(`.dr-tile[data-r="${revision}"]`)!;
    const by = tile.parentElement!.style;
    return [tile.style.left, tile.style.top, tile.style.width].map(parseFloat).concat([by.left, by.top].map((v) => parseFloat(v) || 0), [...by.transform.matchAll(/-?[\d.]+(?=px)/g)].map((m) => Number(m[0])));
  };

  it.each(["Note", "Edit"])("takes in a newer revision at once with %s on, and leaves the page that is worked on where it is", (tool) => {
    const newer = withNewer();
    const onAdoptNewer = vi.fn();
    const { rerender, last, container } = setup({ onAdoptNewer });
    // Large enough on the canvas, a page is noted on right there; it is edited at its own size.
    const board = screen.getByRole("combobox", { name: "Screen" }).ownerDocument.querySelector<HTMLElement>(".dr-tile")!;
    for (let i = 0; i < 8; i += 1) fireEvent.keyDown(board, { key: "+" });
    fireEvent.click(screen.getByRole("button", { name: tool }));
    rerender({ newer, onAdoptNewer });
    expect(onAdoptNewer).toHaveBeenCalledTimes(1);
    const onMap = tool === "Note";
    expect(Boolean(container.querySelector(".dr-board"))).toBe(onMap);
    const before = onMap ? place(container, "c3") : [];
    act(() => {
      rerender({ run: newer, newer: null, onAdoptNewer });
    });
    expect(screen.getByRole("status").textContent).toBe("C4 published");
    expect(last()).toMatchObject({ revision: "c3" });
    expect(screen.getByRole("button", { name: tool }).getAttribute("aria-pressed")).toBe("true");
    if (onMap) {
      expect(container.querySelector('.dr-tile[data-r="c4"]')).toBeTruthy();
      const sum = (at: number[]) => [at[0]! + at[3]! + (at[5] ?? 0), at[1]! + at[4]! + (at[6] ?? 0), at[2]!];
      sum(place(container, "c3")).forEach((value, i) => expect(value).toBeCloseTo(sum(before)[i]!, 0));
    }
  });

  it("waits with a newer run that no longer has the page someone works on", () => {
    const newer = withNewer({
      revisions: sampleRun.revisions.map((r) => r.id === "c3" ? { ...r, boards: r.boards.map((b) => ({ ...b, entry: `other-${b.entry}` })) } : r),
      order: sampleRun.order,
    });
    const onAdoptNewer = vi.fn();
    const { rerender } = setup({ onAdoptNewer });
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    rerender({ newer, onAdoptNewer });
    expect(onAdoptNewer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    expect(onAdoptNewer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    expect(onAdoptNewer).toHaveBeenCalledTimes(1);
  });

  it("keeps Note mode active when toggling the Notes panel", () => {
    setup();
    const note = screen.getByRole("button", { name: "Note" });
    const notesToggle = screen.getByRole("button", { name: "Notes" });
    fireEvent.click(note);
    expect(note.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(notesToggle);
    expect(note.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(notesToggle);
    expect(note.getAttribute("aria-pressed")).toBe("true");
  });

  it("branches from the selected revision and selects the new direction (4.1)", async () => {
    const onBranch = vi.fn(async () => "d1");
    const { rerender, last } = setup({ onBranch });
    fireEvent.click(screen.getAllByRole("button", { name: "Branch from C3" })[0]!);
    const dialog = screen.getByRole("dialog", { name: "Branch from C3" });
    expect(within(dialog).getByText(/copy of these three screens and their current text/)).toBeTruthy();
    fireEvent.change(within(dialog).getByPlaceholderText("Quiet rail"), { target: { value: "Quiet rail" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Create branch" }));
    });
    expect(onBranch).toHaveBeenCalledWith("c3", "Quiet rail");
    const branched: DesignRunManifest = {
      ...sampleRun,
      generation: 3,
      directions: [...sampleRun.directions, { id: "quiet-rail", letter: "D", name: "Quiet rail", from: { revision: "c3" } }],
      revisions: [...sampleRun.revisions, { ...sampleRun.revisions[4]!, id: "d1", label: "D1", direction: "quiet-rail", title: "From C3", parent: "c3" }],
      order: [...sampleRun.order, "d1"],
    };
    act(() => {
      rerender({ onBranch, run: branched });
    });
    expect(last()).toMatchObject({ revision: "d1", screen: "agents" });
    const nav = screen.getByRole("complementary", { name: "Navigator" });
    expect(within(nav).getByRole("button", { name: /Quiet rail/ }).className).toContain("is-active");
    fireEvent.click(within(nav).getByRole("button", { name: "Version history" }));
    expect(screen.getByText("Branched D1 · Quiet rail from C3")).toBeTruthy();
  });

  it("compares two exact revisions on the same board, reports a missing counterpart and returns (4.2)", () => {
    const { container, last } = setup({ mode: "structured", lastSelection: { revision: "c3", screen: "manager", state: "empty", viewport: "phone" } });
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    const left = screen.getByRole("combobox", { name: "Select left revision" }) as HTMLSelectElement;
    const right = screen.getByRole("combobox", { name: "Select right revision" }) as HTMLSelectElement;
    expect([left.value, right.value]).toEqual(["c2", "c3"]);
    expect(container.querySelector('.dr-compare .dr-tile[data-r="c2"]')).toBeTruthy();
    expect(screen.getByTestId("live-board").getAttribute("data-path")).toBe("/w/nexus-mockups/revisions/x/manager-empty.html");
    // The other side never equals the selected revision: picking it swaps the pair.
    fireEvent.change(left, { target: { value: "c3" } });
    expect([left.value, right.value]).toEqual(["c3", "c2"]);
    fireEvent.change(right, { target: { value: "a1" } });
    fireEvent.change(left, { target: { value: "c2" } });
    expect(last()).toMatchObject({ revision: "a1", screen: "manager", state: "empty", viewport: "phone" });
    fireEvent.click(screen.getByRole("button", { name: "Return to structured" }));
    expect(screen.queryByRole("combobox", { name: "Select left revision" })).toBeNull();
    expect(last()).toMatchObject({ revision: "a1", screen: "manager", state: "empty", viewport: "phone" });
  });

  it("names a missing counterpart instead of substituting another board (4.2)", () => {
    setup({ mode: "structured", lastSelection: { revision: "c2", screen: "home", state: "default", viewport: "desktop" } });
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Select left revision" }), { target: { value: "c3" } });
    expect(screen.getByText("Not in C3")).toBeTruthy();
  });

  it("puts the live board's owner chip in the Notes panel header and opens no second notes list (G2, 5.2)", () => {
    hostHeader.owner = "Owner: Steward";
    // The structured board is live (on the map a board is live under Note and Edit text).
    setup({ mode: "structured" });
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    const notes = screen.getByRole("complementary", { name: "Notes" });
    expect(within(screen.getByTestId("design-run-owner")).getByRole("button", { name: "Owner: Steward" })).toBeTruthy();
    expect(notes.contains(screen.getByTestId("design-run-owner"))).toBe(true);
    // 's Notes panel is the one list: the live board never opens its own notes panel beside it.
    for (const board of screen.getAllByTestId("live-board")) expect(board.getAttribute("data-notes-open")).toBe("false");
  });

  it("draws the compare side in the phone's frame when the host serves the phone partition (7.1)", async () => {
    const mockupOpen = vi.fn(async () => ({ token: "t", url: "https://lens-mockups.invalid/x/revisions/c2/agents.html", partition: "lens-mobile" }));
    (window as { lensElectron?: unknown }).lensElectron = { mockupOpen, mockupClose: vi.fn(async () => null) };
    try {
      setup({ mode: "structured" });
      fireEvent.click(screen.getByRole("button", { name: "Compare" }));
      const frame = await screen.findByTestId("mobile-frame");
      expect(frame.getAttribute("data-url")).toContain("lens-mockups.invalid");
      const guest = frame.parentElement as HTMLElement;
      expect(guest.className).toBe("dr-compare-guest");
      expect(guest.style.transform).toMatch(/^scale\(/);
      expect(document.querySelector("webview")).toBeNull();
    } finally {
      delete (window as { lensElectron?: unknown }).lensElectron;
    }
  });

  it("counts a note in the Notes panel from the live board's save result, without waiting for a read (5.1)", () => {
    hostHeader.saved = { path: "", versions: [{ number: 1 }], marks: [{
      number: 1, thread: { id: "t1", state: "open" }, version: 1, page: 1, rect: [0.2, 0.3, 0.1, 0.05], sent: false,
      entries: [{ author: { type: "user", id: "user", label: "Director" }, body: "Tighten the heading" }],
    }] };
    // One file per board, as a published run has (the sample shares entries across revisions).
    const run = { ...sampleRun, revisions: sampleRun.revisions.map((r) => ({ ...r, boards: r.boards.map((b) => ({ ...b, entry: `revisions/${r.id}/${b.screen}-${b.state}.html` })) })) };
    setup({ run, mode: "structured" });
    fireEvent.click(within(screen.getByTestId("pane-header")).getByRole("button", { name: "Notes" }));
    const notes = screen.getByRole("complementary", { name: "Notes" });
    expect(within(notes).getByRole("heading").textContent).toBe("Notes · 1 open");
    expect(within(notes).getByText("Tighten the heading")).toBeTruthy();
  });

  it("keeps an approval in Run history after it is reopened and adds the reopen (6.2)", () => {
    setup({ approvalHistory: [{ revision: "c3", kind: "approved", at: "T1" }, { revision: "c3", kind: "reopened", at: "T2" }] });
    fireEvent.click(within(screen.getByTestId("pane-header")).getByRole("button", { name: "Version history" }));
    const lines = [...screen.getByRole("dialog", { name: "Version history" }).querySelectorAll(".dr-log > div")].map((d) => d.textContent);
    expect(lines.slice(0, 2)).toEqual(["Reopened C3", "Approved C3"]);
  });

  it("serves the compare side at its newest review version, so the phone shows its saved text edits (7.1/5.3)", async () => {
    const open = vi.fn(async () => ({ versions: [
      { number: 1, source_hash: "h1", texts: {} },
      { number: 2, source_hash: "h2", texts: { "element:0.1": "Line one, tightened" } },
    ], marks: [] }));
    runtimeFixture.runtime = { comments: { review: { open } } };
    const mockupOpen = vi.fn(async () => ({ token: "t", url: "https://lens-mockups.invalid/x/revisions/c2/agents.html", partition: "lens-mobile" }));
    (window as { lensElectron?: unknown }).lensElectron = { mockupOpen, mockupClose: vi.fn(async () => null) };
    try {
      setup({ mode: "structured" });
      fireEvent.click(screen.getByRole("button", { name: "Compare" }));
      await screen.findByTestId("mobile-frame");
      expect(mockupOpen).toHaveBeenCalledWith(expect.objectContaining({ review: { version: 2, sourceHash: "h2" } }));
      expect(mockupOpen).not.toHaveBeenCalledWith({ filePath: expect.any(String) });
    } finally {
      delete (window as { lensElectron?: unknown }).lensElectron;
    }
  });

  it("shows a broken board's reason in its frame and keeps other boards usable (7.2)", () => {
    const { container } = setup({ broken: { "revisions/x/agents-default.html": "agents.html changed after it was published" } });
    // Every sample board shares one entry per screen here, so the agents boards are broken.
    expect(container.querySelectorAll('.dr-tile [role="alert"]').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Accounts" }));
    expect(container.querySelector('.dr-tile [role="alert"]')).toBeNull();
  });
});

describe("DesignRunView narrow pane and touch (7.1)", () => {
  // The pane is measured, not the window: give every element a 400 px phone-width box.
  function narrowPane(width = 400) {
    // jsdom has no CSS.escape; a measured stage reaches 's reveal, which uses it.
    if (!globalThis.CSS?.escape) vi.stubGlobal("CSS", { escape: (value: string) => value });
    const w = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
    const h = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(780);
    return () => {
      w.mockRestore();
      h.mockRestore();
    };
  }

  it("starts with the navigator as a closed drawer; Escape closes it and returns focus to its toggle", () => {
    const restore = narrowPane();
    try {
      const { container } = setup();
      expect(screen.queryByRole("complementary", { name: "Navigator" })).toBeNull();
      const toggle = screen.getByRole("button", { name: "Navigator" });
      fireEvent.click(toggle);
      expect(screen.getByRole("complementary", { name: "Navigator" })).toBeTruthy();
      expect(container.querySelector(".dr-scrim")).toBeTruthy();
      fireEvent.keyDown(screen.getByTestId("design-run"), { key: "Escape" });
      expect(screen.queryByRole("complementary", { name: "Navigator" })).toBeNull();
    } finally {
      restore();
    }
  });

  it("closes the drawer after choosing a screen or revision, and the scrim closes it by touch", () => {
    const restore = narrowPane();
    try {
      const { container, last } = setup();
      fireEvent.click(screen.getByRole("button", { name: "Navigator" }));
      fireEvent.click(screen.getByRole("button", { name: "Accounts" }));
      expect(last()).toMatchObject({ screen: "manager" });
      expect(screen.queryByRole("complementary", { name: "Navigator" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Navigator" }));
      fireEvent.click(container.querySelector(".dr-scrim")!);
      expect(screen.queryByRole("complementary", { name: "Navigator" })).toBeNull();
      // Notes and the navigator never cover the pane together.
      fireEvent.click(screen.getByRole("button", { name: "Navigator" }));
      fireEvent.click(screen.getByRole("button", { name: "Notes" }));
      expect(screen.queryByRole("complementary", { name: "Navigator" })).toBeNull();
      expect(screen.getByRole("complementary", { name: "Notes" })).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("keeps Approve, Notes, the view tabs and every tool reachable with accessible names", () => {
    const restore = narrowPane(320);
    try {
      setup();
      expect(["Canvas", "Structured"].map((name) => screen.getByRole("button", { name }).getAttribute("aria-pressed")))
        .toEqual(["true", "false"]);
      for (const name of ["Approve", "Notes", "Version history", "Select", "Pan", "Note", "Edit", "Undo", "Redo", "Zoom out", "Zoom in", "Fit to pane"]) {
        expect(screen.getByRole("button", { name })).toBeTruthy();
      }
    } finally {
      restore();
    }
  });

  it("double-tap focuses a board; Enter focuses the board that has keyboard focus and Space selects it", () => {
    const { container, last } = setup();
    const tile = (r: string) => container.querySelector<HTMLElement>(`.dr-tile[data-r="${r}"]`)!;
    fireEvent.click(tile("b1"));
    fireEvent.click(tile("b1"));
    expect(screen.getByRole("button", { name: "Return to canvas" })).toBeTruthy();
    expect(last()).toMatchObject({ revision: "b1" });
    fireEvent.click(screen.getByRole("button", { name: "Return to canvas" }));
    tile("a1").focus();
    fireEvent.keyDown(tile("a1"), { key: " " });
    expect(last()).toMatchObject({ revision: "a1" });
    tile("c2").focus();
    fireEvent.keyDown(tile("c2"), { key: "Enter" });
    expect(last()).toMatchObject({ revision: "c2" });
    // The focused board unmounted: keyboard focus moves to Return, and Escape brings it back to the board.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Return to canvas" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(tile("c2"));
    // On a button, Enter and Space stay the button's own keys (never prevented).
    expect(fireEvent.keyDown(screen.getByRole("button", { name: "Navigator" }), { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(within(screen.getByTestId("pane-header")).getByRole("button", { name: "Version history" }), { key: " " })).toBe(true);
  });

  it("moves focus into a sheet and back to the control that opened it", async () => {
    setup();
    const more = within(screen.getByTestId("pane-header")).getByRole("button", { name: "Version history" });
    more.focus();
    fireEvent.click(more);
    const dialog = screen.getByRole("dialog", { name: "Version history" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(more);
  });
});
