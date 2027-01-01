// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ColumnMotion } from "./ColumnMotion";
import { useSideSheet } from "./useSideSheet";

type Move = { name: string; from: string; to: string; onfinish?: () => void; cancel: () => void };
let moves: Move[] = [];

function stand(reduced = false) {
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    const move: Move = { name: this.className, from: String(frames[0].translate), to: String(frames.at(-1)!.translate), cancel: vi.fn() };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  Element.prototype.getClientRects = function () { return (this.getBoundingClientRect().width ? [this.getBoundingClientRect()] : []) as unknown as DOMRectList; };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const { left = "0", width = "20" } = (this as HTMLElement).dataset;
    return new DOMRect(Number(left), 0, Number(width), 20);
  });
}
beforeEach(() => { moves = []; });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
  Reflect.deleteProperty(Element.prototype, "getClientRects");
});

function Page({ open }: { open: boolean }) {
  const within = useRef<HTMLDivElement>(null);
  return (
    <div ref={within} data-width={1000}>
      <main data-width={open ? 700 : 1000}><div style={{ display: "contents" }} data-width={0}><p className="text" data-left={open ? 150 : 300} data-width={400}>Words</p></div></main>
      {open ? <aside className="column" data-left={700} data-width={300}>Comments</aside> : null}
      <ColumnMotion within={within} column=".column" open={open} />
    </div>
  );
}
const move = (name: string) => moves.find((one) => one.name === name);

it("the column comes from the edge of its page and the words glide from where they stood", () => {
  stand();
  const { rerender } = render(<Page open={false} />);
  rerender(<Page open />);
  expect(move("column")).toMatchObject({ from: "300px 0px", to: "0px 0px" });
  expect(move("text")).toMatchObject({ from: "150px 0px", to: "0px 0px" });
});

it("a closed column is shown until it has left, and nobody can press it", () => {
  stand();
  const { rerender } = render(<Page open />);
  rerender(<Page open={false} />);
  const column = screen.getByText("Comments");
  expect(column.inert).toBe(true);
  expect(move("column")).toMatchObject({ from: "0px 0px", to: "300px 0px" });
  act(() => move("column")!.onfinish!());
  expect(screen.queryByText("Comments")).toBeNull();
});

it("opened again while it leaves, there is one column", () => {
  stand();
  const { rerender } = render(<Page open />);
  rerender(<Page open={false} />);
  rerender(<Page open />);
  expect(screen.getAllByText("Comments")).toHaveLength(1);
});

it("less motion: at once", () => {
  stand(true);
  const { rerender } = render(<Page open />);
  rerender(<Page open={false} />);
  expect(screen.queryByText("Comments")).toBeNull();
  expect(moves).toEqual([]);
});

it("a page that scrolls keeps its place, and a message is not cut off on its way", () => {
  stand();
  function Chat({ open }: { open: boolean }) {
    const within = useRef<HTMLDivElement>(null);
    return (
      <div ref={within} data-width={1000}>
        <main data-width={open ? 700 : 1000} style={{ overflowX: "hidden", overflowY: "auto" }}>
          <div className="message" data-width={open ? 700 : 1000} style={{ contain: "layout paint" }}><p className="text" data-left={open ? 150 : 300} data-width={400}>Words</p></div>
        </main>
        {open ? <aside className="column" data-left={700} data-width={300}>Comments</aside> : null}
        <ColumnMotion within={within} column=".column" open={open} />
      </div>
    );
  }
  const { rerender, container } = render(<Chat open={false} />);
  rerender(<Chat open />);
  const [page, message] = ["main", ".message"].map((name) => container.querySelector<HTMLElement>(name)!);
  expect(page.style.overflowY).toBe("auto");
  expect(message.style.contain).toBe("layout style");
  act(() => move("column")!.onfinish!());
  expect(message.style.contain).toBe("layout paint");
});

function Sheets({ open, page = true }: { open: boolean; page?: boolean }) {
  const sheet = useSideSheet();
  return page ? <div data-width={1000}><h1>Machines</h1>{open ? <aside ref={sheet} className="sheet" data-left={600} data-width={400}>Details</aside> : null}</div> : null;
}

it("a sheet slides in, and leaves as a picture of itself", async () => {
  stand();
  const parent = vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(function (this: HTMLElement) { return this.parentElement; });
  const { rerender } = render(<Sheets open />);
  expect(move("sheet")).toMatchObject({ from: "400px 0", to: "0 0" });
  moves = [];
  await act(async () => rerender(<Sheets open={false} />));
  expect(move("sheet")).toMatchObject({ from: "0 0", to: "400px 0" });
  act(() => move("sheet")!.onfinish!());
  expect(screen.queryByText("Details")).toBeNull();
  parent.mockRestore();
});

it("a sheet that is opened again on its way out turns round where it is, and is there once", async () => {
  stand();
  const parent = vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(function (this: HTMLElement) { return this.parentElement; });
  const { rerender } = render(<Sheets open />);
  await act(async () => rerender(<Sheets open={false} />));
  document.querySelector<HTMLElement>("[inert] .sheet, [aria-hidden] .sheet")!.dataset.left = "750";
  moves = [];
  await act(async () => rerender(<Sheets open />));
  expect(screen.getAllByText("Details")).toHaveLength(1);
  expect(move("sheet")).toMatchObject({ from: "150px 0", to: "0 0" });
  parent.mockRestore();
});

it("it also leaves when its veil goes with it", async () => {
  stand();
  const parent = vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(function (this: HTMLElement) { return this.parentElement; });
  function Veiled({ open }: { open: boolean }) {
    const sheet = useSideSheet();
    return <div data-width={1000}>{open ? <div className="veil" data-width={1000}><aside ref={sheet} className="sheet" data-left={600} data-width={400}>Details</aside></div> : null}</div>;
  }
  const { rerender } = render(<Veiled open />);
  moves = [];
  await act(async () => rerender(<Veiled open={false} />));
  expect(move("sheet")).toMatchObject({ from: "0 0", to: "400px 0" });
  parent.mockRestore();
});

it("a sheet whose whole page goes leaves nothing behind", async () => {
  stand();
  const parent = vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(function (this: HTMLElement) { return this.parentElement; });
  const { rerender } = render(<Sheets open />);
  await act(async () => rerender(<Sheets open page={false} />));
  expect(screen.queryByText("Details")).toBeNull();
  parent.mockRestore();
});
