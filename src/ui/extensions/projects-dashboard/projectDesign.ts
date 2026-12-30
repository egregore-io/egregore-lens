import { useQuietLayout } from "@/lib/lensTheme";
import type { Appearance, ThemeTab } from "./projectAppearance";

export const designNames = { deco: "Obsidian Deco", starlight: "Obsidian Starlight" } as const;
export type ProjectDesign = keyof typeof designNames;

export function resolveDesign(value: Appearance, tab: ThemeTab | undefined, lens: ProjectDesign) {
  return (tab && value[tab].design) ?? value.defaults?.design ?? lens;
}

export function useLensDesign(): ProjectDesign {
  return useQuietLayout() ? "deco" : "starlight";
}
