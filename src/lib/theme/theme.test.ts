// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { SHIPPED_PALETTES } from "@/palettes";
import { SHIPPED } from "@/themes";
import { applyAppearanceSettings, compileAppearanceCss, DEFAULT_APPEARANCE, LIGHT_APPEARANCE, ownLook } from "../appearance";
import { lookCss, NOTHING_OWN, resolveLook, type OwnLook } from "./resolveLook";
import { MIXED } from "./mixed";
import { readThemeFile } from "./themeFile";
import { partsOfCss, wearLook, wornValue } from "./wornLook";

const read = (theme: object) => readThemeFile(JSON.stringify(theme));
const look = (theme: object, own: Partial<OwnLook> = {}, palette: object = {}) => ({ themes: [read(theme).parts], palette: read(palette).parts, own: { ...NOTHING_OWN, ...own } });
const DECO = SHIPPED["obsidian-deco"]!.said;
const sheet = () => document.querySelector("#lens-theme-css")?.textContent ?? "";
afterEach(() => { applyAppearanceSettings(DEFAULT_APPEARANCE); wearLook(null); });

it("makes a whole look of three colours, on each side", () => {
  const harbour = look({ name: "Harbour", dark: { whole: { ground: "#04090f", ink: "#eef6fb", accent: "#7cc4d8" } }, light: { whole: { ground: "#f3f7f9", ink: "#0d1a22", accent: "#1f6f86" } } });
  for (const [side, ground] of [["dark", "#04090f"], ["light", "#f3f7f9"]] as const) {
    const values = resolveLook(harbour, side, "glass");
    expect(values.get("bg-primary")).toBe(ground);
    for (const [name] of [...MIXED.ground, ...MIXED.ink, ...MIXED.accent]) expect(values.has(name), name).toBe(true);
  }
});

it("lets the finer value win, wherever it stands in the file", () => {
  const values = resolveLook(look({ components: { card: { ground: "surface-raised" } }, matte: { basic: { "surface-raised": "#222222" } }, dark: { matte: { basic: { "surface-raised": "#333333" } } }, basic: { "surface-raised": "#111111" }, whole: { ground: "#0b0806" } }), "dark", "matte");
  expect([values.get("card-ground"), values.get("surface-raised"), values.get("bg-primary")]).toEqual(["var(--lens-surface-raised)", "#333333", "#0b0806"]);
});

it("lays a theme on the one it builds on, and says nothing it was not told", () => {
  const values = resolveLook({ themes: [read({ basic: { good: "#00ff00", danger: "#ff0000" } }).parts, read({ basic: { good: "#00aa00" } }).parts], palette: [], own: NOTHING_OWN }, "dark", "glass");
  expect([...values]).toEqual([["good", "#00aa00"], ["danger", "#ff0000"]]);
});

it("changes with a palette only the colours, and only on the sides it has", () => {
  const theme = { dark: { whole: { ground: "#04090f", ink: "#eef6fb", accent: "#7cc4d8" } }, basic: { "radius-lg": "3px" } };
  const palette = { dark: { whole: { accent: "#ff4fb4" }, basic: { "radius-lg": "9px" } } };
  const dark = resolveLook(look(theme, {}, palette), "dark", "glass"), light = resolveLook(look(theme, {}, palette), "light", "glass");
  expect([dark.get("accent"), dark.get("bg-primary"), dark.get("radius-lg"), light.has("accent")]).toEqual(["#ff4fb4", "#04090f", "3px", false]);
});

it("moves the levels and texts with the contrast, and keeps every colour of the theme in them", () => {
  const plain = resolveLook(look(DECO), "dark", "matte");
  for (const contrast of [-60, 40]) {
    const moved = resolveLook(look(DECO, { contrast }), "dark", "matte");
    for (const name of ["surface-raised", "surface-selected", "text-secondary", "text-muted"]) expect(moved.get(name)).toMatch(new RegExp(`^color-mix\\(in srgb, ${plain.get(name)} [\\d.]+%, `));
    for (const [name, value] of plain) if (/^(accent|good|warning|danger|syntax-|md-|edge)/.test(name)) expect(moved.get(name), name).toBe(value);
  }
  expect(resolveLook(look(DECO, { contrast: 0 }), "dark", "matte")).toEqual(plain);
});

it("lets the person's accent win and leaves everything else to the theme", () => {
  const plain = resolveLook(look(DECO), "dark", "glass"), mine = resolveLook(look(DECO, { accent: "#ff8800" }), "dark", "glass");
  expect(mine.get("accent")).toBe("#ff8800");
  expect([...mine].filter(([name, value]) => plain.get(name) !== value).map(([name]) => name).sort()).toEqual(["accent", "accent-faint", "accent-hover", "border-focus", "text-on-accent"]);
});

it("reads every theme and palette that comes with Lens without a complaint, in every combination", () => {
  const themes = [{}, ...Object.values(SHIPPED).map(({ said }) => said)], palettes = [{}, ...Object.values(SHIPPED_PALETTES)];
  for (const file of [...themes, ...palettes]) expect(read(file).says).toEqual([]);
  for (const theme of themes) for (const palette of palettes) expect(lookCss(look(theme, { contrast: 20 }, palette))).not.toMatch(/undefined|initial \d/);
});

it("names what is wrong, with the right name beside it, and keeps the rest", () => {
  const says = (theme: object) => read(theme).says;
  expect(says({ components: { card: { cornr: "2px" } } })).toEqual(["card.cornr is unknown, did you mean card.corner?"]);
  expect(says({ basic: { "surface-raise": "#ffffff" } })).toEqual(["surface-raise is unknown, did you mean surface-raised?"]);
  const { parts, says: whole } = read({ whole: { ground: "#04090f", acent: "#ffffff" } });
  expect([whole, parts[0]!.values.get("bg-primary")]).toEqual([["acent is unknown, did you mean accent?"], "#04090f"]);
  expect(readThemeFile('{ "whole": ').says[0]).toMatch(/no complete JSON/);
  for (const value of ["red; } body { display: none", "url(https://example.org/a.png)", "</style>", "\\7d"]) {
    expect(read({ basic: { "surface-raised": value } })).toMatchObject({ parts: [], says: [expect.stringContaining("is not a value")] });
  }
});

it("mixes nothing from a value it cannot read", () => {
  const { parts, says } = readThemeFile(JSON.stringify({ whole: { ground: "url(sea.png)", accent: "#7cc4d8" } }));
  const values = parts[0]!.values;
  expect(says).toHaveLength(1);
  for (const [name] of MIXED.ground) expect(values.has(name), name).toBe(false);
  for (const [name] of MIXED.accent) expect(values.has(name), name).toBe(true);
});

it("takes the values out of a style sheet from before, so that contrast knows them", () => {
  const css = ':root { --lens-accent: #f00; --own: 1px; } /* x */ :root[data-theme="light"] { --lens-accent: #a00; } .lens-rail { color: red; }';
  expect(partsOfCss(css).map(({ side, values }) => [side, [...values]])).toEqual([[undefined, [["accent", "#f00"]]], ["light", [["accent", "#a00"]]]]);
  wearLook({ themes: [{ id: "old", said: null, css }], palette: null });
  expect([wornValue("accent", "dark", "glass"), wornValue("accent", "light", "glass")]).toEqual(["#f00", "#a00"]);
  expect(sheet()).toContain(".lens-rail { color: red; }");
});

it("takes from Settings only what somebody changed", () => {
  expect(ownLook(DEFAULT_APPEARANCE)).toEqual(NOTHING_OWN);
  expect(ownLook(LIGHT_APPEARANCE)).toEqual(NOTHING_OWN);
  expect(ownLook({ ...DEFAULT_APPEARANCE, themeMode: "light" })).toEqual(NOTHING_OWN);
  expect(ownLook({ ...DEFAULT_APPEARANCE, accent: "#d97706", contrast: 80 })).toEqual({ accent: "#d97706", ground: null, ink: null, contrast: 50 });
  expect(ownLook({ ...DEFAULT_APPEARANCE, contrast: 30 }).contrast).toBe(-50);
  expect(compileAppearanceCss({ ...DEFAULT_APPEARANCE, accent: "#d97706", contrast: 80 })).toBe("");
  expect(compileAppearanceCss({ ...DEFAULT_APPEARANCE, uiFontSize: 21 })).toContain("--lens-font-ui-size: 21px;");
});

it("writes theme, palette and own changes in one place", () => {
  wearLook({ themes: [{ id: "deco", said: JSON.stringify(DECO), css: ".a { color: red; }" }], palette: null });
  applyAppearanceSettings({ ...DEFAULT_APPEARANCE, accent: "#ff8800" });
  expect(sheet().match(/--lens-accent: #ff8800;/g)).toHaveLength(4);
  expect(sheet()).toContain(".a { color: red; }");
  expect(document.querySelector("#lens-appearance-css")).toBeNull();
  applyAppearanceSettings(DEFAULT_APPEARANCE);
  expect(sheet()).not.toContain("#ff8800");
  wearLook(null);
  expect(sheet()).toBe("");
});

it("gives every pane of Deco one ground, and every page one main key", () => {
  for (const side of ["dark", "light"] as const) for (const surface of ["glass", "matte"] as const) {
    const values = resolveLook(look(DECO), side, surface);
    for (const name of ["bg-secondary", "surface-panel", "surface-subtle", "dialog-shows-ground"]) expect(values.get(name), `${name} ${side} ${surface}`).toBe("var(--lens-plate-center)");
    expect(values.get("surface-current")).toBe("var(--lens-surface-selected)");
    expect(values.get("bg-hover")).toBe("var(--lens-bg-active)");
    expect(values.get("page-key-ground")).toBe("var(--lens-text-primary)");
    expect([...values.keys()].filter((name) => /^(agents|agent|attach|jobs|harness|providers|reach|nexus-settings)-key-/.test(name))).toEqual([]);
  }
});

it("gives Starlight, Paper and Deep Sea their own primary page button color in dark and light looks", () => {
  for (const id of ["obsidian-starlight", "paper", "deep-sea"] as const) {
    const theme = SHIPPED[id]!.said;
    for (const side of ["dark", "light"] as const) {
      for (const surface of ["glass", "matte"] as const) {
        const values = resolveLook(look(theme), side, surface);
        expect(values.get("page-key-ground"), `${id} ${side} ${surface}`).toBe("var(--lens-key-face)");
        expect(values.get("page-key-text"), `${id} ${side} ${surface}`).toBe("var(--lens-key-ink)");
      }
    }
  }
});
