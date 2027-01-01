// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { followEdge, isDrawingHeld } from "./edgeMoves";
import { SHIFTS, shiftsMs } from "@/ui/design/motion/movement";
import { SideMotion } from "./SideMotion";
import { isMovementActive } from "@/ui/workbench/routing/panelDragSignals";

type Move = { element: Element; name: string; from: Keyframe; to: Keyframe; timing: KeyframeAnimationOptions; onfinish?: () => void; cancel: () => void; pause: () => void; play: () => void; effect: { getTiming(): KeyframeAnimationOptions } };
let moves: Move[] = [];

beforeEach(() => {
  moves = [];
  Element.prototype.animate = function (this: Element, frames: Keyframe[], timing: KeyframeAnimationOptions) {
    const move: Move = { element: this, name: this.className || "piece", from: frames[0], to: frames.at(-1)!, timing, cancel: vi.fn(), pause: vi.fn(), play: vi.fn(), effect: { getTiming: () => timing } };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const { left = "0", top = "0", width = "1000", height = "600" } = (this as HTMLElement).dataset;
    return new DOMRect(Number(left), Number(top), Number(width), Number(height));
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

type Shown = { side?: string | null; width?: number; foot?: boolean; page?: string; covered?: boolean; large?: boolean; behind?: boolean };
function Lens({ side = null, width = 300, foot = false, page = "chat", covered = false, large = false, behind = false }: Shown) {
  const root = useRef<HTMLDivElement>(null);
  const center = side ? 995 - width : 1000;
  return (
    <div ref={root}>
      <div className="lens-tiled-content">
        <div className="lens-tiled-content-row" data-height={foot ? 400 : 600}>
          <div className="lens-tiled-main" data-width={center}>
            <div className="lens-surface-frame-row" data-width={center} data-height={40}>
              <span className="tabs" data-width={200} data-height={40} /><span className="tools" data-left={center - 30} data-width={22} data-height={8} />
            </div>
            <p className="text" data-left={(center - 400) / 2} data-width={400} data-top={foot ? 300 : 500} data-height={20}>Words</p>
          </div>
          {behind ? <div className="lens-tiled-side" data-behind-maximized>Unseen</div> : null}
          {side ? <div className="lens-tiled-side" data-left={1000 - width} data-width={width}>
            <div className="pane" style={{ backgroundColor: side === "Brief" ? "red" : undefined }} data-in-place={large ? "large" : undefined} data-left={large ? 0 : 1000 - width} data-width={large ? 1000 : width}>
              <p className="own" data-left={large ? 300 : 1010 - width} data-width={200} data-height={20}>{side}</p>
            </div>
          </div> : null}
        </div>
        {foot ? <div className="lens-tiled-dock" data-top={405} data-height={195}>Logs</div> : null}
      </div>
      <SideMotion root={root} side={side} width={`${width}`} foot={foot ? "foot" : null} page={page} covered={covered} large={large} />
    </div>
  );
}
const move = (name: string) => name === "piece" ? moves.findLast((one) => one.name === name) : moves.find((one) => one.name === name);
/** Frames that come only when asked for; one that was called off never comes. */
function heldFrames() {
  const waiting = new Map<number, FrameRequestCallback>();
  let last = 0;
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => { waiting.set(++last, run); return last; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { waiting.delete(id); });
  return () => {
    const [next] = waiting;
    if (!next) return false;
    waiting.delete(next[0]);
    next[1](0);
    return true;
  };
}
async function change(from: Shown, to: Shown) {
  const view = render(<Lens {...from} />);
  await act(async () => view.rerender(<Lens {...to} />));
  return view;
}

it("the side comes from the right edge with its gap, and the words glide", async () => {
  await change({}, { side: "Files" });
  expect(move("lens-tiled-side")!.from.translate).toBe("305px 0px");
  expect(move("piece")!.from.translate).toBe("305px 0px");
  expect(move("text")!.from.translate).toBe("152.5px 0px");
});

it("beside a whole screen its own side comes and goes, not the one that lies unseen behind it", async () => {
  const moved: string[] = [], animate = Element.prototype.animate;
  Element.prototype.animate = function (...how) { if (this.matches(".lens-tiled-side")) moved.push(this.textContent!); return animate.apply(this, how); };
  const { rerender } = await change({ behind: true }, { behind: true, side: "Chat" });
  await act(async () => rerender(<Lens behind />));
  expect(moved).toEqual(["Chat", "Chat"]);
});

it("nothing starts beyond where the center reached", async () => {
  await change({}, { side: "Files", width: 700 });
  // Until the side covers it, the center is seen up to its old edge: the words start where they stood.
  expect(move("text")!.from.translate).toBe("352.5px 0px");
});

it("the bar draws where everything ends, not where it is on the way", async () => {
  const drawn = vi.fn();
  const forget = followEdge("draw", drawn);
  await change({}, { side: "Files" });
  expect(drawn).toHaveBeenCalledTimes(1);
  expect(isDrawingHeld()).toBe(true);
  await act(async () => move("piece")!.onfinish!());
  expect(isDrawingHeld()).toBe(false);
  expect(drawn).toHaveBeenCalledTimes(2);
  forget();
});

it("the closed side is shown until it has left", async () => {
  const { container } = await change({ side: "Files" }, {});
  expect(screen.getByText("Files").closest<HTMLElement>(".lens-tiled-side")!.inert).toBe(true);
  act(() => move("lens-tiled-side")!.onfinish!());
  expect(screen.queryByText("Files")).toBeNull();
  act(() => move("text")!.onfinish?.());
  expect(container.querySelectorAll("[aria-hidden]")).toHaveLength(0);
});

it("the closed side is not covered by the ground that leaves with it", async () => {
  const { container } = await change({ side: "Files" }, {});
  const row = [...container.querySelector(".lens-tiled-content-row")!.children];
  expect(row.findIndex((one) => one.matches("[aria-hidden]:not([class])"))).toBeLessThan(row.findIndex((one) => one.matches(".lens-tiled-side")));
});

it.each([["narrower", 400, 250, "-150px 0px"], ["wider", 250, 400, "150px 0px"]])("a %s page stands there at once and goes with its edge, calmly", async (_name, from, to, away) => {
  const { container } = await change({ side: "Files", width: from }, { side: "Brief", width: to });
  for (const name of ["piece", "lens-tiled-side"]) expect(move(name)).toMatchObject({ from: { translate: away }, timing: { easing: SHIFTS, duration: shiftsMs(150) } });
  expect(screen.queryByText("Files")).toBeNull();
  await act(async () => move("piece")!.onfinish!());
  expect(container.querySelectorAll("[aria-hidden]")).toHaveLength(0);
  expect(isDrawingHeld()).toBe(false);
});

it("another width sets out when its first picture has been seen, and one that is overtaken never does", async () => {
  const nextFrame = heldFrames();
  const view = await change({ side: "Files", width: 400 }, { side: "Brief", width: 250 });
  const first = [...moves];
  for (const one of first) expect(one.pause).toHaveBeenCalledTimes(1);
  nextFrame();
  await act(async () => view.rerender(<Lens side="Files" width={400} />));
  for (const one of first) expect(one.cancel).toHaveBeenCalledTimes(1);
  while (nextFrame());
  for (const one of first) expect(one.play).not.toHaveBeenCalled();
  expect(moves.at(-1)!.play).toHaveBeenCalledTimes(1);
});

it("a movement that waits ends with its page, also when the next one has the same width", async () => {
  const nextFrame = heldFrames();
  const view = await change({ side: "Files", width: 400 }, { side: "Brief", width: 250 });
  nextFrame();
  const waits = moves.length;
  await act(async () => view.rerender(<Lens side="Browser" width={250} />));
  expect(moves[0]!.cancel).toHaveBeenCalledTimes(1);
  while (nextFrame());
  expect(moves[0]!.play).not.toHaveBeenCalled();
  expect(moves).toHaveLength(waits);
});

it("another tab of the same width does not move anything", async () => {
  await change({ side: "Files" }, { side: "Browser" });
  expect(moves).toEqual([]);
});

it("the ground a narrower side leaves behind stands still, also where the window does not end beside it", async () => {
  const view = render(<Lens side="Files" width={500} />);
  await act(async () => { view.rerender(<Lens side="Brief" width={300} />); });
  const left = [...view.container.querySelectorAll<HTMLElement>("div:not(.pane)")].find((one) => /red|255, 0, 0/.test(one.style.background))!;
  expect([left.style.left, left.style.width]).toEqual(["800px", "200px"]);
  const way = (element: Element | null) => parseFloat(String(moves.find((one) => one.element === element)?.from.translate));
  expect(way(left.parentElement!.parentElement)).toBe(-200);
  expect(way(left.parentElement)).toBe(200);
});

it("the drawer comes from below and the words rise", async () => {
  await change({}, { foot: true });
  expect(move("lens-tiled-dock")!.from.translate).toBe("0px 200px");
  expect(move("text")!.from.translate).toBe("0px 200px");
});

it.each([
  ["another page with another width", { side: "Files", width: 400 }, { side: "Brief", width: 250, page: "board" }],
  ["one large pane", {}, { side: "Files", covered: true }],
])("%s: at once", async (_name, from, to) => {
  await change(from, to);
  expect(moves).toEqual([]);
});

it("overtaken by another change before it began, it touches nothing that is still in use", async () => {
  function Changing({ foot = null, narrow }: { foot?: string | null; narrow: boolean }) {
    const root = useRef<HTMLDivElement>(null);
    return (
      <div ref={root}>
        <div className="lens-tiled-content"><div className="lens-tiled-content-row" data-height={600}>
          <div className="lens-tiled-main" data-width={695}><p className="text" data-left={100} data-width={200}>Words</p></div>
          <div className="lens-tiled-side" data-narrow-overlay={narrow || undefined} data-left={700} data-width={300}>Files</div>
        </div></div>
        <SideMotion root={root} side={narrow ? null : "Files"} width="300" foot={foot} page="chat" covered={narrow} />
      </div>
    );
  }
  const view = render(<Changing narrow={false} />);
  const live = view.container.querySelector<HTMLElement>(".lens-tiled-side")!;
  await act(async () => {
    flushSync(() => view.rerender(<Changing foot="Logs" narrow={false} />));
    flushSync(() => view.rerender(<Changing foot="Logs" narrow />));
  });
  expect(moves).toEqual([]);
  expect(live.isConnected).toBe(true);
  expect(live.inert).not.toBe(true);
  expect(live.dataset.leaves).toBeUndefined();
  expect(isDrawingHeld()).toBe(false);
});

it("with reduced motion nothing moves, and what is heavy waits for the first picture", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const nextFrame = heldFrames();
  await change({}, { side: "Files" });
  expect(moves).toEqual([]);
  nextFrame();
  expect(isMovementActive()).toBe(true);
  nextFrame();
  expect(isMovementActive()).toBe(false);
});
