import { TOKENS, type Token } from "@/ui/design/tokens/tokenRegistry";

export const ALL_TOKENS: readonly Token[] = Object.values(TOKENS).flat();
/** What a theme may set: everything but the fixed measures of the layout. */
export const THEME_TOKENS = ALL_TOKENS.filter(token => token.level !== "measure");
export const MEASURES = ALL_TOKENS.length - THEME_TOKENS.length;
const byName = new Map<string, Token>(ALL_TOKENS.map(token => [token.name, token]));
export const tokenOf = (name: string): Token | undefined => byName.get(name);

const inDark = ({ is }: Token) => (typeof is === "string" ? is : is.base);
const followers = new Map<string, string[]>();
for (const token of ALL_TOKENS) {
  for (const [, broader] of inDark(token).matchAll(/var\((--lens-[a-z0-9-]+)/g)) {
    followers.set(broader, [...followers.get(broader) ?? [], token.name]);
  }
}
/** How many others take their value from this one, also by way of others. */
export function movedBy(name: string): number {
  const seen = new Set<string>();
  const next = [name];
  while (next.length) {
    for (const follower of followers.get(next.pop()!) ?? []) {
      if (!seen.has(follower)) { seen.add(follower); next.push(follower); }
    }
  }
  return seen.size;
}

/** The look Lens starts from, held on one element instead of the window. */
function startingLook(): string {
  const block = (selector: string, look: "base" | "matte" | "light" | "lightMatte") => {
    const lines = ALL_TOKENS.flatMap(({ name, is }) => {
      const value = typeof is === "string" ? (look === "base" ? is : undefined) : is[look];
      return value === undefined ? [] : [`${name}: ${value};`];
    });
    return `${selector} { ${lines.join(" ")} }`;
  };
  return [
    block(".kb-wear", "base"),
    block('.kb-wear[data-surface="matte"]', "matte"),
    block('.kb-wear[data-theme="light"]', "light"),
    block('.kb-wear[data-theme="light"][data-surface="matte"]', "lightMatte"),
  ].join("\n");
}
export const STARTING_LOOK = `@layer lens-features {\n${startingLook()}\n}`;

function closesTooEarly(css: string): boolean {
  let open = 0;
  for (const char of css) {
    if (char === "{") open += 1;
    else if (char === "}" && --open < 0) return true;
  }
  return false;
}
export function openBracket(css: string): boolean {
  return (css.match(/\{/g)?.length ?? 0) !== (css.match(/\}/g)?.length ?? 0);
}

/** A theme somebody writes on a page. It holds for the pieces that wear it and reaches nothing else, and it loads nothing. */
export function wornBy(id: string, css: string): string {
  const own = css.replace(/@[a-z-]+[^;{]*(;|$)/gi, "").replace(/url\([^)]*\)/gi, "none").replace(/<\/?/g, "").replace(/:root/g, ":scope");
  if (closesTooEarly(own)) return "";
  return `@layer lens-theme { @scope (.kb-wear[data-wears="${id}"]) {\n${own}\n${"}".repeat(Math.max(0, (own.match(/\{/g)?.length ?? 0) - (own.match(/\}/g)?.length ?? 0)))} } }`;
}

/** The first name in a style sheet that is no token of Lens. */
export function unknownToken(css: string): string | null {
  return (css.match(/--[a-z0-9-]+(?=\s*:)/gi) ?? []).find(name => !byName.has(name)) ?? null;
}

/** #rrggbb, with "at n%" for what lets the ground through. Null for what is no colour. */
export function hexOf(value: string): string | null {
  if (!value || /^(initial|inherit)$/.test(value) || !CSS.supports("color", value)) return null;
  const probe = document.createElement("i");
  probe.style.color = `color-mix(in srgb, ${value}, ${value})`;
  document.body.append(probe);
  const said = getComputedStyle(probe).color;
  probe.remove();
  const parts = said.replace(/^color\(srgb/, "").match(/-?[\d.]+(?:e-?\d+)?/g)?.map(Number);
  if (!parts || parts.length < 3) return null;
  const scale = said.startsWith("color(") ? 255 : 1;
  const hex = parts.slice(0, 3).map(part => Math.max(0, Math.min(255, Math.round(part * scale))).toString(16).padStart(2, "0")).join("");
  const alpha = parts[3] ?? 1;
  return `#${hex}${alpha < .995 ? ` at ${Math.round(alpha * 100)}%` : ""}`;
}
