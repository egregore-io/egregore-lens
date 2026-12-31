import type { LaidOnce, Places } from "@/ui/design/motion/laidOnce";

/** The row at the top of a pane, with its tabs and tools. */
export const HEAD = ".lens-surface-frame-row";
const STRIP = ".lens-header-side-slot";
const TABS = ".lens-header-side-tab-area";
/** What holds on to the right end of the tabs of the side. */
const TOOLS = ".lens-header-rail-seat";

export const sideStrip = (page: Document) => page.querySelector<HTMLElement>(STRIP);

/** Tabs hold on to one end of a head and tools to the other: each goes its own way. How far each of them stood away. */
export function headWays(laid: LaidOnce, element: Element, stood: Places, stands: Places): [Element, number][] {
  const whole = !(element instanceof HTMLElement && element.matches(HEAD)) || Math.abs(stood.get(element)!.width - stands.get(element)!.width) < 1;
  if (!whole) laid.restyle(element, "overflow", "visible");
  return (whole ? [element] : [...element.children]).flatMap((piece) => {
    const [from, to] = [stood.get(piece), stands.get(piece)];
    return from && to ? [[piece, from.left - to.left]] : [];
  });
}

/** The side has another left edge: its tabs go with it, the tools at their end stay where they are. */
export function carryTabs(laid: LaidOnce, strip: HTMLElement, away: number, timing: KeyframeAnimationOptions) {
  const tabs = strip.querySelector<HTMLElement>(TABS);
  if (!tabs) return;
  for (let around: HTMLElement | null = tabs; around; around = around === strip ? null : around.parentElement) {
    laid.restyle(around, "contain", "layout style");
    laid.restyle(around, "overflow", "visible");
  }
  laid.carry(tabs, [away, 0], [0, 0], timing);
  const tools = tabs.querySelector(TOOLS);
  if (tools) laid.carry(tools, [-away, 0], [0, 0], timing);
}
