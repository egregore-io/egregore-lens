// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "../appearance";

/** Fonts that are on this computer: a text in them is wider than in what stands behind them. */
let here: Record<string, number> = {};
const added: string[] = [];
class Face {
  constructor(readonly family: string, readonly file: ArrayBuffer) {}
  async load() { if (!this.file.byteLength) throw new Error("no font"); return this; }
}
beforeEach(() => {
  here = {};
  added.length = 0;
  vi.resetModules();
  vi.stubGlobal("FontFace", Face);
  Object.defineProperty(document, "fonts", { configurable: true, value: { add: (face: Face) => added.push(face.family), delete: () => true } });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    font: "", measureText(this: { font: string }) { return { width: Object.entries(here).find(([name]) => this.font.includes(`"${name}"`))?.[1] ?? 0 }; },
  } as unknown as CanvasRenderingContext2D as never);
});
const load = () => import("./fonts");

it("names the font that is seen, not the first one a setting asks for", async () => {
  const { fontName } = await load();
  expect([fontName("text", DEFAULT_APPEARANCE.uiFont), fontName("code", DEFAULT_APPEARANCE.codeFont)]).toEqual(["Google Sans", "JetBrains Mono"]);
  expect(fontName("text", 'Georgia, "Times New Roman", serif')).toBe("System");
  here = { "Times New Roman": 5 };
  expect(fontName("text", 'Georgia, "Times New Roman", serif')).toBe("Times New Roman");
});

it("does not offer a name that another font only answers for", async () => {
  here = { Arial: 4, "Liberation Sans": 4, Verdana: 6 };
  const { fontsFor } = await load();
  expect(fontsFor("text", []).at(-1)!.fonts.map(({ name }) => name)).toEqual(["System", "Liberation Sans", "Verdana"]);
});

it("loads the person's font that is on, and asks for the list only when one is missing", async () => {
  const reader = { list: vi.fn(async () => ({ fonts: [{ id: "a.ttf", name: "Mine" }, { id: "b.ttf", name: "Other" }] })), readFont: vi.fn(async () => btoa("font")) };
  const { wearChosenFonts, fontName } = await load();
  await wearChosenFonts(reader, [DEFAULT_APPEARANCE.uiFont, DEFAULT_APPEARANCE.codeFont]);
  expect(reader.list).not.toHaveBeenCalled();
  await wearChosenFonts(reader, ['"Mine", system-ui, sans-serif', DEFAULT_APPEARANCE.codeFont]);
  expect([reader.readFont.mock.calls, added, fontName("text", '"Mine", system-ui, sans-serif')]).toEqual([[["a.ttf"]], ["Mine"], "Mine"]);
});
