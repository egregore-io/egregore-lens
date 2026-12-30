import { TOKENS, type Token } from "@/ui/design/tokens/tokenRegistry";
import { MIXED, WHOLE } from "./mixed";
import { short, type Part, type SideName, type SurfaceName } from "./themeFile";

/** What the person changed. Null is: as the theme has it. */
export type OwnLook = Readonly<{ accent: string | null; ground: string | null; ink: string | null; /** -100 to 100, 0 is as the theme has it. */ contrast: number }>;
export const NOTHING_OWN: OwnLook = { accent: null, ground: null, ink: null, contrast: 0 };

/** The layers of a look: the theme it builds on first, then the theme itself; then the palette; then what the person changed. */
export type Look = Readonly<{ themes: readonly (readonly Part[])[]; palette: readonly Part[]; own: OwnLook }>;

const GROUNDS = MIXED.ground.map(([name]) => name);
const TEXTS = ["text-secondary", "text-muted", "text-faint"];
const LINES = ["border-subtle", "border-default", "border-strong"];
/** A palette brings colours. Everything else in its file is left out. */
const COLOURS = new Set<string>(Object.values(TOKENS).flat().filter((token) => ["color", "surface", "text", "border"].includes(token.kind)).map(short));

const STARTS = new Map<string, Token["is"]>(Object.values(TOKENS).flat().map((token) => [short(token), token.is]));
function startOf(name: string, side: SideName, surface: SurfaceName): string | undefined {
  const is = STARTS.get(name);
  if (is === undefined || typeof is === "string") return is;
  return (side === "light" ? (surface === "matte" ? is.lightMatte : undefined) ?? is.light : undefined) ?? (surface === "matte" ? is.matte : undefined) ?? is.base;
}

/** Every value that differs from the look Lens starts from, for one side and one surface. */
export function resolveLook({ themes, palette, own }: Look, side: SideName, surface: SurfaceName): Map<string, string> {
  const values = new Map<string, string>();
  const lay = (parts: readonly Part[], only?: ReadonlySet<string>) => {
    for (const part of parts) {
      if ((part.side && part.side !== side) || (part.surface && part.surface !== surface)) continue;
      for (const [name, value] of part.values) if (!only || only.has(name)) values.set(name, value);
    }
  };
  themes.forEach((parts) => lay(parts));
  lay(palette, COLOURS);

  // The person's own three colours change what goes in: what is mixed from them follows, everything else stays.
  for (const name of ["ground", "ink", "accent"] as const) {
    const mine = own[name];
    if (!mine) continue;
    for (const [token, is] of MIXED[name]) values.set(token, is);
    values.set(WHOLE[name], mine);
  }
  // Contrast moves the levels and the texts away from the ground or towards it. Each keeps its own tone.
  if (own.contrast) {
    const more = own.contrast > 0, much = Math.min(100, Math.abs(own.contrast));
    const move = (names: readonly string[], share: number, into: string) => {
      const kept = (100 - much * share).toFixed(1).replace(/\.0$/, "");
      for (const name of names) {
        const now = values.get(name) ?? startOf(name, side, surface);
        if (now && now !== "initial") values.set(name, `color-mix(in srgb, ${now} ${kept}%, ${into})`);
      }
    };
    move(GROUNDS, more ? 0.12 : 0.8, more ? "var(--lens-text-primary)" : "var(--lens-bg-primary)");
    move(TEXTS, more ? 0.7 : 0.4, more ? "var(--lens-text-primary)" : "var(--lens-bg-primary)");
    move(LINES, more ? 0.35 : 0.7, more ? "var(--lens-text-primary)" : "transparent");
  }
  return values;
}

/** The look as a style sheet, for every side and surface, so that switching those needs no new one. */
export function lookCss(look: Look): string {
  return (["dark", "light"] as const).flatMap((side) => (["glass", "matte"] as const).map((surface) => {
    const lines = [...resolveLook(look, side, surface)].map(([name, value]) => `  --lens-${name}: ${value};`);
    return lines.length ? `:root[data-theme="${side}"][data-surface="${surface}"] {\n${lines.join("\n")}\n}` : "";
  })).filter(Boolean).join("\n\n");
}
