import deco from "./obsidian-deco/theme.json";
import decoCss from "./obsidian-deco/theme.css?raw";
import starlight from "./obsidian-starlight/theme.json";
import deepSea from "./deep-sea/theme.json";
import paper from "./paper/theme.json";

/** The themes that come with Lens. Obsidian Void is the look without a theme. */
export type ShippedTheme = Readonly<{ said: Record<string, unknown>; css?: string; }>;
export const SHIPPED: Readonly<Record<string, ShippedTheme>> = {
  "obsidian-deco": { said: deco, css: decoCss },
  "obsidian-starlight": { said: starlight },
  "deep-sea": { said: deepSea },
  paper: { said: paper },
};
