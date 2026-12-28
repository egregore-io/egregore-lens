import { describe, expect, it } from "vitest";
import { barLines, lineStrength, paneOutline } from "./sharedBarShape";

const pane = { x: 0, y: 36, w: 600, h: 500 };
const inside = { left: false, right: false };

describe("the outline of a pane and its open tab", () => {
  it("is one closed line, never pieces", () => {
    const path = paneOutline(pane, { x: 140, y: 0, w: 120, h: 36 }, inside);
    expect(path.match(/M/g)).toHaveLength(1);
    expect(path.endsWith("Z")).toBe(true);
  });
  it("lets a tab at the start stand on the side of the pane", () => {
    const path = paneOutline(pane, { x: 4, y: 0, w: 120, h: 36 }, inside);
    expect(path).not.toContain("Q0 36");
    expect(path).toContain("Q0 0");
  });
  it("has a straight foot", () => {
    const path = paneOutline(pane, null, inside);
    expect(path).toContain("L600 536");
    expect(path).toContain("L0 536");
  });
  it("is straight at the top where the window ends", () => {
    expect(paneOutline(pane, null, { left: false, right: true })).toContain("L600 36");
    expect(paneOutline(pane, null, inside)).toContain("Q600 36");
  });
  it("never lets a tab stand out over the end of its pane", () => {
    expect(paneOutline(pane, { x: 500, y: 0, w: 300, h: 36 }, inside)).not.toMatch(/800/);
  });
});

describe("the lines in the bar", () => {
  it("run past both ends, so none ends in the open", () => {
    for (const { d } of barLines(1200, 40)) {
      expect(d.startsWith("M-8 ")).toBe(true);
      expect(Number(/L(\d+) [\d.]+$/.exec(d)![1])).toBeGreaterThanOrEqual(1200);
    }
  });
  it("have a strength at each place once, however wide the bar is", () => {
    for (const width of [300, 1000, 2327]) {
      const places = lineStrength(width, []).map(({ at }) => at);
      expect(new Set(places).size).toBe(places.length);
    }
  });
  it("are quiet under a name and full away from it", () => {
    const at = lineStrength(1000, [{ from: 100, to: 200 }]);
    expect(at.find((stop) => stop.at === 0.15)!.strength).toBe(0.22);
    expect(at.find((stop) => stop.at === 0.5)!.strength).toBe(1);
  });
});
