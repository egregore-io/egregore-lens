// The kernel-owned identicon presentation primitive (C36). Its marks and DOM
// must equal what the Nexus plugin drew before the extraction, captured in
// fixtures/identicon-golden.v1.json at 8882dfb9.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import golden from "./fixtures/identicon-golden.v1.json";
import * as door from "@lens/plugin";
import * as primitives from "@/ui/design/primitives";
import * as primitive from "@/ui/design/primitives/display/Identicon";
import * as reexport from "../presentation/identicon";
import {
  Identicon,
  identiconMark,
  identiconSeed,
} from "../presentation/identicon";

const PRIMITIVE_FILE = "src/ui/design/primitives/display/Identicon.tsx";
const REEXPORT_FILE = "src/plugin/presentation/identicon.tsx";
const source = (file: string) => readFileSync(join(process.cwd(), file), "utf8");
const specifiers = (text: string) =>
  [...text.matchAll(/(?:from|import)\s*["']([^"']+)["']/g)].map((match) => match[1]);
const NAMES = ["Identicon", "identiconMark", "identiconSeed"] as const;

describe("kernel identicon primitive", () => {
  it("covers empty, ASCII, non-ASCII and maximum-length seeds", () => {
    const seeds = golden.cases.map((entry) => entry.seed);
    expect(seeds).toContain("");
    expect(seeds.some((seed) => /[^\x00-\x7f]/.test(seed))).toBe(true);
    expect(seeds.some((seed) => seed.length === 256)).toBe(true);
  });

  it.each(golden.cases.map((entry) => [JSON.stringify(entry.seed).slice(0, 24), entry] as const))(
    "reproduces the pre-extraction mark and DOM for %s",
    (_label, entry) => {
      expect(identiconSeed(entry.seed)).toBe(entry.hash);
      expect(identiconMark(entry.seed)).toEqual(entry.mark);
      // The kernel applies the class it is given and nothing else; the plugin
      // keeps its own "nx-identicon" class.
      expect(
        renderToStaticMarkup(<Identicon seed={entry.seed} className="nx-identicon" />),
      ).toBe(entry.markup);
      expect(
        renderToStaticMarkup(
          <Identicon seed={entry.seed} className="nx-identicon extra" />,
        ),
      ).toBe(entry.markupWithClass);
    },
  );

  it("names no plugin class and stays decorative", () => {
    const markup = renderToStaticMarkup(<Identicon seed="cara" />);
    expect(markup).not.toContain("class=");
    expect(markup).not.toContain("nx-");
    expect(markup).toContain('aria-hidden="true"');
  });

  it("is exposed through the public @lens/plugin door", () => {
    expect(door.Identicon).toBe(Identicon);
    expect(door.identiconMark).toBe(identiconMark);
    expect(door.identiconSeed).toBe(identiconSeed);
  });
});

// C36: the primitive's home is the design layer; the plugin path is a pure
// compatibility re-export, so every door hands out the same functions.
describe("identicon primitive home (design layer) and its doors", () => {
  it("hands out the same function objects through @lens/plugin, the re-export, the primitive and its barrel", () => {
    for (const name of NAMES) {
      expect(typeof primitive[name]).toBe("function");
      expect(door[name]).toBe(primitive[name]);
      expect(reexport[name]).toBe(primitive[name]);
      expect(primitives[name]).toBe(primitive[name]);
    }
  });

  it.each(golden.cases.map((entry) => [JSON.stringify(entry.seed).slice(0, 24), entry] as const))(
    "draws the golden output through every door for %s",
    (_label, entry) => {
      for (const from of [door, reexport, primitive, primitives]) {
        expect(from.identiconSeed(entry.seed)).toBe(entry.hash);
        expect(from.identiconMark(entry.seed)).toEqual(entry.mark);
        expect(
          renderToStaticMarkup(<from.Identicon seed={entry.seed} className="nx-identicon" />),
        ).toBe(entry.markup);
        expect(
          renderToStaticMarkup(<from.Identicon seed={entry.seed} className="nx-identicon extra" />),
        ).toBe(entry.markupWithClass);
      }
    },
  );

  it("keeps one pure drawing file: the primitive imports nothing, the re-export draws nothing", () => {
    const drawn = source(PRIMITIVE_FILE);
    expect(specifiers(drawn)).toEqual([]);
    expect(drawn).toMatch(/Math\.imul/);
    const compat = source(REEXPORT_FILE);
    expect(specifiers(compat)).toEqual([
      "@/ui/design/primitives/display/Identicon",
      "@/ui/design/primitives/display/Identicon",
    ]);
    expect(compat).not.toMatch(/Math\.imul|16777619|<rect|hsla?\(/);
  });

  it("marks exactly the two seed-derived colours as the documented style exception", () => {
    const colourLines = source(PRIMITIVE_FILE)
      .split(/\r?\n/)
      .filter((line) => /hsla?\(|rgba?\(|#[0-9a-fA-F]{3,8}\b/.test(line));
    expect(colourLines).toHaveLength(2);
    for (const line of colourLines) expect(line).toContain("// lens-style-allow");
  });
});
