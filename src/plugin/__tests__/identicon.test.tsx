// The kernel-owned identicon presentation primitive (C36). Its marks and DOM
// must equal what the Nexus plugin drew before the extraction, captured in
// fixtures/identicon-golden.v1.json at 8882dfb9.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import golden from "./fixtures/identicon-golden.v1.json";
import * as door from "@lens/plugin";
import {
  Identicon,
  identiconMark,
  identiconSeed,
} from "../presentation/identicon";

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
