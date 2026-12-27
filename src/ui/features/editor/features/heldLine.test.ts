// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { heldLineFeature } from "./heldLine";

let width = 340;
let resized: (() => void)[] = [];
let view: EditorView;
let targets: number[];

beforeEach(() => {
  vi.useFakeTimers();
  width = 340;
  resized = [];
  targets = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly tell: () => void) {}
    observe(target: Element) { if (target.classList.contains("cm-scroller")) resized.push(this.tell); }
    unobserve() {}
    disconnect() {}
  });
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: Array.from({ length: 40 }, (_, line) => `line ${line}`).join("\n"),
      extensions: [heldLineFeature, EditorView.updateListener.of((update) => {
        for (const transaction of update.transactions) for (const effect of transaction.effects) {
          const target = effect.value as { range?: { head: number }; y?: string } | null;
          if (target?.y === "start" && target.range) targets.push(target.range.head);
        }
      })],
    }),
  });
  vi.spyOn(view.scrollDOM, "clientWidth", "get").mockImplementation(() => width);
  for (const tell of resized) tell();
  view.posAtCoords = (() => 100) as typeof view.posAtCoords;
  view.coordsAtPos = () => ({ left: 0, right: 1, top: -6, bottom: 12 });
});
afterEach(() => {
  view.destroy();
  delete document.documentElement.dataset.lensPhone;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const scrollTo = (top: number) => {
  view.scrollDOM.scrollTop = top;
  view.scrollDOM.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(100);
};
const resize = (next: number) => {
  width = next;
  for (const tell of resized) tell();
};

it("scrolls to the text that was at the top when the width changes, and follows edits above it", () => {
  scrollTo(400);
  resize(900);
  expect(targets).toEqual([100]);
  view.dispatch({ changes: { from: 0, insert: "new " } });
  resize(340);
  expect(targets).toEqual([100, 104]);
  resize(340);
  expect(targets).toHaveLength(2);
});

it("leaves the beginning, and a phone, alone", () => {
  scrollTo(0);
  resize(900);
  scrollTo(400);
  document.documentElement.dataset.lensPhone = "true";
  resize(340);
  expect(targets).toEqual([]);
});
