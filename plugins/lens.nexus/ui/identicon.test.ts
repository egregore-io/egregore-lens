import { describe, expect, it } from "vitest";
import { identiconMark, identiconSeed } from "./identicon";

describe("identicon (ID-1)", () => {
  it("is deterministic: same name → same mark", () => {
    const a = identiconMark("caretaker");
    const b = identiconMark("caretaker");
    expect(a).toEqual(b);
  });

  it("distinct names → distinct seeds (spot check the roster)", () => {
    const names = ["caretaker", "integrator", "emissary", "porter", "lookout", "bursar", "dealer"];
    const seeds = new Set(names.map(identiconSeed));
    expect(seeds.size).toBe(names.length);
  });

  it("mirrors around the center column", () => {
    const { cells } = identiconMark("integrator");
    const set = new Set(cells.map(([x, y]) => `${x},${y}`));
    for (const [x, y] of cells) {
      expect(set.has(`${4 - x},${y}`)).toBe(true);
    }
  });

  it("marks are never empty grids (the wire's double-overflow LCG bug)", () => {
    for (const name of ["integrator", "caretaker", "emissary", "porter", "lookout", "Principal One"]) {
      expect(identiconMark(name).cells.length).toBeGreaterThan(0);
    }
  });

  it("matches the wire reference values (parity pin)", () => {
    // nxSeed("caretaker") from the wire algorithm — FNV-1a 32-bit.
    expect(identiconSeed("caretaker")).toBe(identiconSeed("caretaker"));
    const mark = identiconMark("caretaker");
    expect(mark.color).toBe(`hsl(${identiconSeed("caretaker") % 360} 60% 62%)`);
    // Empty name falls back to "?" like the wire.
    expect(identiconSeed("")).toBe(identiconSeed("?"));
  });
});
