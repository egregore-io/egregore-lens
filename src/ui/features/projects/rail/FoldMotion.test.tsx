// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useRef, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getRailShellState, resetRailShellForTests, setRailShellMode, useRailShell } from "@/stores/workbench/railShell";
import { followEdge } from "@/ui/workbench/layout/edgeMoves";
import { FoldMotion } from "./FoldMotion";

type Move = { name: string; frames: Keyframe[]; timing: KeyframeAnimationOptions; reverse: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn>; pause: () => void; play: () => void; onfinish?: () => void };
let moves: Move[] = [];

function setUp(reduced = false) {
  Element.prototype.animate = function (this: Element, frames: Keyframe[], timing: KeyframeAnimationOptions) {
    const move: Move = { name: this.hasAttribute("data-plate-picture") ? "picture" : this.className, frames, timing, reverse: vi.fn(), cancel: vi.fn(), pause: vi.fn(), play: vi.fn() };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  Element.prototype.getClientRects = function () { return [this.getBoundingClientRect()] as unknown as DOMRectList; };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const { left = "0", top = "0", width = "20" } = (this as HTMLElement).dataset;
    return new DOMRect(Number(left), Number(top), Number(width), 20);
  });
}

beforeEach(() => { moves = []; vi.useFakeTimers(); resetRailShellForTests({ mode: "expanded" }); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
  Reflect.deleteProperty(Element.prototype, "getClientRects");
});

function Lens({ side }: { side?: ReactNode }) {
  const folded = useRailShell().mode === "spine";
  const rail = useRef<HTMLElement | null>(null);
  return (
    <div className="lens-tiled-root">
      <div className="lens-tiled-rail" data-width={folded ? 56 : 256}>
        <aside ref={rail}>
          <div><span className="lens-rail-key" data-top={folded ? 40 : 70} /><b className="word" /></div>
          <FoldMotion folded={folded} rail={rail} />
        </aside>
      </div>
      <div className="lens-tiled-main" data-left={folded ? 62 : 262} data-width={folded ? 938 : 738}>
        <div className="page" data-left={folded ? 62 : 262} data-width={folded ? 938 : 738}><p className="column" data-left={folded ? 331 : 431} data-width={400} /></div>
      </div>
      {side}
    </div>
  );
}
const names = () => moves.map(({ name }) => name);
const move = (name: string) => moves.find((one) => one.name === name)!;

it("the words go first, then the edges, and the new words come last", () => {
  setUp();
  const { container } = render(<Lens />);
  act(() => setRailShellMode("spine"));
  expect(names()).toEqual(["word"]);
  expect(getRailShellState().mode).toBe("expanded");
  moves = [];
  act(() => { vi.advanceTimersByTime(80); });
  expect(getRailShellState().mode).toBe("spine");
  const [rail, page] = moves.filter(({ name }) => name === "picture").map(({ frames }) => frames);
  expect(rail.map(({ width }) => width)).toEqual(["256px", "56px"]);
  expect(page.map(({ left }) => left)).toEqual(["262px", "62px"]);
  // The page's plate goes with its edge, and what it holds stays.
  expect(move("lens-tiled-main").frames[0].translate).toBe("200px 0px");
  expect(move("page").frames[0].translate).toBe("-200px 0px");
  expect(move("lens-rail-key").frames[0].translate).toBe("0px 30px");
  // The column keeps its width, so it goes along whole, from where it stood.
  expect(move("column").frames[0].translate).toBe("100px 0px");
  expect(move("word").timing).toMatchObject({ delay: 200, duration: 90, fill: "backwards" });
  act(() => move("picture").onfinish!());
  expect(container.querySelector("[data-plate-picture], [data-plate-moves]")).toBeNull();
});

it("the tabs of the side go with its edge, and their tools stay at the end", () => {
  setUp();
  function Beside() {
    const folded = useRailShell().mode === "spine";
    return (
      <>
        <Lens side={<div className="lens-tiled-side" data-left={folded ? 700 : 760} data-width={folded ? 300 : 240} />} />
        <div className="lens-header-side-slot"><div className="lens-header-side-tab-area"><i className="lens-header-rail-seat" /></div></div>
      </>
    );
  }
  render(<Beside />);
  act(() => setRailShellMode("spine"));
  act(() => { vi.advanceTimersByTime(80); });
  expect(move("lens-header-side-tab-area")).toMatchObject({ frames: [{ translate: "60px 0px" }, { translate: "0px 0px" }], timing: { duration: 200 } });
  expect(move("lens-header-rail-seat").frames[0].translate).toBe("-60px 0px");
});

it("the bar is drawn along with the edge, and not after it", () => {
  setUp();
  const drawn = vi.fn();
  const forget = followEdge("draw", drawn);
  render(<Lens />);
  act(() => setRailShellMode("spine"));
  act(() => { vi.advanceTimersByTime(80); });
  act(() => { vi.advanceTimersByTime(100); });
  expect(drawn.mock.calls.length).toBeGreaterThan(3);
  act(() => move("picture").onfinish!());
  const all = drawn.mock.calls.length;
  act(() => { vi.advanceTimersByTime(100); });
  expect(drawn).toHaveBeenCalledTimes(all);
  forget();
});

it("pressed again while the words leave, they come back and nothing changes", () => {
  setUp();
  render(<Lens />);
  act(() => setRailShellMode("spine"));
  act(() => setRailShellMode("spine"));
  expect(moves[0].reverse).toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(500); });
  expect(getRailShellState().mode).toBe("expanded");
});

it("pressed again while the edge moves, it turns round at once", () => {
  setUp();
  render(<Lens />);
  act(() => setRailShellMode("spine"));
  act(() => { vi.advanceTimersByTime(80); });
  act(() => setRailShellMode("expanded"));
  expect(getRailShellState().mode).toBe("expanded");
});

it("less motion: at once", () => {
  setUp(true);
  render(<Lens />);
  act(() => setRailShellMode("spine"));
  expect(getRailShellState().mode).toBe("spine");
  expect(moves).toEqual([]);
});
