import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useWidthFoldLevel } from "@/ui/workbench/frame/widthFoldLevel";

/**
 * T-969 / T-910 story 2 (a tab owns its chat): every chat tab wears the full
 * composer wherever it sits (main, bottom pane, side, pop-out): terminal door
 * (or runtime mode), Brief, context ring and project picker. Nothing is
 * dropped by placement.
 *
 * Only the host's own width folds anything, and only into the composer's
 * More menu (approved narrow-v4):
 *   level 1: the project picker (and its working folder) moves into More;
 *   level 2: the terminal door (or runtime mode) and Commands move too.
 * The Brief, the context ring and Send never fold. The width is the host's
 * own (the composer column), never the window's or the placement's; it is
 * measured by the same fold hook as the surface frame row.
 */
export type ComposerFoldLevel = 0 | 1 | 2;

/** At or below this host width the project folds into More. */
export const COMPOSER_PROJECT_FOLD_MAX_WIDTH = 640;
/** At or below this host width the terminal door and Commands fold too. */
export const COMPOSER_DOOR_FOLD_MAX_WIDTH = 560;

export function composerFoldLevelForWidth(width: number): ComposerFoldLevel {
  if (width <= 0) return 0;
  if (width <= COMPOSER_DOOR_FOLD_MAX_WIDTH) return 2;
  if (width <= COMPOSER_PROJECT_FOLD_MAX_WIDTH) return 1;
  return 0;
}

/** The fold level of a measured composer host (0 while unmeasured). */
export function useComposerFoldLevel(element: HTMLElement | null): ComposerFoldLevel {
  return useWidthFoldLevel(element, composerFoldLevelForWidth);
}

export type ComposerHostValue = {
  /** How far this host folds its session controls into More. */
  foldLevel: ComposerFoldLevel;
  /** A full composer with a More menu is mounted in this host. Controls that
   *  live outside the composer row (the project picker) fold only then, so a
   *  host whose composer has no More menu never loses them. */
  overflowMounted: boolean;
  registerOverflow(): () => void;
};

const ComposerHostContext = createContext<ComposerHostValue | null>(null);

export function useComposerHost(): ComposerHostValue | null {
  return useContext(ComposerHostContext);
}

/** The session host's composer column: measures itself and tells the
 *  composer and its scope row how far to fold. */
export function useComposerHostValue(element: HTMLElement | null): ComposerHostValue {
  const foldLevel = useComposerFoldLevel(element);
  const [overflowCount, setOverflowCount] = useState(0);
  const registerOverflow = useCallback(() => {
    setOverflowCount((count) => count + 1);
    return () => setOverflowCount((count) => count - 1);
  }, []);
  return useMemo(
    () => ({ foldLevel, overflowMounted: overflowCount > 0, registerOverflow }),
    [foldLevel, overflowCount, registerOverflow],
  );
}

export function ComposerHostProvider({
  value,
  children,
}: {
  value: ComposerHostValue;
  children: ReactNode;
}) {
  return <ComposerHostContext.Provider value={value}>{children}</ComposerHostContext.Provider>;
}
