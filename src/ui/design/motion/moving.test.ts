// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { clearMovements, isMovementActive } from "@/ui/workbench/routing/panelDragSignals";
import { afterFirstPicture, moving } from "./moving";

afterEach(() => {
  clearMovements();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const move = () => {
  let done = () => {};
  let stop = () => {};
  const finished = new Promise<void>((resolve, reject) => { done = resolve; stop = () => reject(new Error("cancelled")); });
  return { animation: { finished } as unknown as Animation, done, stop };
};

it("says that something moves until the last movement is over, also when one is cut short", async () => {
  const [one, other] = [move(), move()];
  moving(one.animation);
  moving(other.animation);
  one.stop();
  await Promise.resolve().then(() => {});
  expect(isMovementActive()).toBe(true);
  other.done();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(isMovementActive()).toBe(false);
});

it("holds nothing up where a movement cannot say that it is over", () => {
  moving({} as Animation);
  expect(isMovementActive()).toBe(false);
});

it("waits for the first picture, and never for one that does not come", () => {
  vi.useFakeTimers();
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  let hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  const run = vi.fn();
  const times = () => run.mock.calls.length;

  afterFirstPicture(run);
  frames.shift()!(0);
  expect(times()).toBe(0);
  frames.shift()!(16);
  expect(times()).toBe(1);

  afterFirstPicture(run);
  hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  expect(times()).toBe(2);
  afterFirstPicture(run);
  expect(times()).toBe(3);

  hidden = false;
  afterFirstPicture(run);
  vi.advanceTimersByTime(300);
  expect(times()).toBe(4);

  afterFirstPicture(run)();
  document.dispatchEvent(new Event("visibilitychange"));
  vi.advanceTimersByTime(300);
  expect(times()).toBe(4);
});
