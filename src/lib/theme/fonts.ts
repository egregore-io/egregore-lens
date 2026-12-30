import type { FontMeta } from "@/runtime/implementations/tauriDomains";
import { DEFAULT_APPEARANCE } from "../appearance";

export type FontKind = "text" | "code";
export type Font = Readonly<{ name: string; /** As it stands in the settings and in the style sheet. */ value: string }>;

/** What comes with Lens. */
const SHIPPED: Readonly<Record<FontKind, readonly Font[]>> = {
  text: [
    { name: "Google Sans", value: DEFAULT_APPEARANCE.uiFont },
    { name: "Inter", value: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif' },
  ],
  code: [{ name: "JetBrains Mono", value: '"JetBrains Mono", monospace' }],
};
/** The font the computer itself uses: always there, whatever its name. */
const SYSTEM: Readonly<Record<FontKind, Font>> = {
  text: { name: "System", value: 'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' },
  code: { name: "System", value: "ui-monospace, Menlo, Monaco, Consolas, monospace" },
};
/** Names to look for on this computer. Any other font is found by typing its whole name. */
const KNOWN: Readonly<Record<FontKind, readonly string[]>> = {
  text: ["Aptos", "Arial", "Avenir Next", "Calibri", "Cantarell", "Comic Neue", "DejaVu Sans", "DejaVu Serif", "Fira Sans", "Futura", "Garamond", "Georgia", "Helvetica Neue", "Lato",
    "Liberation Sans", "Liberation Serif", "Merriweather", "Montserrat", "Noto Sans", "Noto Serif", "Open Sans", "Palatino", "Poppins", "Roboto", "Roboto Slab", "Segoe UI",
    "Source Sans 3", "Tahoma", "Times New Roman", "Ubuntu", "Verdana"],
  code: ["Cascadia Code", "Consolas", "Courier New", "DejaVu Sans Mono", "Fira Code", "Fira Mono", "Hack", "IBM Plex Mono", "Iosevka", "Liberation Mono", "Menlo", "Monaco",
    "Noto Sans Mono", "Roboto Mono", "SF Mono", "Source Code Pro", "Ubuntu Mono"],
};
/** Linux answers for these with another font of the same widths. */
const STANDS_IN: Readonly<Record<string, string>> = { Arial: "Liberation Sans", "Helvetica Neue": "Liberation Sans", "Times New Roman": "Liberation Serif", "Courier New": "Liberation Mono" };
const BUNDLED = new Set(["Google Sans Flex", "Inter", "JetBrains Mono"]);

let pen: CanvasRenderingContext2D | null = null;
function widthOf(name: string, rest: string): number {
  pen ??= document.createElement("canvas").getContext("2d") ?? null;
  if (!pen) return 0;
  pen.font = `72px ${name ? `"${name.replace(/["\\]/g, "")}", ` : ""}${rest}`;
  return pen.measureText("mmmwwwillliQ@#0Oag").width;
}
/** Whether a font is really on this computer: then words are not as wide as in what stands behind it. */
export const isHere = (name: string) => ["serif", "monospace", "cursive"].some((rest) => widthOf(name, rest) !== widthOf("", rest));

const own = new Map<string, FontFace>();
/** How a font is written in the settings: its name, and what stands in for signs it does not have. */
export const fontValue = (kind: FontKind, name: string) => `"${name}", ${kind === "code" ? "monospace" : "system-ui, sans-serif"}`;
const fontOf = (kind: FontKind, name: string): Font => ({ name, value: fontValue(kind, name) });
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What can be chosen, by where it comes from. A font that is not there is never among them. */
export function fontsFor(kind: FontKind, mine: readonly FontMeta[], find = ""): readonly Readonly<{ from: string; fonts: readonly Font[] }>[] {
  const typed = find.trim();
  const fits = ({ name }: Font) => name.toLowerCase().includes(typed.toLowerCase());
  const known = KNOWN[kind].filter((name) => isHere(name) && !(STANDS_IN[name] && isHere(STANDS_IN[name]) && widthOf(name, "serif") === widthOf(STANDS_IN[name], "serif")));
  const listed = [...mine.map(({ name }) => name), ...SHIPPED[kind].map(({ name }) => name), ...known];
  const byName = typed && !BUNDLED.has(typed) && !listed.some((name) => sameName(name, typed)) && !/["\\,;{}]/.test(typed) && isHere(typed) ? [fontOf(kind, typed)] : [];
  return [
    { from: "Yours", fonts: mine.map(({ name }) => fontOf(kind, name)).filter(fits) },
    { from: "With Lens", fonts: SHIPPED[kind].filter(fits) },
    { from: "On this computer", fonts: [...[SYSTEM[kind], ...known.map((name) => fontOf(kind, name))].filter(fits), ...byName] },
  ].filter(({ fonts }) => fonts.length);
}

const familiesOf = (value: string) => value.split(",").map((one) => one.trim().replace(/^["']|["']$/g, "")).filter(Boolean);

/** The font that is seen now. A setting names several, and the first one that is there counts. */
export function fontName(kind: FontKind, value: string): string {
  const exact = [...SHIPPED[kind], SYSTEM[kind]].find((font) => font.value === value);
  if (exact) return exact.name;
  const seen = familiesOf(value).find((name) => own.has(name) || BUNDLED.has(name) || isHere(name));
  return seen === "Google Sans Flex" ? "Google Sans" : seen ?? SYSTEM[kind].name;
}

type FontReader = Readonly<{ readFont: (id: string) => Promise<string>; list: () => Promise<{ fonts?: readonly FontMeta[] }> }>;

/** Makes a font of the person usable in this window. Fails when the file is no font. */
export async function wearFont(name: string, file: ArrayBuffer): Promise<void> {
  const face = await new FontFace(name, file).load();
  const before = own.get(name);
  if (before) document.fonts.delete(before);
  document.fonts.add(face);
  own.set(name, face);
}
async function bring(reader: Pick<FontReader, "readFont">, font: FontMeta) {
  if (own.has(font.name)) return;
  const file = atob(await reader.readFont(font.id));
  await wearFont(font.name, Uint8Array.from(file, (sign) => sign.charCodeAt(0)).buffer);
}
/** Loads the person's fonts, so that each can be shown in the list as it looks. */
export const wearFonts = (reader: Pick<FontReader, "readFont">, fonts: readonly FontMeta[]) => Promise.all(fonts.map((font) => bring(reader, font).catch(() => {})));

/** Loads those fonts of the person that the settings name. Lens asks for the list only when one is missing. */
export async function wearChosenFonts(reader: FontReader, values: readonly string[]): Promise<void> {
  const missing = values.map((value) => familiesOf(value)[0]).filter((name): name is string => Boolean(name) && !/^(?:ui-|system-ui|SFMono)/.test(name!) && !BUNDLED.has(name!) && !own.has(name!) && !isHere(name!));
  if (!missing.length) return;
  await wearFonts(reader, ((await reader.list()).fonts ?? []).filter(({ name }) => missing.includes(name)));
}
