import { lookCss, NOTHING_OWN } from "@/lib/theme/resolveLook";
import { readThemeFile } from "@/lib/theme/themeFile";
import { SHIPPED } from "@/themes";

const { said, css } = SHIPPED["obsidian-deco"]!;
/** Obsidian Deco as Lens writes it into a window. A page that has not chosen a side and a surface gets the usual ones. */
export function decoSheet(): string {
  const root = document.documentElement;
  root.dataset.theme ??= "dark";
  root.dataset.surface ??= "glass";
  return `${css}\n${lookCss({ themes: [readThemeFile(JSON.stringify(said)).parts], palette: [], own: NOTHING_OWN })}`;
}
