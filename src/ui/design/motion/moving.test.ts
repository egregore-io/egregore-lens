// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { clearMovements, isMovementActive } from "@/ui/workbench/routing/panelDragSignals";
import { moving } from "./moving";

afterEach(() => clearMovements());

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
