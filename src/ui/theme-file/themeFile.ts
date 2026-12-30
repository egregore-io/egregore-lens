import { TOKENS, type Token } from "@/ui/design/tokens/tokenRegistry";

/** One side of a theme, or what holds for both. */
type Side = { whole?: unknown; basic?: unknown; components?: unknown };
const ALL: readonly Token[] = Object.values(TOKENS).flat();
const WHOLE = { ground: "bg-primary", ink: "text-primary", accent: "accent" } as const;
const BASIC = new Set(ALL.filter((token) => token.level === 1 || token.level === 2 || token.level === 3).map((token) => token.name.slice(7)));
/** Where a part is found in the file, as `card.corner`, and the token behind it. */
const PARTS = new Map(ALL.flatMap((token) => "place" in token && token.place ? [[token.place, token.name.slice(7)] as const] : []));

/** Where a token stands in a theme file: `whole.ground`, `basic.surface-raised` or `components.card.corner`. */
export function placeInFile(token: Token): string {
  const name = token.name.slice(7);
  const whole = Object.entries(WHOLE).find(([, one]) => one === name)?.[0];
  return whole ? `whole.${whole}` : "place" in token && token.place ? `components.${token.place}` : `basic.${name}`;
}

const mix = (from: string, share: number, into: string) => `color-mix(in srgb, var(--lens-${from}) ${share}%, ${into === "transparent" ? into : `var(--lens-${into})`})`;
const share = (from: string, into: string, all: Record<string, number>) => Object.entries(all).map(([name, much]) => [name, mix(from, much, into)] as const);
/** What Lens mixes from the three colours, until the theme says it itself. */
export const MIXED: readonly (readonly [string, string])[] = [
  ...share("bg-primary", "text-primary", { "bg-secondary": 97, "bg-tertiary": 94, "bg-hover": 90, "surface-inset": 98, "surface-raised": 91, "surface-selected": 83,
    "surface-panel": 97, "surface-panel-alt": 94, "surface-control": 97, "surface-control-hover": 90, "surface-subtle": 97, "surface-muted": 90, "surface-hover-strong": 83 }),
  ...share("text-primary", "bg-primary", { "text-secondary": 90, "text-muted": 62 }),
  ...share("text-primary", "transparent", { "text-faint": 45, "bg-active": 7, "border-subtle": 6, "border-default": 11, "border-strong": 20 }),
  ...share("accent", "transparent", { "border-focus": 60, "accent-faint": 14 }), ["accent-hover", mix("accent", 82, "text-primary")], ["text-on-accent", "var(--lens-bg-primary)"],
];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** How many letters apart two names are. */
function apart(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, at) => at);
  for (let i = 1; i <= a.length; i++) row = row.reduce<number[]>((next, up, j) => [...next, j ? Math.min(up + 1, next[j - 1]! + 1, row[j - 1]! + Number(a[i - 1] !== b[j - 1])) : i], []);
  return row[b.length]!;
}
function unknown(name: string, known: Iterable<string>): string {
  const [near, far] = [...known].map((one) => [one, apart(name, one)] as const).reduce((best, one) => one[1] < best[1] ? one : best, ["", Infinity] as readonly [string, number]);
  return `${name} is unknown${far <= Math.max(2, name.length / 4) ? `, did you mean ${near}?` : "."}`;
}

/** A theme file as a style sheet, and the first thing that is wrong with it in words. What is wrong is left out, the rest holds. */
export function readTheme(text: string): { css: string; says: string | null } {
  let file: unknown;
  try { file = JSON.parse(text); } catch { return { css: "", says: "This is no complete JSON yet: a bracket, a quote or a comma is missing, or there is one too many." }; }
  if (!isRecord(file)) return { css: "", says: "A theme starts with { and ends with }." };
  const says: string[] = [];
  const worth = (value: unknown, at: string): string | null => {
    if (typeof value !== "string" && typeof value !== "number") { says.push(`${at} needs a value in quotes.`); return null; }
    const plain = String(value);
    if (/[;{}<>\\]|url\(|\/\*/i.test(plain)) { says.push(`${at}: ${plain} is not a value.`); return null; }
    if (BASIC.has(plain)) return `var(--lens-${plain})`;
    return plain in WHOLE ? `var(--lens-${WHOLE[plain as keyof typeof WHOLE]})` : plain;
  };
  const named = (from: unknown, at: string, known: (name: string) => string | undefined, names: Iterable<string>): string[] => {
    if (from === undefined) return [];
    if (!isRecord(from)) { says.push(`${at} needs { and }.`); return []; }
    return Object.entries(from).flatMap(([name, value]) => {
      const token = known(name);
      if (!token) { says.push(unknown(name, names)); return []; }
      const is = worth(value, name);
      return is === null ? [] : [`--lens-${token}: ${is};`];
    });
  };
  const parts = (from: unknown, path = ""): string[] => {
    if (from === undefined) return [];
    if (!isRecord(from)) { says.push("components needs { and }."); return []; }
    return Object.entries(from).flatMap(([name, value]) => {
      const at = path ? `${path}.${name}` : name;
      if (isRecord(value)) {
        if ([...PARTS.keys()].some((known) => known.startsWith(`${at}.`))) return parts(value, at);
      } else if (PARTS.has(at)) {
        const is = worth(value, at);
        return is === null ? [] : [`--lens-${PARTS.get(at)}: ${is};`];
      }
      says.push(unknown(at, PARTS.keys()));
      return [];
    });
  };
  const side = (from: unknown, at: string): string[] => {
    if (from === undefined) return [];
    if (!isRecord(from)) { says.push(`${at} needs { and }.`); return []; }
    const { whole, basic, components } = from as Side;
    return [
      ...named(whole, "whole", (name) => WHOLE[name as keyof typeof WHOLE], Object.keys(WHOLE)), ...(whole ? MIXED.map(([name, is]) => `--lens-${name}: ${is};`) : []),
      ...named(basic, "basic", (name) => BASIC.has(name) ? name : undefined, BASIC), ...parts(components),
    ];
  };
  const both = side(file, "The theme");
  const block = (selector: string, lines: string[]) => lines.length ? `${selector} {\n  ${lines.join("\n  ")}\n}` : "";
  const css = [
    block(":root", [...both, ...side(file.dark, "dark")]), block(':root[data-theme="light"]', side(file.light, "light")), block(':root[data-surface="matte"]', side(file.matte, "matte")),
  ].filter(Boolean).join("\n\n");
  return { css, says: says[0] ?? null };
}
