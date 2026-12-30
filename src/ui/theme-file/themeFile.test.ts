import { expect, it } from "vitest";
import { MIXED, readTheme } from "./themeFile";

const read = (theme: object) => readTheme(JSON.stringify(theme));

it("makes a whole look of three colours, on each side", () => {
  const { css, says } = read({ name: "Harbour", dark: { whole: { ground: "#04090f", ink: "#eef6fb", accent: "#7cc4d8" } }, light: { whole: { ground: "#f3f7f9" } } });
  expect(says).toBeNull();
  const [dark, light] = css.split("\n\n");
  expect(dark).toContain(":root {\n  --lens-bg-primary: #04090f;");
  expect(light).toContain(':root[data-theme="light"] {\n  --lens-bg-primary: #f3f7f9;');
  for (const [name] of MIXED) expect(dark).toContain(`--lens-${name}: `);
});

it("lets the finer level win over the broader one, wherever it stands in the file", () => {
  const { css } = read({ components: { card: { corner: "2px", ground: "surface-raised" } }, basic: { "surface-raised": "#1d1712" }, whole: { ground: "#0b0806" } });
  const at = (text: string) => css.lastIndexOf(text);
  expect(at("--lens-bg-primary: #0b0806")).toBeLessThan(at("--lens-surface-raised: #1d1712"));
  expect(at("--lens-surface-raised: #1d1712")).toBeLessThan(css.search(/: var\(--lens-surface-raised\);\n?}?$/m));
});

it("names what is wrong, with the right name beside it, and keeps the rest", () => {
  expect(read({ components: { card: { cornr: "2px" } } }).says).toBe("card.cornr is unknown, did you mean card.corner?");
  expect(read({ basic: { "surface-raise": "#fff" } }).says).toBe("surface-raise is unknown, did you mean surface-raised?");
  const { css, says } = read({ whole: { ground: "#04090f", acent: "#fff" } });
  expect(says).toBe("acent is unknown, did you mean accent?");
  expect(css).toContain("--lens-bg-primary: #04090f;");
  expect(readTheme('{ "whole": ').says).toMatch(/no complete JSON/);
});

it("takes values only, nothing that could leave its place or load something", () => {
  for (const value of ["red; } body { display: none", "url(https://example.org/a.png)", "</style>", "\\7d"]) {
    const { css, says } = read({ basic: { accent: value, "surface-raised": value } });
    expect([css, says]).toEqual(["", expect.stringContaining("is not a value")]);
  }
});
