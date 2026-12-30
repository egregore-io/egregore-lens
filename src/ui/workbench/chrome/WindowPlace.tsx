import { ThemeView, useDrawnByTheme } from "@/ui/theme-views/ThemeView";

export type WindowView = Readonly<{
  /** A window of its own for some tabs, without a rail. */
  popout: boolean;
}>;
const NONE = {};

/**
 * The window itself. What stands in it is never put into the view: a page in the browser, a terminal or an editor that
 * is moved in the document begins anew. So a view lies behind them, and arranges and dresses them with styles:
 * the shell around them says `data-window-by-theme` as long as a theme draws it. Its parts are
 * `.lens-shell-titlebar`, `.lens-tiled-rail`, `.lens-app-header` (the bar), `.lens-tiled-main`, `.lens-tiled-side`, `.lens-tiled-dock`.
 */
export function WindowPlace({ popout }: WindowView) {
  return <ThemeView place="window" given={{ popout }} components={NONE} parts={NONE}>{null}</ThemeView>;
}

/** The mark of the shell this stands in. A style reads it instead of asking the whole window what it holds. */
export const useWindowMark = () => ({ "data-window-by-theme": useDrawnByTheme("window") || undefined });
