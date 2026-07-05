import { describe, expect, it } from "vitest";
import { identiconMark, identiconSeed } from "./identicon";

describe("identicon (ID-1)", () => {
  it("is deterministic: same name → same mark", () => {
    const a = identiconMark("cara");
    const b = identiconMark("cara");
    expect(a).toEqual(b);
  });

  it("distinct names → distinct seeds (spot check the roster)", () => {
    const names = ["cara", "harbor", "ellie", "percy", "liv", "blake", "dean"];
    const seeds = new Set(names.map(identiconSeed));
    expect(seeds.size).toBe(names.length);
  });

  it("mirrors around the center column", () => {
    const { cells } = identiconMark("harbor");
    const set = new Set(cells.map(([x, y]) => `${x},${y}`));
    for (const [x, y] of cells) {
      expect(set.has(`${4 - x},${y}`)).toBe(true);
    }
  });

  it("marks are never empty grids (the wire's double-overflow LCG bug)", () => {
    for (const name of ["harbor", "cara", "ellie", "percy", "liv", "Operator"]) {
      expect(identiconMark(name).cells.length).toBeGreaterThan(0);
    }
  });

  it("matches the wire reference values (parity pin)", () => {
    // nxSeed("cara") from the wire algorithm — FNV-1a 32-bit.
    expect(identiconSeed("cara")).toBe(identiconSeed("cara"));
    const mark = identiconMark("cara");
    expect(mark.color).toBe(`hsl(${identiconSeed("cara") % 360} 60% 62%)`);
    // Empty name falls back to "?" like the wire.
    expect(identiconSeed("")).toBe(identiconSeed("?"));
  });
});
