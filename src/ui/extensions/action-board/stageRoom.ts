import { createContext, useContext, useLayoutEffect, useState, type RefObject } from "react";

/** The least width of an open stage, in rem, when a theme asks for one. At 0 as many stand open as the person opened. */
export const StageRoom = createContext(0);
/** The width of a closed stage and of the button that adds one, in rem. */
export const CLOSED_STAGE = 3.625, STAGE_ADD = 2.5;

/** How many stages can stand open side by side, when the others are closed. One always does. */
export const stagesThatFit = (width: number, stages: number, room: number, strip: number, gap: number, add: number): number =>
  Math.max(1, Math.floor((width - add - stages * strip - (stages - (add ? 0 : 1)) * gap) / (room - strip)));

type Wish = { status: string; /** It is being worked in right now. */ held: boolean; needs: number; tickets: number };
/** The stages that stay open when not all can: what is worked in, what was opened last, what needs the person, and an empty one last. */
export function openStages(wishes: readonly Wish[], fit: number, lately: readonly string[]): ReadonlySet<string> {
  const late = (status: string) => { const at = lately.indexOf(status); return at < 0 ? lately.length : at; };
  const first = [...wishes].sort((a, b) => Number(b.held) - Number(a.held) || late(a.status) - late(b.status)
    || Number(b.needs > 0) - Number(a.needs > 0) || Number(b.tickets > 0) - Number(a.tickets > 0));
  return new Set(first.slice(0, fit).map(({ status }) => status));
}

/** How many stages fit on the board as wide as it is now. Null until it was measured. */
export function useStagesThatFit(grid: RefObject<HTMLElement | null>, stages: number, add: boolean): number | null {
  const room = useContext(StageRoom);
  const [fit, setFit] = useState<number | null>(null);
  useLayoutEffect(() => {
    const board = grid.current, page = board?.parentElement;
    if (!room || !board || !page) return;
    const measure = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16, look = getComputedStyle(board);
      const width = page.clientWidth - (parseFloat(look.paddingLeft) || 0) - (parseFloat(look.paddingRight) || 0);
      setFit(page.clientWidth ? stagesThatFit(width, stages, room * rem, CLOSED_STAGE * rem, parseFloat(look.columnGap) || 0, add ? STAGE_ADD * rem : 0) : Infinity);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const size = new ResizeObserver(measure);
    size.observe(page);
    return () => size.disconnect();
  }, [grid, stages, add, room]);
  return room ? fit : Infinity;
}
