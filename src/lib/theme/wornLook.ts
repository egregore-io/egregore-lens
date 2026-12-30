import { useSyncExternalStore } from "react";
import type { ThemeLook } from "@/runtime/implementations/tauriDomains";
import { injectCascadeLayerCss } from "../cascadeCss";
import type { LayoutName } from "../lensTheme";
import { TOKENS } from "@/ui/design/tokens/tokenRegistry";
import { readThemeFile, sidesOf, type Part, type SideName, type SurfaceName } from "./themeFile";
import { lookCss, NOTHING_OWN, resolveLook, type OwnLook } from "./resolveLook";

const STYLE = "lens-theme-css";
const KNOWN: ReadonlySet<string> = new Set(Object.values(TOKENS).flat().map((token) => token.name));

/** The tokens that a style sheet from before sets for the whole window. Its other rules stay in the style sheet. */
export function partsOfCss(css: string): Part[] {
  const parts: (Part & { weight: number })[] = [];
  for (const [, selectors, body] of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const values = new Map([...body!.matchAll(/(--lens-[\w-]+)\s*:\s*([^;]+)/g)].filter(([, name]) => KNOWN.has(name!)).map(([, name, value]) => [name!.slice(7), value!.trim()] as const));
    if (!values.size) continue;
    for (const selector of selectors!.split(",").map((one) => one.trim())) {
      if (!/^:root(\[data-(theme|surface)="\w+"\])*$/.test(selector)) continue;
      const side = /data-theme="(dark|light)"/.exec(selector)?.[1] as SideName | undefined, surface = /data-surface="(glass|matte)"/.exec(selector)?.[1] as SurfaceName | undefined;
      parts.push({ side, surface, values, weight: Number(Boolean(side)) + Number(Boolean(surface)) });
    }
  }
  return parts.sort((a, b) => a.weight - b.weight);
}

type Worn = Readonly<{ layout: LayoutName;  themes: readonly (readonly Part[])[]; palette: readonly Part[]; css: string; says: readonly string[]; sides: readonly SideName[] }>;
const NOTHING: Worn = { layout: "classic", themes: [], palette: [], css: "", says: [], sides: ["dark", "light"] };
const listeners = new Set<() => void>();
let worn = NOTHING;
let own: OwnLook = NOTHING_OWN;
let written: string | null = null;
let looks = 0;

function read(look: ThemeLook | null): Worn {
  if (!look) return NOTHING;
  const themes = look.themes.map(({ id, said, css }) => ({ id, css, file: said === null ? null : readThemeFile(said), old: partsOfCss(css) }));
  const palette = look.palette === null ? null : readThemeFile(look.palette);
  const top = themes[themes.length - 1]?.file;
  // The theme nearest to the top that names one decides.
  const layout = themes.map(({ file }) => file?.said.layout).filter((name) => name === "quiet" || name === "classic").pop() ?? "classic";
  return {
    layout, themes: themes.map(({ file, old }) => [...file?.parts ?? [], ...old]), palette: palette?.parts ?? [], css: themes.map(({ css }) => css).filter(Boolean).join("\n\n"),
    says: [...themes.flatMap(({ id, file }) => file?.says.map((what) => `${id}: ${what}`) ?? []), ...palette?.says ?? []], sides: top ? sidesOf(top) : ["dark", "light"],
  };
}

/** The one place that writes the look of a window. */
function write() {
  const css = [worn.css, lookCss({ themes: worn.themes, palette: worn.palette, own })].filter(Boolean).join("\n\n");
  if (css === written) return;
  written = css;
  injectCascadeLayerCss(STYLE, "lens-theme", css || null);
  // Drawings that read their colours once look here for when to read them again.
  document.documentElement.dataset.lensLook = String(++looks);
}

/** Puts a theme and a palette on. Null is Obsidian Void in its own colours. */
export function wearLook(look: ThemeLook | null): void {
  worn = read(look);
  document.documentElement.dataset.lensLayout = worn.layout;
  write();
  listeners.forEach((tell) => tell());
}
/** Lays on top what the person changed. */
export function wearOwn(next: OwnLook): void {
  if (JSON.stringify(next) === JSON.stringify(own)) return;
  own = next;
  write();
  listeners.forEach((tell) => tell());
}

/** The value that counts now, as `#rrggbb` where it is one. */
export function wornValue(name: string, side: SideName, surface: SurfaceName): string | undefined {
  return resolveLook({ themes: worn.themes, palette: worn.palette, own }, side, surface).get(name);
}
const subscribe = (tell: () => void) => { listeners.add(tell); return () => void listeners.delete(tell); };
/** The same, and again whenever the look changes. */
export const useWornValue = (name: string, side: SideName, surface: SurfaceName) => useSyncExternalStore(subscribe, () => wornValue(name, side, surface), () => undefined);
/** What is wrong in the files of the look that is on. */
export const useLookSays = (): readonly string[] => useSyncExternalStore(subscribe, () => worn.says, () => NOTHING.says);
