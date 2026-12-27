import { paneSplittingEnabled } from "@/lib/buildFeatures";
import type { PaneEdge } from "@/ui/workbench/protocol/paneTabs";
import { currentWindowId } from "@/stores/workbench/windows/osWindows";

/** The drag payload type of a pane tab (the surface id). Only work-area panes
 * accept it; the left rail refuses it (the rail is navigation, not a pane). */
export const PANE_TAB_MIME = "application/x-lens-pane-tab";

/** (story 4): a tab drag also names its OS window (a drag type is readable
 * while dragging, its data is not), so another window's panes do not take it: dropped
 * outside its own window, a tab pops out instead. */
export const PANE_TAB_WINDOW_MIME_PREFIX = "application/x-lens-pane-tab-window-";

export function paneTabWindowMime(windowId: string): string {
  return `${PANE_TAB_WINDOW_MIME_PREFIX}${windowId.toLowerCase()}`;
}

export function isPaneTabDrag(
  dataTransfer: DataTransfer | null | undefined,
  windowId: string = currentWindowId(),
): boolean {
  if (!dataTransfer) return false;
  const types = Array.from(dataTransfer.types ?? []);
  if (!types.includes(PANE_TAB_MIME)) return false;
  const tagged = types.filter((type) => type.startsWith(PANE_TAB_WINDOW_MIME_PREFIX));
  return tagged.length === 0 || tagged.includes(paneTabWindowMime(windowId));
}

/** Where a tab dragged out of the window was let go: outside the window's viewport, with
 * nothing taking the drop. Then it pops out to a new OS window there (popout design A). */
export function droppedOutsideWindow(
  event: { clientX: number; clientY: number; dataTransfer: DataTransfer | null },
  viewport: { width: number; height: number },
): boolean {
  if (event.dataTransfer && event.dataTransfer.dropEffect !== "none") return false;
  const { clientX: x, clientY: y } = event;
  return x < 0 || y < 0 || x > viewport.width || y > viewport.height;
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

/** The strip index a drop at `clientX` over a tab means (before or after it). */
export function tabDropIndex(
  tabRect: { left: number; width: number },
  tabIndex: number,
  clientX: number,
): number {
  return clientX < tabRect.left + tabRect.width / 2 ? tabIndex : tabIndex + 1;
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

/** Also for a drag whose end never came: its tab left the page while it ran. */
export function endPaneTabDrag(): void {
  window.removeEventListener("dragend", endPaneTabDrag, true);
  window.removeEventListener("drop", endPaneTabDrag, true);
  setTabDragActive(false);
}

/** A pane tab drag started; it ends at the window's next dragend or drop. */
export function beginPaneTabDrag(): void {
  if (tabDragActive) return;
  window.addEventListener("dragend", endPaneTabDrag, true);
  window.addEventListener("drop", endPaneTabDrag, true);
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
