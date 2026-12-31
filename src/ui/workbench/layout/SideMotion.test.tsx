// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { followEdge, isDrawingHeld } from "./edgeMoves";
import { SideMotion } from "./SideMotion";
import { isMovementActive } from "@/ui/workbench/routing/panelDragSignals";

type Move = { name: string; from: Keyframe; to: Keyframe; timing: KeyframeAnimationOptions; onfinish?: () => void; cancel: () => void; effect: { getTiming(): KeyframeAnimationOptions } };
let moves: Move[] = [];

beforeEach(() => {
  moves = [];
  Element.prototype.animate = function (this: Element, frames: Keyframe[], timing: KeyframeAnimationOptions) {
    const move: Move = { name: this.className || "piece", from: frames[0], to: frames.at(-1)!, timing, cancel: vi.fn(), effect: { getTiming: () => timing } };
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

type Shown = { side?: string | null; width?: number; foot?: boolean; page?: string; covered?: boolean; large?: boolean };
function Lens({ side = null, width = 300, foot = false, page = "chat", covered = false, large = false }: Shown) {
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

it("another width: the new page stands there at once and goes with the edge", async () => {
  await change({ side: "Files", width: 400 }, { side: "Brief", width: 250 });
  for (const name of ["piece", "lens-tiled-side"]) {
    expect(move(name)).toMatchObject({ from: { translate: "-150px 0px" }, timing: { duration: 180 } });
  }
  expect(screen.queryByText("Files")).toBeNull();
  expect(moves.some(({ from, to }) => "opacity" in from || "opacity" in to)).toBe(false);
});

it("a narrower page reaches to the edge of the window with its own ground until it has arrived", async () => {
  const { container } = await change({ side: "Files", width: 400 }, { side: "Brief", width: 250 });
  const more = [...container.querySelectorAll<HTMLElement>(".lens-tiled-content-row > [aria-hidden] div")].find((one) => one.style.background === "rgb(255, 0, 0)")!;
  // The moving ground begins at the edge of the center, at 745; the page ends at 1000.
  expect(more.style).toMatchObject({ left: "255px", width: "150px" });
});

it("the stage behind a moving side stands still", async () => {
  await change({ side: "Files", width: 400 }, { side: "Brief", width: 250 });
  // The piece comes from the left, and what is drawn on it goes the other way by as much.
  expect(moves.filter(({ name }) => name === "piece").map(({ from, to }) => [from.translate, to.translate])).toEqual(
    expect.arrayContaining([["-150px 0px", "0px 0px"], ["150px 0px", "0px 0px"]]));
});

it("the tools of the center stay beside the edge, the tabs where they are", async () => {
  await change({ side: "Files", width: 250 }, { side: "Brief", width: 400 });
  expect(move("tools")).toMatchObject({ from: { translate: "150px 0px" }, timing: { duration: 180 } });
  expect(move("tabs")).toBeUndefined();
});

it("a pane that takes the whole center: its edge goes there and its words set out from where they stood", async () => {
  const { container } = await change({ side: "Files" }, { side: "Files", large: true });
  const content = container.querySelector<HTMLElement>(".lens-tiled-content")!;
  expect(move("piece")!.from.translate).toBe("700px 0px");
  expect(move("own")!.from.translate).toBe("410px 0px");
  // The center is seen until it is covered.
  expect(content.dataset.sideMotion).toBe("growing");
  await act(async () => move("piece")!.onfinish!());
  expect(content.dataset.sideMotion).toBeUndefined();
});

it("the pane gives the center back: it is small at once and goes with its edge", async () => {
  await change({ side: "Files", large: true }, { side: "Files" });
  for (const name of ["piece", "lens-tiled-side"]) expect(move(name)!.from.translate).toBe("-700px 0px");
});

it("another tab of the same width does not move anything", async () => {
  await change({ side: "Files" }, { side: "Browser" });
  expect(moves).toEqual([]);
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
  function Changing({ side, width, narrow }: { side: string; width: number; narrow: boolean }) {
    const root = useRef<HTMLDivElement>(null);
    return (
      <div ref={root}>
        <div className="lens-tiled-content"><div className="lens-tiled-content-row" data-height={600}>
          <div className="lens-tiled-main" data-width={995 - width}><p className="text" data-left={100} data-width={200}>Words</p></div>
          <div className="lens-tiled-side" data-narrow-overlay={narrow || undefined} data-left={1000 - width} data-width={width}>{side}</div>
        </div></div>
        <SideMotion root={root} side={narrow ? null : side} width={`${width}`} foot={null} page="chat" covered={narrow} />
      </div>
    );
  }
  const view = render(<Changing side="Files" width={300} narrow={false} />);
  const live = view.container.querySelector<HTMLElement>(".lens-tiled-side")!;
  await act(async () => {
    flushSync(() => view.rerender(<Changing side="Brief" width={200} narrow={false} />));
    flushSync(() => view.rerender(<Changing side="Brief" width={200} narrow />));
  });
  expect(moves).toEqual([]);
  expect(live.isConnected).toBe(true);
  expect(live.inert).not.toBe(true);
  expect(live.dataset.leaves).toBeUndefined();
  expect(isDrawingHeld()).toBe(false);
});

it("with reduced motion nothing moves, and what is heavy waits for the first picture", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  await change({}, { side: "Files" });
  expect(moves).toEqual([]);
  frames.shift()!(0);
  expect(isMovementActive()).toBe(true);
  frames.shift()!(16);
  expect(isMovementActive()).toBe(false);
});
