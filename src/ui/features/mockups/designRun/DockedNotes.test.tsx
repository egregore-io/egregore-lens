// @vitest-environment jsdom
// notes docked on the right edge of the Mock-ups pane with a leader line to their spot
// (docked-notes design, variant A, approved by).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { DesignRunView, type DesignRunHeader, type DesignRunViewProps } from "./DesignRunView";
import { folderRoot, folderRun } from "./designRunTestRun";
import { leaderGeometry } from "./leaderLine";

// The live board stands in for the review host: it draws the review layer's pin and mark for each
// note of its file, as MockupCanvas does from the guest picker's measured rects.
const live = vi.hoisted(() => ({ pins: {} as Record<string, string[]> }));
vi.mock("../MockupReviewHost", () => ({
  MockupReviewHost: (props: {
    path: string;
    linkedNoteId?: string | null;
    linkPulse?: boolean;
    revealNote?: { id: string } | null;
    board?: { displayWidth: number };
  }) => (
    <div data-testid="live-board" data-path={props.path} data-linked={props.linkedNoteId ?? ""}
      data-pulse={String(Boolean(props.linkPulse))} data-reveal={props.revealNote?.id ?? ""} data-width={props.board?.displayWidth}>
      <div className="mock-scroller" style={{ overflowX: "auto", overflowY: "auto" }}>
      <div className="mockups-board-clip">
        {(live.pins[props.path] ?? []).map((id) => (
          <div key={id} className="review-page-mark-group" data-linked={props.linkedNoteId === id ? "true" : undefined}>
            <div className="review-page-mark" />
            <button type="button" data-review-pin={id} aria-label={`Live pin ${id}`} />
          </div>
        ))}
      </div>
      </div>
    </div>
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
vi.mock("./boardPreviews", () => ({
  BoardPreviewRenderer: () => null,
  previewKey: (path: string) => path,
  useBoardPreview: () => ({ src: "data:image/png;base64,", failed: false, pageHeight: 850 }),
}));

type Node = { name: string; path: string; is_dir: boolean; children?: Node[] };
const secondRevision = `${folderRoot}/peek-v2.html`;
const thirdRevision = `${folderRoot}/peek-v2-edit-1.html`;
const mark = (id: string, number: number, body: string, rect: number[], state = "open") => ({
  number, thread: { id, state }, version: 1, page: 1, rect, sent: false, quote: `${body} row`,
  entries: [{ author: { type: "user", id: "user", label: "Director" }, body }],
});
const reviews: Record<string, unknown> = {
  [secondRevision]: { path: secondRevision, versions: [{ number: 1 }], suggestions: [], marks: [
    mark("n1", 1, "Bigger switcher", [0.2, 0.2, 0.2, 0.05]),
    mark("n2", 2, "Linear row spacing", [0.2, 0.6, 0.2, 0.05]),
    mark("n9", 3, "Old heading", [0.1, 0.1, 0.1, 0.05], "closed"),
  ] },
  [thirdRevision]: { path: thirdRevision, versions: [{ number: 1 }], suggestions: [], marks: [
    mark("n3", 1, "Tighten the header", [0.3, 0.1, 0.3, 0.05]),
    mark("n4", 2, "Muted footer", [0.3, 0.5, 0.3, 0.05]),
  ] },
};

function fakeDisk() {
  const file = (path: string): Node => ({ name: path.split("/").at(-1)!, path, is_dir: false });
  const tree: Node = { name: "peek-mockups", path: folderRoot, is_dir: true, children: [
    file(`${folderRoot}/peek-v1.html`), file(secondRevision), file(`${secondRevision}.review.json`), file(thirdRevision), file(`${thirdRevision}.review.json`),
  ] };
  const append = vi.fn(async (threadId: string, input: { body: string }) => ({
    id: "e2", ref: "E-2", number: 2, thread_id: threadId, kind: "note", body: input.body,
    author: { type: "user", id: "user", label: "Director" }, created_at: "2026-12-17T00:00:00Z",
  }));
  runtimeFixture.runtime = {
    workspace: { readTree: vi.fn(async () => ({ path: folderRoot, root: tree, updated_at: 0 })) },
    comments: { append, review: { open: vi.fn(async (path: string) => {
      if (!reviews[path]) throw new Error("no review");
      return reviews[path];
    }) } },
  };
  return { append };
}

// Layout: jsdom has none, so each part of the run reports a set box. The pane is `width` wide;
// the docked panel takes 288 px on the right (an overlay of 292 px in a narrow pane).
const geometry = vi.hoisted(() => ({ width: 1280, pins: {} as Record<string, { left: number; top: number }> }));
const R = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
function rectFor(el: Element): DOMRect {
  const W = geometry.width;
  const narrow = W <= 885;
  const panel = narrow ? 292 : 288;
  if (el.classList.contains("dr-body")) return R(0, 0, W, 700);
  if (el.classList.contains("dr-stage")) return R(0, 45, narrow ? W : W - panel, 655);
  if (el.classList.contains("dr-notes")) return R(W - panel, narrow ? 45 : 0, panel, narrow ? 655 : 700);
  if (el.classList.contains("dr-notes-list")) return R(W - panel, 100, panel, 600);
  const card = (el as HTMLElement).dataset?.noteCard;
  if (card) {
    const all = [...document.querySelectorAll("[data-note-card]")];
    return R(W - panel + 8, 110 + all.indexOf(el) * 120, panel - 16, 110);
  }
  const chip = (el as HTMLElement).dataset?.railChip;
  if (chip) {
    const all = [...document.querySelectorAll("[data-rail-chip]")];
    return R(W - 38, 90 + all.indexOf(el) * 32, 30, 28);
  }
  if ((el as HTMLElement).dataset?.dockPeek) return R(W - 46 - 262, 120, 250, 90);
  const pin = (el as HTMLElement).dataset?.note ?? (el as HTMLElement).dataset?.reviewPin;
  if (pin && (el.classList.contains("dr-pin") || el.hasAttribute("data-review-pin"))) {
    const at = geometry.pins[pin] ?? { left: 300, top: 200 };
    return R(at.left, at.top, 24, 24);
  }
  if (el.classList.contains("dr-frame") || el.classList.contains("mockups-board-clip") || el.classList.contains("dr-tile")) return R(-5000, -5000, 10000, 10000);
  return R(0, 0, 0, 0);
}

function setup(width: number, overrides: Partial<DesignRunViewProps> = {}) {
  geometry.width = width;
  if (!globalThis.CSS?.escape) vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(700);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return rectFor(this);
  });
  const port = fakeDisk();
  const props: DesignRunViewProps = {
    run: folderRun, root: folderRoot, manifestPath: `${folderRoot}/design-run.json`, target: null,
    lastSelection: null, onSelectionChange: () => undefined, mode: "canvas", onModeChange: () => undefined, ...overrides,
  };
  function Pane() {
    const [h, setH] = useState<DesignRunHeader | null>(null);
    return (
      <>
        {h ? <button type="button" aria-label="Notes" aria-pressed={h.notesOpen} onClick={h.onToggleNotes} /> : null}
        <DesignRunView {...props} onHeaderChange={setH} />
      </>
    );
  }
  const view = render(<Pane />);
  return { ...view, port };
}

const openDock = async () => {
  await screen.findAllByRole("button", { name: /^Note \d$/ });
  fireEvent.click(screen.getByRole("button", { name: "Notes" }));
  const dock = screen.getByRole("complementary", { name: "Notes" });
  await waitFor(() => expect(within(dock).getByRole("heading").textContent).toBe("Notes · 4 open"));
  return dock;
};
const card = (id: string) => document.querySelector<HTMLElement>(`[data-note-card="${id}"]`)!;
const line = () => screen.queryByTestId("leader-line");
const point = (attr: string | null) => attr!.split(",").map(Number) as [number, number];
const frame = () => act(() => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
const camera = (container: HTMLElement) => {
  const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(container.querySelector<HTMLElement>(".dr-board")!.style.transform)!;
  return { dx: Number(m[1]), dy: Number(m[2]) };
};

beforeEach(() => {
  geometry.pins = {};
  live.pins = {};
});
afterEach(() => {
  cleanup();
  runtimeFixture.runtime = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the leader line's geometry", () => {
  it("runs from the card's left edge to the pin, and to an edge cue when the pin is off-screen", () => {
    const visible = { left: 0, top: 45, width: 992, height: 655 };
    const on = leaderGeometry({ origin: { left: 0, top: 0 }, anchor: { left: 1000, top: 110, width: 270, height: 110 }, point: { x: 312, y: 212 }, visible });
    expect([on.ax, on.ay, on.ex, on.ey, on.off]).toEqual([1000, 126, 312, 212, false]);
    expect(on.d.startsWith("M1000 126 C")).toBe(true);
    expect(on.d.endsWith("312 212")).toBe(true);
    const off = leaderGeometry({ origin: { left: 0, top: 0 }, anchor: { left: 1000, top: 110, width: 270, height: 110 }, point: { x: 312, y: 1300 }, visible });
    expect(off.off).toBe(true);
    expect(off.dir).toBe("down");
    expect(off.ey).toBeLessThanOrEqual(45 + 655 - 72);
  });
});

describe("docked notes (variant A)", () => {
  it("hovering a note draws its line to the right pin, outlines the spot and lights the pin", async () => {
    geometry.pins = { n3: { left: 300, top: 200 }, n4: { left: 420, top: 380 } };
    setup(1280);
    await openDock();
    fireEvent.mouseEnter(card("n4"));
    const svg = line()!;
    expect(svg).toBeTruthy();
    const [ex, ey] = point(svg.getAttribute("data-end"));
    expect(Math.abs(ex - 432)).toBeLessThanOrEqual(3);
    expect(Math.abs(ey - 392)).toBeLessThanOrEqual(3);
    const [ax, ay] = point(svg.getAttribute("data-start"));
    const box = card("n4").getBoundingClientRect();
    expect(Math.abs(ax - box.left)).toBeLessThanOrEqual(3);
    expect(Math.abs(ay - (box.top + 16))).toBeLessThanOrEqual(3);
    expect(svg.getAttribute("data-off")).toBe("false");
    expect(card("n4").className).toContain("is-hot");
    expect(document.querySelector('.dr-pin[data-note="n4"]')!.className).toContain("is-linked");
    expect(document.querySelector('.dr-spot[data-note="n4"]')!.className).toContain("is-linked");
    expect(document.querySelector('.dr-pin[data-note="n3"]')!.className).not.toContain("is-linked");
    // Hovering the pin itself links the same note.
    fireEvent.mouseLeave(card("n4"));
    fireEvent.mouseOver(screen.getAllByRole("button", { name: "Note 1" }).find((b) => b.dataset.note === "n3")!);
    await waitFor(() => expect(card("n3").className).toContain("is-hot"));
    expect(point(line()!.getAttribute("data-end"))).toEqual([312, 212]);
  });

  it("a pin click selects its note, scrolls the list to it and keeps the line until Esc", async () => {
    setup(1280);
    const dock = await openDock();
    const list = dock.querySelector<HTMLElement>(".dr-notes-list")!;
    expect(list.scrollTop).toBe(0);
    const pin = document.querySelector<HTMLElement>('.dr-pin[data-note="n4"]')!;
    fireEvent.click(pin);
    await frame();
    expect(card("n4").className).toContain("is-sel");
    // The list centres the card: its top in the list (470 - 100) less half the list's height (350).
    expect(list.scrollTop).toBe(20);
    expect(line()).toBeTruthy();
    fireEvent.keyDown(screen.getByTestId("design-run"), { key: "Escape" });
    expect(card("n4").className).not.toContain("is-sel");
    await waitFor(() => expect(line()).toBeNull());
  });

  it("an off-screen spot ends at an edge cue on hover; a click pans the board to centre it", async () => {
    geometry.pins = { n2: { left: 400, top: 1200 } };
    const { container } = setup(1280);
    await openDock();
    const before = camera(container);
    fireEvent.mouseEnter(card("n2"));
    expect(line()!.getAttribute("data-off")).toBe("true");
    const cue = screen.getByRole("button", { name: /Linear row spacing row.*below · click to show/ });
    // Hover never moves the board.
    expect(camera(container)).toEqual(before);
    fireEvent.mouseEnter(cue);
    fireEvent.click(cue);
    const after = camera(container);
    // The visible stage's centre is (496, 372.5); the pin's centre is (412, 1212).
    expect(after.dx - before.dx).toBeCloseTo(496 - 412, 0);
    expect(after.dy - before.dy).toBeCloseTo(372.5 - 1212, 0);
    expect(card("n2").className).toContain("is-sel");
  });

  it("a resolved note draws no line and folds under Resolved", async () => {
    setup(1280);
    const dock = await openDock();
    expect(card("n9")).toBeNull();
    // One line under every filter; its notes are one line each.
    for (const filter of ["All", "Mine", "Open"]) {
      fireEvent.click(within(dock).getByRole("button", { name: filter }));
      expect(within(dock).getByRole("button", { name: "Resolved 1" }).getAttribute("aria-expanded")).toBe("false");
    }
    fireEvent.click(within(dock).getByRole("button", { name: "Resolved 1" }));
    const row = within(dock).getByRole("button", { name: /Old heading/ });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(card("n9")).toBeNull();
    fireEvent.click(row);
    expect(within(card("n9")).getByRole("button", { name: "Reopen" })).toBeTruthy();
    expect(within(card("n9")).getByRole("button", { name: "Reply" })).toBeTruthy();
    // What was opened is still open when the panel comes back.
    fireEvent.click(within(dock).getByRole("button", { name: "Close notes" }));
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    expect(card("n9")).toBeTruthy();
    fireEvent.mouseEnter(card("n9"));
    expect(line()).toBeNull();
    fireEvent.click(card("n9"));
    expect(line()).toBeNull();
  });

  it("in Focus, the live board's notes lead; other boards' notes stay listed, dimmed, with no line", async () => {
    live.pins = { [thirdRevision]: ["n3", "n4"] };
    geometry.pins = { n3: { left: 500, top: 300 } };
    setup(1280);
    const dock = await openDock();
    fireEvent.click(document.querySelector<HTMLElement>('.dr-zoom [data-act="focus"]')!);
    const groups = [...dock.querySelectorAll(".dr-grp")].map((g) => g.textContent);
    expect(groups).toEqual(["This board A3", "Other boards"]);
    expect(card("n3").className).not.toContain("is-dim");
    expect(card("n1").className).toContain("is-dim");
    expect(card("n2").className).toContain("is-dim");
    fireEvent.mouseEnter(card("n1"));
    expect(line()).toBeNull();
    fireEvent.mouseLeave(card("n1"));
    // The live board's note: the line ends on the review layer's own pin, and the host outlines it.
    fireEvent.mouseEnter(card("n3"));
    expect(point(line()!.getAttribute("data-end"))).toEqual([512, 312]);
    expect(screen.getByTestId("live-board").getAttribute("data-linked")).toBe("n3");
    // Its pin selects the note in the dock instead of opening the board's floating card.
    fireEvent.mouseLeave(card("n3"));
    fireEvent.click(screen.getByRole("button", { name: "Live pin n4" }));
    expect(card("n4").className).toContain("is-sel");
  });

  it("collapses to a rail of note chips grouped by board; a chip still previews and draws the line", async () => {
    setup(1280);
    const dock = await openDock();
    fireEvent.click(within(dock).getByRole("button", { name: "Collapse notes" }));
    const rail = screen.getByRole("complementary", { name: "Notes" });
    expect(rail.className).toContain("dr-rail");
    expect([...rail.querySelectorAll(".dr-rail-label")].map((l) => l.textContent)).toEqual(["A2", "A3"]);
    expect(within(rail).getAllByRole("button", { name: /^Note \d$/ })).toHaveLength(4);
    const chip = rail.querySelector<HTMLElement>('[data-rail-chip="n3"]')!;
    fireEvent.mouseEnter(chip);
    expect(rail.querySelector('[data-dock-peek="n3"]')?.textContent).toContain("Tighten the header");
    const svg = line()!;
    expect(svg).toBeTruthy();
    // From the peek card's left edge to the pin.
    expect(point(svg.getAttribute("data-start"))[0]).toBe(1280 - 46 - 262);
    fireEvent.click(within(rail).getByRole("button", { name: "Expand notes" }));
    expect(screen.getByRole("complementary", { name: "Notes" }).querySelector(".dr-notes-list")).toBeTruthy();
  });

  it("a narrow pane overlays the board with no scrim, and pans a covered spot into the free part", async () => {
    geometry.pins = { n3: { left: 500, top: 300 } };
    const { container } = setup(630);
    await openDock();
    expect(container.querySelector(".dr-scrim")).toBeNull();
    const before = camera(container);
    fireEvent.mouseEnter(card("n3"));
    // The panel starts at 338: the spot (512) is under it; the free part's centre is 169.
    await waitFor(() => expect(camera(container).dx - before.dx).toBeCloseTo(169 - 512, 0));
    expect(line()).toBeTruthy();
  });

  it("on a phone, notes are a bottom sheet; a tap folds it to a bar and zooms the board to the spot", async () => {
    live.pins = { [thirdRevision]: ["n3", "n4"] };
    setup(390);
    await openDock();
    const sheet = screen.getByRole("complementary", { name: "Notes" });
    expect(sheet.className).toContain("is-sheet");
    fireEvent.click(card("n4"));
    expect(screen.queryByRole("complementary", { name: "Notes" })).toBeNull();
    const bar = screen.getByRole("region", { name: "Note" });
    expect(within(bar).getByText("Muted footer")).toBeTruthy();
    expect(screen.getByText("Note 4 of 4")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Return to canvas" })).toBeTruthy();
    const board = screen.getByTestId("live-board");
    expect(board.getAttribute("data-path")).toBe(thirdRevision);
    expect(board.getAttribute("data-reveal")).toBe("n4");
    expect(board.getAttribute("data-linked")).toBe("n4");
    expect(board.getAttribute("data-pulse")).toBe("true");
    expect(line()).toBeNull();
    const zoomed = Number(board.getAttribute("data-width"));
    fireEvent.click(screen.getByRole("button", { name: "Fit to pane" }));
    expect(zoomed / Number(screen.getByTestId("live-board").getAttribute("data-width"))).toBeCloseTo(1.8, 1);
    // Previous steps to the board's other note; the list button opens the sheet again.
    fireEvent.click(within(screen.getByRole("region", { name: "Note" })).getByRole("button", { name: "Previous note" }));
    expect(screen.getByTestId("live-board").getAttribute("data-reveal")).toBe("n3");
    fireEvent.click(screen.getByRole("button", { name: "All notes" }));
    expect(screen.getByRole("complementary", { name: "Notes" }).className).toContain("is-sheet");
  });

  it("Reply opens a composer inside the docked card and saves the reply on the note", async () => {
    const { port } = setup(1280);
    await openDock();
    fireEvent.click(within(card("n3")).getByRole("button", { name: "Reply" }));
    const box = within(card("n3")).getByRole("textbox", { name: "Reply to note 1" });
    expect(card("n3").className).toContain("is-sel");
    fireEvent.change(box, { target: { value: "keep plain scroll" } });
    await act(async () => {
      fireEvent.click(within(card("n3")).getByRole("button", { name: "Save reply" }));
    });
    expect(port.append).toHaveBeenCalledWith("n3", { kind: "note", body: "keep plain scroll" });
    await waitFor(() => expect(within(card("n3")).queryByRole("textbox")).toBeNull());
  });

  it("a quick step to the next note cancels the last note's pending centring passes", async () => {
    live.pins = { [thirdRevision]: ["n3", "n4"] };
    geometry.pins = { n3: { left: 50, top: 300 }, n4: { left: 300, top: 300 } };
    setup(390);
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(5000);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(5000);
    await openDock();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(card("n3"));
      // Every horizontal centring pass on the board's scroller, as the distance it moved.
      const moves: number[] = [];
      const scroller = document.querySelector<HTMLElement>(".mock-scroller")!;
      let left = 0;
      Object.defineProperty(scroller, "scrollLeft", { configurable: true, get: () => left, set: (v: number) => {
        moves.push(Math.round(v - left));
        left = v;
      } });
      // The stage's free centre is x 195: note 3's pin centre (62) moves the board -133, note 4's (312) +117.
      act(() => vi.advanceTimersByTime(200));
      expect(moves).toEqual([-133]);
      moves.length = 0;
      fireEvent.click(within(screen.getByRole("region", { name: "Note" })).getByRole("button", { name: "Next note" }));
      expect(screen.getByTestId("live-board").getAttribute("data-reveal")).toBe("n4");
      act(() => vi.advanceTimersByTime(1200));
      expect(moves).toEqual([117, 117, 117]);
    } finally {
      vi.useRealTimers();
    }
  });
});
