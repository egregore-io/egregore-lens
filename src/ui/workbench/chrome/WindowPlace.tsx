import { setSignsOnly, useLeftRail } from "@/ui/features/left-rail/leftRailPreferences";
import { ThemeView } from "@/ui/theme-views/ThemeView";
import { useThemeViews, WINDOW_MARK } from "@/ui/theme-views/themeViews";
import { EveryTab } from "@/ui/workbench/layout/everyTab";

export type WindowView = Readonly<{
  /** A window of its own for some tabs, without a rail. */
  popout: boolean;
  /** Where the theme names the pages at the edge of the window: the person wants only their signs. */
  signsOnly: boolean;
  setSignsOnly(only: boolean): void;
}>;
const NO_PARTS = {};
const COMPONENTS = { EveryTab };
export type WindowOffer = typeof COMPONENTS;

/**
 * The window itself. What stands in it is never put into the view: a page in the browser, a terminal or an editor that
 * is moved in the document begins anew. So a view lies behind them, and arranges and dresses them with styles:
 * the shell around them names the theme that draws it (`data-window-by-theme`), and
 * `EveryTab` keeps the tab of a pane that has only one, and can say how many stand beside the open one. The parts of the window are
 * `.lens-shell-titlebar`, `.lens-tiled-rail`, `.lens-app-header` (the bar), `.lens-tiled-main`, `.lens-tiled-side`, `.lens-tiled-dock`.
 */
export function WindowPlace({ popout }: Pick<WindowView, "popout">) {
  const given: WindowView = { popout, signsOnly: useLeftRail().signsOnly, setSignsOnly };
  return <ThemeView place="window" given={given} components={COMPONENTS} parts={NO_PARTS}>{null}</ThemeView>;
}

/**
 * What the shell says about its window, and the button in the corner with it: which theme draws it, and `data-window-signs`
 * where there is only room for signs at its edge. A style reads it instead of asking the whole window what it holds.
 */
export function useWindowMark(popout = false) {
  const { views, from } = useThemeViews(), { signsOnly } = useLeftRail(), drawn = Boolean(views.window);
  return { [WINDOW_MARK]: drawn ? from.window : undefined, "data-window-signs": drawn && (signsOnly || popout) ? "" : undefined };
}
