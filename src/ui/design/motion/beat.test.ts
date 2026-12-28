// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearPanelDrags, setPanelDragActive } from "@/ui/workbench/routing/panelDragSignals";
import { startBeat } from "./beat";

const beat = () => document.documentElement.dataset.beat ?? "";
let stop = () => {};
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  stop();
  clearPanelDrags();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("goes down and up again with a few steps for the whole window", () => {
  stop = startBeat();
  const seen = [beat()];
  for (const ms of [600, 260, 600, 260]) {
    vi.advanceTimersByTime(ms);
    seen.push(beat());
  }
  expect(seen).toEqual(["", "mid", "low", "mid", ""]);
});

it("rests while nobody sees the window and while an edge is dragged", () => {
  stop = startBeat();
  setPanelDragActive(true, "vertical");
  vi.advanceTimersByTime(3000);
  expect(beat()).toBe("");
  clearPanelDrags();
  vi.advanceTimersByTime(600);
  expect(beat()).toBe("mid");
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(beat()).toBe("");
  vi.advanceTimersByTime(5000);
  expect(vi.getTimerCount()).toBe(0);
});

it("nothing that shows work for minutes pulses by itself", () => {
  const files = ["src", "plugins"].flatMap((root) => readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".css") && !name.includes("node_modules")).map((name) => join(root, name)));
  // A spinner turns for a moment while something loads; a pulse stays for as long as an agent works.
  const found = files.flatMap((file) => [...readFileSync(file, "utf8").matchAll(/animation:[^;}]*\binfinite\b[^;}]*/g)]
    .map(([text]) => text).filter((text) => /pulse|beat|breathe/.test(text) && !/skel|eye|camera|render-pulse|nx-(?:hp|ns|jb)-/.test(text)).map((text) => `${file}: ${text}`));
  expect(found).toEqual([]);
});
