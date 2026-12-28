// @vitest-environment node
import { expect, it, vi } from "vitest";
import { createDrawnPages } from "./drawnPages";

it("gives a page back as it is until something about it is new", () => {
  const pages = createDrawnPages();
  const make = vi.fn(() => ({ type: "page" }) as never);
  const surface = { id: "jobs" };
  const first = pages.draw("jobs", [surface, true, { title: "Jobs", size: 1 }], make);
  // The same words in an object that was made anew are nothing new.
  expect(pages.draw("jobs", [surface, true, { title: "Jobs", size: 1 }], make)).toBe(first);
  expect(pages.draw("jobs", [surface, false, { title: "Jobs", size: 1 }], make)).not.toBe(first);
  expect(pages.draw("jobs", [{ ...surface, params: {} }, false, { title: "Jobs", size: 1 }], make)).toBeTruthy();
  expect(make).toHaveBeenCalledTimes(3);
});

it("forgets what is closed", () => {
  const pages = createDrawnPages();
  const make = vi.fn(() => ({}) as never);
  pages.draw("jobs", [1], make);
  pages.keepOnly((id) => id !== "jobs");
  pages.draw("jobs", [1], make);
  expect(make).toHaveBeenCalledTimes(2);
});
