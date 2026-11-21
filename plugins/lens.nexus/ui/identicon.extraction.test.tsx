// The Nexus identicon is a compatibility wrapper over the kernel's shared
// identicon primitive (C36). Marks, helper exports and the exact SVG/class
// output must stay what the plugin drew before the extraction, captured in
// src/plugin/__tests__/fixtures/identicon-golden.v1.json at 8882dfb9.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import golden from "../../../src/plugin/__tests__/fixtures/identicon-golden.v1.json";
import { Identicon, identiconMark, identiconSeed, type IdenticonMark } from "./identicon";

describe("nexus identicon wrapper", () => {
  it.each(golden.cases.map((entry) => [JSON.stringify(entry.seed).slice(0, 24), entry] as const))(
    "keeps the pre-extraction mark, helpers and DOM for %s",
    (_label, entry) => {
      expect(identiconSeed(entry.seed)).toBe(entry.hash);
      const mark: IdenticonMark = identiconMark(entry.seed);
      expect(mark).toEqual(entry.mark);
      expect(renderToStaticMarkup(<Identicon name={entry.seed} />)).toBe(entry.markup);
      expect(renderToStaticMarkup(<Identicon name={entry.seed} className="extra" />)).toBe(
        entry.markupWithClass,
      );
    },
  );

  it("imports only the public @lens/plugin door and draws nothing itself", () => {
    const source = readFileSync(fileURLToPath(new URL("./identicon.tsx", import.meta.url)), "utf8");
    const specifiers = [...source.matchAll(/(?:from|import)\s*["']([^"']+)["']/g)].map(
      (match) => match[1],
    );
    expect(specifiers).toEqual(["@lens/plugin"]);
    // No second copy of the drawing algorithm.
    expect(source).not.toMatch(/Math\.imul|16777619|<rect/);
  });
});
