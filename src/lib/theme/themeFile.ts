import { TOKENS, type Token } from "@/ui/design/tokens/tokenRegistry";
import { MIXED, WHOLE } from "./mixed";

export type SideName = "dark" | "light";
export type SurfaceName = "glass" | "matte";
/** Values by the name of their token without `--lens-`. */
export type Values = ReadonlyMap<string, string>;
/** What a file says for one side, one surface, both or all. */
export type Part = Readonly<{ side?: SideName; surface?: SurfaceName; values: Values }>;
/** A theme file, read. `says` holds everything that is wrong with it, in words; what is wrong is left out. */
export type ReadTheme = Readonly<{ said: Readonly<Record<string, unknown>>; parts: readonly Part[]; says: readonly string[] }>;

const ALL: readonly Token[] = Object.values(TOKENS).flat().filter((token) => token.level !== "measure" && token.name.startsWith("--lens-"));
export const short = (token: { name: string }) => token.name.slice(7);
const BASIC = new Set(ALL.filter((token) => token.level === 1 || token.level === 2 || token.level === 3).map(short));
/** Where a part is found in the file, as `card.corner`, and the token behind it. */
const PLACES = new Map(ALL.flatMap((token) => "place" in token && token.place ? [[token.place, short(token)] as const] : []));

/** Where a token stands in a theme file: `whole.ground`, `basic.surface-raised` or `components.card.corner`. */
export function placeInFile(token: Token): string {
  const whole = Object.entries(WHOLE).find(([, name]) => name === short(token))?.[0];
  return whole ? `whole.${whole}` : "place" in token && token.place ? `components.${token.place}` : `basic.${short(token)}`;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** How many letters apart two names are. */
function apart(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, at) => at);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + Number(a[i - 1] !== b[j - 1]));
    row = next;
  }
  return row[b.length]!;
}
function unknown(name: string, known: Iterable<string>): string {
  let near = "", far = Infinity;
  for (const one of known) { const away = apart(name, one); if (away < far) [near, far] = [one, away]; }
  return `${name} is unknown${far <= Math.max(2, name.length / 4) ? `, did you mean ${near}?` : "."}`;
}

/** Reads theme.json, or the file of a palette. */
export function readThemeFile(text: string): ReadTheme {
  let file: unknown;
  const nothing = (why: string): ReadTheme => ({ said: {}, parts: [], says: [why] });
  try { file = JSON.parse(text); } catch { return nothing("This is no complete JSON: a bracket, a quote or a comma is missing, or there is one too many."); }
  if (!isRecord(file)) return nothing("A theme starts with { and ends with }.");
  const says: string[] = [], parts: Part[] = [];

  const worth = (value: unknown, at: string): string | null => {
    if (typeof value !== "string" && typeof value !== "number") { says.push(`${at} needs a value in quotes.`); return null; }
    const plain = String(value).trim();
    if (!plain || /[;{}<>\\]|url\(|\/\*/i.test(plain)) { says.push(`${at}: ${plain} is not a value.`); return null; }
    if (Object.hasOwn(WHOLE, plain)) return `var(--lens-${WHOLE[plain as keyof typeof WHOLE]})`;
    return BASIC.has(plain) ? `var(--lens-${plain})` : plain;
  };
  const group = (from: unknown, at: string): [string, unknown][] => {
    if (from === undefined) return [];
    if (isRecord(from)) return Object.entries(from);
    says.push(`${at} needs { and }.`);
    return [];
  };
  function side(from: unknown, at: string): Map<string, string> {
    const values = new Map<string, string>();
    const put = (token: string, value: unknown, name: string): boolean => { const is = worth(value, name); if (is !== null) values.set(token, is); return is !== null; };
    const all = Object.fromEntries(group(from, at));
    const whole = group(all.whole, `${at}.whole`);
    for (const [name, value] of whole) {
      if (!Object.hasOwn(WHOLE, name)) { says.push(unknown(name, Object.keys(WHOLE))); continue; }
      // What is mixed from a value belongs to it: without the value the look below keeps its own.
      if (put(WHOLE[name as keyof typeof WHOLE], value, name)) for (const [token, is] of MIXED[name as keyof typeof WHOLE]) values.set(token, is);
    }
    for (const [name, value] of group(all.basic, `${at}.basic`)) {
      if (BASIC.has(name)) put(name, value, name); else says.push(unknown(name, BASIC));
    }
    const walk = (branch: unknown, path: string) => {
      for (const [name, value] of group(branch, path || `${at}.components`)) {
        const place = path ? `${path}.${name}` : name;
        if (isRecord(value) && [...PLACES.keys()].some((known) => known.startsWith(`${place}.`))) walk(value, place);
        else if (!isRecord(value) && PLACES.has(place)) put(PLACES.get(place)!, value, place);
        else says.push(unknown(place, PLACES.keys()));
      }
    };
    walk(all.components, "");
    return values;
  }
  const add = (from: unknown, at: string, where: Omit<Part, "values">) => { const values = side(from, at); if (values.size) parts.push({ ...where, values }); };
  // From the general to the special, so that what comes later wins.
  add(file, "The theme", {});
  for (const name of ["dark", "light"] as const) add(file[name], name, { side: name });
  for (const surface of ["glass", "matte"] as const) add(file[surface], surface, { surface });
  for (const name of ["dark", "light"] as const) for (const surface of ["glass", "matte"] as const) {
    const both = isRecord(file[name]) ? file[name][surface] : undefined;
    add(both, `${name}.${surface}`, { side: name, surface });
  }
  return { said: file, parts, says };
}

/** The sides a theme has. One that names no side has both. */
export function sidesOf({ said }: ReadTheme): readonly SideName[] {
  const named = (["dark", "light"] as const).filter((name) => isRecord(said[name]));
  return named.length ? named : ["dark", "light"];
}
