import { describe, expect, it } from "vitest";
import { flowColumns, flowLayout, flowZoomCamera, lineage } from "./designRunFlow";

const names = (letter: string, count: number) => Array.from({ length: count }, (_, i) => `${letter}${i + 1}`);
const chain = (revisions: string[], from: string | null = null) =>
  Object.fromEntries(revisions.map((r, i) => [r, i ? revisions[i - 1]! : from]));
const setup = names("a", 9);
const lines = names("b", 4);
const camera = names("c", 10);
const light = names("d", 4);
const run = {
  directions: [
    { id: "setup", revisions: setup }, { id: "lines", revisions: lines },
    { id: "camera", revisions: camera }, { id: "light", revisions: light },
  ],
  parents: { ...chain(setup), ...chain(lines, "a9"), ...chain(camera, "b4"), ...chain(light, "c7") },
  board: { width: 1360, height: 850 },
  compact: false,
  zoom: 1,
};
const overlap = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe("flowLayout", () => {
  it.each([[1400, 800], [855, 1050], [560, 700]])("shows the whole flow in a %s by %s pane, frames apart", (width, height) => {
    const layout = flowLayout({ ...run, width, height });
    expect(layout.tiles).toHaveLength(27);
    for (const frame of layout.frames) {
      expect(layout.originX + frame.x).toBeGreaterThanOrEqual(0);
      expect(layout.originX + frame.x + frame.width).toBeLessThanOrEqual(width + 1);
      expect(layout.originY + frame.y + frame.height).toBeLessThanOrEqual(height);
      for (const other of layout.frames) if (other !== frame) expect(overlap(frame, other)).toBe(false);
    }
    for (const tile of layout.tiles) {
      const frame = layout.frames.find((f) => f.direction === tile.direction)!;
      expect(tile.x).toBeGreaterThan(frame.x);
      expect(tile.x + layout.tileWidth).toBeLessThan(frame.x + frame.width);
      expect(tile.y + layout.tileHeight).toBeLessThan(frame.y + frame.height);
    }
  });

  it("turns back at the end of a row, so the next version is below, not far away", () => {
    const layout = flowLayout({ ...run, directions: [run.directions[2]!], parents: chain(camera), width: 1400, height: 800 });
    const at = (revision: string) => layout.tiles.find((t) => t.revision === revision)!;
    expect(at("c5").col).toBe(at("c4").col);
    expect(at("c5").row).toBe(at("c4").row + 1);
    expect(at("c8").col).toBe(at("c1").col);
  });

  it("joins every version to the one it grew from, also across directions, with one round line", () => {
    const layout = flowLayout({ ...run, width: 1400, height: 800 });
    expect(layout.wires).toHaveLength(26);
    expect(layout.wires.map((w) => `${w.from}>${w.to}`)).toEqual(expect.arrayContaining(["a9>b1", "b4>c1", "c7>d1"]));
    for (const wire of layout.wires) expect(wire.d).toMatch(/^M\S+ \S+(C\S+ \S+ \S+ \S+ \S+ \S+){1,2}$/);
  });

  it("leaves and arrives where no neighbour stands", () => {
    for (const [width, height] of [[1400, 800], [855, 1050], [560, 700]] as const) {
      const layout = flowLayout({ ...run, width, height });
      for (const wire of layout.wires) {
        const from = layout.tiles.find((t) => t.revision === wire.from)!;
        const to = layout.tiles.find((t) => t.revision === wire.to)!;
        if (from.direction === to.direction) continue;
        const [x] = wire.d.slice(1).split(/[ C]/).map(Number) as [number];
        const beside = (tile: typeof from, right: boolean) => layout.tiles.some((t) =>
          t.direction === tile.direction && t.row === tile.row && (right ? t.x > tile.x : t.x < tile.x));
        if (Math.abs(x - from.x - layout.tileWidth) < 1) expect(beside(from, true)).toBe(false);
        if (Math.abs(x - from.x) < 1) expect(beside(from, false)).toBe(false);
        if (Math.abs(wire.tip.x - to.x) < 1) expect(beside(to, false)).toBe(false);
        if (Math.abs(wire.tip.x - to.x - layout.tileWidth) < 1) expect(beside(to, true)).toBe(false);
      }
    }
  });

  it("never crosses the other versions of the direction it leaves", () => {
    // d1 grew from every place in turn: ends of rows, middles, with neighbours on both sides.
    for (const origin of camera) for (const [width, height] of [[1400, 800], [855, 1050], [560, 700]] as const) {
      const layout = flowLayout({ ...run, parents: { ...run.parents, d1: origin, b1: "a5" }, width, height });
      for (const wire of layout.wires) {
        const from = layout.tiles.find((t) => t.revision === wire.from)!;
        const to = layout.tiles.find((t) => t.revision === wire.to)!;
        if (from.direction === to.direction) continue;
        const others = layout.tiles.filter((t) => t.direction === from.direction && t !== from);
        const numbers = wire.d.split(/[MC ]/).filter(Boolean).map(Number);
        for (let i = 0; i + 7 < numbers.length; i += 6) {
          const [ax, ay, bx, by, cx, cy, dx, dy] = numbers.slice(i, i + 8) as [number, number, number, number, number, number, number, number];
          for (let t = 0; t <= 1; t += 0.02) {
            const at = (a: number, b: number, c: number, d: number) => (1 - t) ** 3 * a + 3 * (1 - t) ** 2 * t * b + 3 * (1 - t) * t * t * c + t ** 3 * d;
            const [x, y] = [at(ax, bx, cx, dx), at(ay, by, cy, dy)];
            for (const tile of others) {
              expect(x > tile.x + 1 && x < tile.x + layout.tileWidth - 1 && y > tile.y + 1 && y < tile.y + layout.tileHeight - 1,
                `${wire.from} to ${wire.to} over ${tile.revision} at ${width}`).toBe(false);
            }
          }
        }
      }
    }
  });

  it("gives directions that stand alone their own place, and survives a loop or a missing parent", () => {
    const alone = flowLayout({ ...run, parents: chain(setup), width: 1400, height: 800 });
    for (const a of alone.frames) for (const b of alone.frames) if (a !== b) expect(overlap(a, b)).toBe(false);
    const loop = flowLayout({ ...run, parents: { ...run.parents, a1: "d4", b2: "gone" }, width: 1400, height: 800 });
    expect(loop.tiles).toHaveLength(27);
    expect(loop.wires.some((w) => w.to === "b2")).toBe(false);
  });

  it("moves a direction with its versions and lines, and nothing else", () => {
    const [still, moved] = [undefined, { camera: { x: 100, y: -40 } }].map((by) => flowLayout({ ...run, width: 1400, height: 800, moved: by }));
    const u = still!.unit;
    for (const tile of moved!.tiles) {
      const before = still!.tiles.find((t) => t.revision === tile.revision)!;
      const by = tile.direction === "camera" ? [100 * u, -40 * u] : [0, 0];
      expect(tile.x - before.x).toBeCloseTo(by[0]!, 5);
      expect(tile.y - before.y).toBeCloseTo(by[1]!, 5);
    }
    const tip = (layout: typeof still, to: string) => layout!.wires.find((w) => w.to === to)!.tip;
    expect(tip(moved, "c1").x - tip(still, "c1").x).toBeCloseTo(100 * u, 0);
    expect(moved!.tileWidth).toBe(still!.tileWidth);
  });

  it("does not blow up a single version, and has nothing to draw for an empty run", () => {
    const one = flowLayout({ ...run, directions: [{ id: "one", revisions: ["x"] }], parents: {}, width: 2400, height: 1600 });
    expect(one.tileWidth).toBeLessThanOrEqual(514);
    expect(flowLayout({ ...run, directions: [], parents: {}, width: 900, height: 700 }).tiles).toEqual([]);
  });

  it("keeps the point under the cursor when zooming", () => {
    const before = flowLayout({ ...run, width: 1400, height: 800 });
    const after = flowLayout({ ...run, width: 1400, height: 800, zoom: 2.5 });
    const from = { dx: 30, dy: -12 };
    const tile = (layout: typeof before, view: { dx: number; dy: number }) => {
      const t = layout.tiles.find((item) => item.revision === "c3")!;
      return { x: layout.originX + view.dx + t.x + layout.tileWidth / 2, y: layout.originY + view.dy + t.y + layout.tileHeight / 2 };
    };
    const point = tile(before, from);
    const seen = tile(after, flowZoomCamera(before, after, from, point));
    expect(seen.x).toBeCloseTo(point.x, 5);
    expect(seen.y).toBeCloseTo(point.y, 5);
  });

  it("keeps B1-B2-B3 left-to-right and keeps A beside B when a right drawer narrows the stage", () => {
    const twoDir = {
      directions: [
        { id: "dir-a", revisions: ["a1"] },
        { id: "dir-b", revisions: ["b1", "b2", "b3"] },
      ],
      parents: { a1: null, b1: null, b2: "b1", b3: "b2" },
      board: { width: 1280, height: 800 },
      compact: false,
      zoom: 1,
    };
    for (const [width, height] of [
      [1960, 1140],
      [1684, 1140],
      [1010, 700],
      [734, 700],
    ] as const) {
      const layout = flowLayout({ ...twoDir, width, height });
      const frameA = layout.frames.find((f) => f.direction === "dir-a")!;
      const frameB = layout.frames.find((f) => f.direction === "dir-b")!;
      expect(frameA.x).toBeLessThan(frameB.x);
      expect(Math.abs(frameA.y - frameB.y)).toBeLessThan(1);
      const b1 = layout.tiles.find((t) => t.revision === "b1")!;
      const b2 = layout.tiles.find((t) => t.revision === "b2")!;
      const b3 = layout.tiles.find((t) => t.revision === "b3")!;
      expect(b1.x).toBeLessThan(b2.x);
      expect(b2.x).toBeLessThan(b3.x);
    }
  });
});

it("knows the line of a version back to the first idea, once", () => {
  expect([...lineage("d2", run.parents)].slice(0, 4)).toEqual(["d2", "d1", "c7", "c6"]);
  expect(lineage("d2", run.parents).has("a1")).toBe(true);
  expect(lineage("d2", run.parents).has("c8")).toBe(false);
  expect([...lineage("x", { x: "y", y: "x" })]).toEqual(["x", "y"]);
});

it("spreads versions over a few columns", () => {
  expect([1, 2, 3, 4, 5, 9, 10, 40].map(flowColumns)).toEqual([1, 2, 3, 2, 3, 3, 4, 4]);
});
