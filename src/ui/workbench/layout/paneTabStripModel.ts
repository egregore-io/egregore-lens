import type { PaneEdge } from "@/ui/workbench/protocol/paneTabs";

/** The drag payload type of a pane tab (the surface id). Only work-area panes
 * accept it; the left rail refuses it (the rail is navigation, not a pane). */
export const PANE_TAB_MIME = "application/x-lens-pane-tab";

export function isPaneTabDrag(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  return Array.from(dataTransfer.types ?? []).includes(PANE_TAB_MIME);
}

/**
 * The left rail's capture-phase guard: a dragged tab never lands in the rail
 * (navigation, not a pane). Its drag events stop before any rail row's own
 * drop handling, and the drop is refused. Other drags pass untouched.
 */
export function refusePaneTabDrop(event: {
  dataTransfer: DataTransfer | null;
  stopPropagation(): void;
}): void {
  if (!event.dataTransfer || !isPaneTabDrag(event.dataTransfer)) return;
  event.stopPropagation();
  event.dataTransfer.dropEffect = "none";
}

/**
 * Which tabs fit in the strip (narrow-v3): tabs in order while they fit; when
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

export type PaneDropZone = PaneEdge | "center";

/**
 * T-910 r2 (Owner: "tabbing in the center panel should have intent, and it
 * shouldn't be by default"): how long a dragged tab must rest over a pane's
 * body before that body takes it as a tab. A drop on the pane's tab strip
 * needs no wait; the edge split zones answer at once.
 */
export const TAB_DROP_DWELL_MS = 600;

/**
 * Where over a pane a dragged tab would land: within `edgeFraction` of an
 * edge it splits the pane that way, otherwise it joins the pane's tabs.
 */
export function paneDropZoneAt(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
  edgeFraction = 0.25,
): PaneDropZone {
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

/** The strip index a drop at `clientX` over a tab means (before or after it). */
export function tabDropIndex(
  tabRect: { left: number; width: number },
  tabIndex: number,
  clientX: number,
): number {
  return clientX < tabRect.left + tabRect.width / 2 ? tabIndex : tabIndex + 1;
}

// T-910 r2: whether a pane tab is being dragged right now (so the main pane,
// which shows no strip with one thing, shows it as a drop target).
let tabDragActive = false;
const tabDragListeners = new Set<() => void>();

function setTabDragActive(active: boolean): void {
  if (tabDragActive === active) return;
  tabDragActive = active;
  for (const listener of tabDragListeners) listener();
}

/** A pane tab drag started; it ends at the window's next dragend or drop. */
export function beginPaneTabDrag(): void {
  if (tabDragActive) return;
  const end = () => {
    window.removeEventListener("dragend", end, true);
    window.removeEventListener("drop", end, true);
    setTabDragActive(false);
  };
  window.addEventListener("dragend", end, true);
  window.addEventListener("drop", end, true);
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
