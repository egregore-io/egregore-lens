// @vitest-environment jsdom
// (Operator): "I just wish that I had scroll zooming". Canvas: the wheel and a pinch zoom around
// the cursor, Shift+wheel pans. Focus: the plain wheel scrolls, Ctrl+wheel (or a pinch) zooms.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesignRunView, type DesignRunViewProps } from "./DesignRunView";
import { sampleRun } from "./designRunTestRun";
import { clearPanelDrags, setPanelDragActive } from "@/ui/workbench/routing/panelDragSignals";

vi.mock("../MockupReviewHost", () => ({
  MockupReviewHost: (props: { path: string }) => <div data-testid="live-board" data-path={props.path}><textarea aria-label="Note text" /></div>,
}));
vi.mock("@/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/runtime")>(),
  useLensRuntimeOptional: () => null,
}));
vi.mock("../MobileMockupFrame", () => ({ MobileMockupFrame: () => null }));
vi.mock("./boardPreviews", () => ({
  BoardPreviewRenderer: () => null,
  previewKey: (path: string) => path,
  useBoardPreview: () => ({ src: null, failed: false }),
}));

function setup(overrides: Partial<DesignRunViewProps> = {}) {
  const props: DesignRunViewProps = {
    run: sampleRun, root: "/w/nexus-mockups", manifestPath: "/w/nexus-mockups/design-run.json", target: null,
    lastSelection: null, onSelectionChange: () => undefined, mode: "canvas", onModeChange: () => undefined, ...overrides,
  };
  const view = render(<DesignRunView {...props} />);
  const stage = view.container.querySelector<HTMLElement>(".dr-stage")!;
  return { ...view, stage };
}

/** Where a fraction of a tile is on the stage (the stage sits at 0,0). */
function tilePoint(container: HTMLElement, revision: string, fx: number, fy: number) {
  const board = container.querySelector<HTMLElement>(".dr-board")!;
  const [, dx, dy] = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(board.style.transform)!.map(Number) as [number, number, number];
  const tile = container.querySelector<HTMLElement>(`.dr-tile[data-r="${revision}"]`)!;
  return {
    x: parseFloat(board.style.left) + dx + parseFloat(tile.style.left) + fx * parseFloat(tile.style.width),
    y: parseFloat(board.style.top) + dy + parseFloat(tile.style.top) + fy * parseFloat(tile.style.height),
  };
}
const zoomText = () => screen.getByRole("button", { name: "Fit to pane" }).textContent;

beforeEach(() => {
  if (!globalThis.CSS?.escape) vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Canvas wheel", () => {
  it("zooms in and out around the cursor: the point under it stays put within 1 px", () => {
    const { container, stage } = setup();
    const at = tilePoint(container, "c2", 0.3, 0.7);
    const before = zoomText();
    fireEvent.wheel(stage, { deltaY: -120, clientX: at.x, clientY: at.y });
    expect(zoomText()).not.toBe(before);
    let now = tilePoint(container, "c2", 0.3, 0.7);
    expect(Math.abs(now.x - at.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(now.y - at.y)).toBeLessThanOrEqual(1);
    fireEvent.wheel(stage, { deltaY: 240, clientX: at.x, clientY: at.y });
    now = tilePoint(container, "c2", 0.3, 0.7);
    expect(Math.abs(now.x - at.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(now.y - at.y)).toBeLessThanOrEqual(1);
  });

  it("zooms on a trackpad pinch (a ctrlKey wheel) around the cursor", () => {
    const { container, stage } = setup();
    const at = tilePoint(container, "a1", 0.8, 0.2);
    const before = parseInt(zoomText() ?? "0", 10);
    for (let i = 0; i < 4; i++) fireEvent.wheel(stage, { deltaY: -8, ctrlKey: true, clientX: at.x, clientY: at.y });
    expect(parseInt(zoomText() ?? "0", 10)).toBeGreaterThan(before);
    const now = tilePoint(container, "a1", 0.8, 0.2);
    expect(Math.abs(now.x - at.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(now.y - at.y)).toBeLessThanOrEqual(1);
  });

  it("pans on Shift+wheel and on a sideways two-finger swipe, without zooming", () => {
    const { container, stage } = setup();
    const before = zoomText();
    const at = tilePoint(container, "c2", 0, 0);
    fireEvent.wheel(stage, { deltaY: 60, shiftKey: true, clientX: 10, clientY: 10 });
    let now = tilePoint(container, "c2", 0, 0);
    expect(now.x).toBeCloseTo(at.x - 60);
    expect(now.y).toBeCloseTo(at.y);
    fireEvent.wheel(stage, { deltaX: 40, deltaY: 5, clientX: 10, clientY: 10 });
    now = tilePoint(container, "c2", 0, 0);
    expect(now.x).toBeCloseTo(at.x - 100);
    expect(now.y).toBeCloseTo(at.y - 5);
    expect(zoomText()).toBe(before);
  });

  it("never zooms while a note's text box has focus", () => {
    const { stage } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    screen.getByRole("textbox", { name: "Note text" }).focus();
    const before = zoomText();
    fireEvent.wheel(stage, { deltaY: -120, clientX: 300, clientY: 300 });
    fireEvent.wheel(stage, { deltaY: -120, ctrlKey: true, clientX: 300, clientY: 300 });
    expect(zoomText()).toBe(before);
  });
});

describe("Focus wheel", () => {
  it("scrolls the page on a plain wheel and zooms on Ctrl+wheel", () => {
    const { stage } = setup();
    fireEvent.click(screen.getAllByRole("button", { name: "Focus C3" })[0]!);
    expect(screen.getByRole("button", { name: "Return to canvas" })).toBeTruthy();
    const board = screen.getByTestId("live-board");
    const before = zoomText();
    // A plain wheel is the page's own scroll: not taken, no zoom.
    expect(fireEvent.wheel(board, { deltaY: 120, clientX: 400, clientY: 300 })).toBe(true);
    expect(zoomText()).toBe(before);
    expect(fireEvent.wheel(board, { deltaY: -120, ctrlKey: true, clientX: 400, clientY: 300 })).toBe(false);
    expect(parseInt(zoomText() ?? "0", 10)).toBeGreaterThan(parseInt(before ?? "0", 10));
    expect(stage.classList.contains("is-map")).toBe(false);
  });
});

describe("An edge beside the canvas", () => {
  it("is dragged without the run being drawn anew, and the canvas fits once when it is let go", async () => {
    const sizes: (() => void)[] = [];
    vi.stubGlobal("ResizeObserver", class { constructor(run: () => void) { sizes.push(run); } observe() {} disconnect() {} });
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
    const { container } = setup();
    const drawn = () => container.querySelector(".dr-stage")!.outerHTML;
    const before = drawn();
    setPanelDragActive(true, "horizontal");
    for (const next of [1100, 900, 420]) {
      width.mockReturnValue(next);
      height.mockReturnValue(next / 2);
      act(() => sizes.forEach((run) => run()));
      expect(drawn()).toBe(before);
    }
    act(() => setPanelDragActive(false, "horizontal"));
    // The panes are told one after the other, a picture each.
    await waitFor(() => expect(drawn()).not.toBe(before));
    clearPanelDrags();
    vi.unstubAllGlobals();
  });
});
