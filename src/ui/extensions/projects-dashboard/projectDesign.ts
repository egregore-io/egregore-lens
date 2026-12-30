import { useLookFamily, type LookFamily } from "@/lib/lensTheme";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import type { Appearance, ThemeTab } from "./projectAppearance";

export const designNames = { deco: "Obsidian Deco", starlight: "Obsidian Starlight" } as const;
/** Whose pictures a project wears. Its layouts are the same in both. */
export type ProjectDesign = LookFamily;

export function resolveDesign(value: Appearance, tab: ThemeTab | undefined, lens: ProjectDesign) {
  return (tab && value[tab].design) ?? value.defaults?.design ?? lens;
}

/** The pictures to draw here: the project's own choice, else those of the theme. */
export function usePictureFamily(): ProjectDesign {
  const own = useThemeScopeProps()["data-pc-design"];
  const lens = useLookFamily();
  return own === "deco" || own === "starlight" ? own : lens;
}
