import { useQuietLayout } from "@/lib/lensTheme";
import { useThemeScopeProps, type ThemeAttributes } from "@/ui/design/ThemeScope";

/** The project's own design, else the one Lens has. `theme`: of a project shown here without its own scope around the caller. */
export function useDecoTicket(theme?: ThemeAttributes | null): boolean {
  const scope = useThemeScopeProps();
  const own = (theme ?? scope)["data-pc-design"];
  const lens = useQuietLayout() ? "deco" : "starlight";
  return (own ?? lens) === "deco";
}
