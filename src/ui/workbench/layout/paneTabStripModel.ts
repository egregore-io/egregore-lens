import { paneSplittingEnabled } from "@/lib/buildFeatures";
import type { PaneEdge } from "@/ui/workbench/protocol/paneTabs";

/**
 * Which tabs fit in the strip (narrow design): tabs in order while they fit; when
 * they do not all fit, room is kept for the "⋯ n more" button and the active
 * tab is always shown (the last fitting tab gives way to it).
 */
export function computeTabOverflow(
  widths: readonly number[],
  activeIndex: number,
  available: number,
  moreWidth: number,
  gap = 3,
): { visible: number[]; hidden: number[] } {
  const all = widths.map((_, index) => index);
  if (widths.length === 0) return { visible: [], hidden: [] };
  const total = widths.reduce((sum, width) => sum + width, 0) + gap * (widths.length - 1);
  if (available <= 0 || total <= available) return { visible: all, hidden: [] };
  const budget = Math.max(0, available - moreWidth - gap);
  const visible: number[] = [];
  let used = 0;
  for (const index of all) {
    const add = widths[index]! + (visible.length > 0 ? gap : 0);
    if (used + add > budget) break;
    visible.push(index);
    used += add;
  }
  if (activeIndex >= 0 && activeIndex < widths.length && !visible.includes(activeIndex)) {
    const activeWidth = widths[activeIndex]!;
    while (visible.length > 0 && used + activeWidth + gap > budget) {
      const dropped = visible.pop()!;
      used -= widths[dropped]! + (visible.length > 0 ? gap : 0);
    }
    visible.push(activeIndex);
    visible.sort((a, b) => a - b);
  }
  return { visible, hidden: all.filter((index) => !visible.includes(index)) };
}

/** Where only a few tabs have a place: the open one, and so many of the others from the end, where new ones come in. */
export function openAndLastTabs(count: number, activeIndex: number, others: number): { visible: number[]; hidden: number[] } {
  const rest = Array.from({ length: count }, (_, index) => index).filter((index) => index !== activeIndex);
  const hidden = rest.slice(0, Math.max(0, rest.length - others));
  return { visible: Array.from({ length: count }, (_, index) => index).filter((index) => !hidden.includes(index)), hidden };
}

export type PaneDropZone = PaneEdge | "center";

/**
 * (Operator: "tabbing in the center panel should have intent, and it
 * shouldn't be by default"): how long a dragged tab must rest over a pane's
 * body before that body takes it as a tab. A drop on the pane's tab strip
 * needs no wait; the edge split zones answer at once.
 */
export const TAB_DROP_DWELL_MS = 600;

/**
 * Where over a pane a dragged tab would land: within `edgeFraction` of an
 * edge it splits the pane that way, otherwise it joins the pane's tabs.
 * Where panes do not split, an edge counts as the centre.
 */
export function paneDropZoneAt(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
  edgeFraction = 0.25,
  splitting = paneSplittingEnabled,
): PaneDropZone {
  if (!splitting) return "center";
  if (rect.width <= 0 || rect.height <= 0) return "center";
  const x = (clientX - rect.left) / rect.width;
  const y = (clientY - rect.top) / rect.height;
  const distances: [PaneEdge, number][] = [
    ["left", x],
    ["right", 1 - x],
    ["top", y],
    ["bottom", 1 - y],
  ];
  const [edge, distance] = distances.reduce((best, next) => (next[1] < best[1] ? next : best));
  return distance < edgeFraction ? edge : "center";
}

// whether a pane tab is being dragged right now (so the main pane,
// which shows no strip with one thing, shows it as a drop target).
let tabDragActive = false;
const tabDragListeners = new Set<() => void>();

function setTabDragActive(active: boolean): void {
  if (tabDragActive === active) return;
  tabDragActive = active;
  for (const listener of tabDragListeners) listener();
}

export function endPaneTabDrag(): void {
  setTabDragActive(false);
}

export function beginPaneTabDrag(): void {
  setTabDragActive(true);
}

export function isPaneTabDragActive(): boolean {
  return tabDragActive;
}

export function subscribePaneTabDrag(listener: () => void): () => void {
  tabDragListeners.add(listener);
  return () => {
    tabDragListeners.delete(listener);
  };
}
