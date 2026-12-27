// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesignRunView } from "./DesignRunView";
import { sampleRun } from "./designRunTestRun";
import { readMoves, saveMoves } from "./flowMoves";

vi.mock("../useMockupOwner", () => ({ useMockupRecipients: () => ({ project: null, standalone: false, delivery: null }) }));
vi.mock("../MockupReviewHost", () => ({ MockupReviewHost: (props: { path: string }) => <div data-testid="live-board" data-path={props.path} /> }));
vi.mock("@/runtime", async (importOriginal) => ({ ...await importOriginal<typeof import("@/runtime")>(), useLensRuntimeOptional: () => null }));
vi.mock("../MobileMockupFrame", () => ({ MobileMockupFrame: () => null }));
vi.mock("./boardPreviews", () => ({
  BoardPreviewRenderer: () => null, previewKey: (path: string) => path, useBoardPreview: () => ({ src: null, failed: false }),
}));

const open = () => render(<DesignRunView run={sampleRun} root="/w" manifestPath="/w/design-run.json" target={null}
  lastSelection={null} onSelectionChange={() => undefined} mode="canvas" onModeChange={() => undefined} />);
const left = (revision: string) => parseFloat(document.querySelector<HTMLElement>(`.dr-tile[data-r="${revision}"]`)!.style.left);
const drag = (lane: string, by: number) => {
  const name = document.querySelector<HTMLElement>(`[data-lane="${lane}"]`)!;
  fireEvent.pointerDown(name, { clientX: 100, clientY: 100, pointerId: 1, button: 0, pointerType: "mouse" });
  fireEvent.pointerMove(name, { clientX: 100 + by, clientY: 100, pointerId: 1, buttons: 1 });
  fireEvent.pointerUp(name, { pointerId: 1 });
};

beforeEach(() => {
  localStorage.clear();
  if (!globalThis.CSS?.escape) vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("moves a direction by its name, steps back and forth, and finds it there again", () => {
  open();
  const lane = sampleRun.revisions.find((r) => r.id === "c1")!.direction;
  const [c1, a1] = [left("c1"), left("a1")];
  expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(true);
  drag(lane, 60);
  expect(left("c1")).toBeCloseTo(c1 + 60, 3);
  expect(left("a1")).toBeCloseTo(a1, 3);
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(left("c1")).toBeCloseTo(c1, 3);
  fireEvent.click(screen.getByRole("button", { name: "Redo" }));
  expect(left("c1")).toBeCloseTo(c1 + 60, 3);
  cleanup();
  open();
  expect(left("c1")).toBeCloseTo(c1 + 60, 3);
  fireEvent.doubleClick(document.querySelector(`[data-lane="${lane}"]`)!);
  expect(left("c1")).toBeCloseTo(c1, 3);
  expect(readMoves(sampleRun.id)).toEqual({});
});

it("keeps the last move even when it was not drawn before letting go", () => {
  open();
  const lane = sampleRun.revisions.find((r) => r.id === "c1")!.direction;
  const c1 = left("c1");
  const name = document.querySelector<HTMLElement>(`[data-lane="${lane}"]`)!;
  fireEvent.pointerDown(name, { clientX: 100, clientY: 100, pointerId: 1, button: 0, pointerType: "mouse" });
  act(() => {
    fireEvent.pointerMove(name, { clientX: 130, clientY: 100, pointerId: 1, buttons: 1 });
    fireEvent.pointerMove(name, { clientX: 180, clientY: 100, pointerId: 1, buttons: 1 });
    fireEvent.pointerUp(name, { pointerId: 1 });
  });
  expect(left("c1")).toBeCloseTo(c1 + 80, 3);
  cleanup();
  open();
  expect(left("c1")).toBeCloseTo(c1 + 80, 3);
});

it("ends a drag let go outside the stage, and puts back one that was cancelled", () => {
  open();
  const lane = sampleRun.revisions.find((r) => r.id === "c1")!.direction;
  const c1 = left("c1");
  const name = () => document.querySelector<HTMLElement>(`[data-lane="${lane}"]`)!;
  const start = () => {
    fireEvent.pointerDown(name(), { clientX: 100, clientY: 100, pointerId: 1, button: 0, pointerType: "mouse" });
    fireEvent.pointerMove(name(), { clientX: 140, clientY: 100, pointerId: 1, buttons: 1 });
  };
  start();
  fireEvent.pointerCancel(name(), { pointerId: 1 });
  expect(left("c1")).toBeCloseTo(c1, 3);
  expect(readMoves(sampleRun.id)).toEqual({});
  start();
  fireEvent.pointerMove(name(), { clientX: 300, clientY: 100, pointerId: 1, buttons: 0 });
  fireEvent.pointerMove(name(), { clientX: 400, clientY: 100, pointerId: 1, buttons: 0 });
  expect(left("c1")).toBeCloseTo(c1 + 40, 3);
  expect(Object.keys(readMoves(sampleRun.id))).toEqual([lane]);
});

it("leaves the directions alone when Undo is pressed while editing", () => {
  open();
  const lane = sampleRun.revisions.find((r) => r.id === "c1")!.direction;
  drag(lane, 60);
  const moved = readMoves(sampleRun.id);
  expect(Object.keys(moved)).toEqual([lane]);
  const undo = () => screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement;
  expect(undo().disabled).toBe(false);
  fireEvent.click(document.querySelector<HTMLElement>('.dr-dock [data-act="edit"]')!);
  expect(undo().disabled).toBe(true);
  fireEvent.click(undo());
  expect(readMoves(sampleRun.id)).toEqual(moved);
});

it("compares with a second version by Shift+click, the earlier one first", () => {
  open();
  const tile = (revision: string) => document.querySelector<HTMLElement>(`.dr-tile[data-r="${revision}"]`)!;
  fireEvent.click(tile("c3"));
  fireEvent.click(tile("a1"), { shiftKey: true });
  expect((document.querySelector("[data-pick=left]") as HTMLSelectElement).value).toBe("a1");
  expect((document.querySelector("[data-pick=right]") as HTMLSelectElement).value).toBe("c3");
});

it("ignores saved places it cannot read", () => {
  for (const value of ["{", "[]", "3", '{"a":{"x":"1","y":2},"b":null}']) {
    localStorage.setItem("lens.mockups.flow.r", value);
    expect(readMoves("r")).toEqual({});
  }
  localStorage.setItem("lens.mockups.flow.r", '{"a":{"x":1e300,"y":-1e300}}');
  expect(readMoves("r")).toEqual({ a: { x: 50_000, y: -50_000 } });
  saveMoves("r", { a: { x: 1, y: 2 } });
  expect(readMoves("r")).toEqual({ a: { x: 1, y: 2 } });
});
