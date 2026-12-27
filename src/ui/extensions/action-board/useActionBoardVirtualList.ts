import { useLayoutEffect, useRef, useState } from "react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { observeVirtualElementOffset } from "@/lib/observeVirtualElementOffset";

/**
 * Virtualize Action Board lists once visible rows exceed this threshold and a
 * real scrollable container with non-zero layout height is attached.
 * Small lists and headless jsdom tests (clientHeight === 0) stay flat so
 * existing DOM queries and small-board rendering remain unchanged.
 */
export const ACTION_BOARD_VIRTUALIZE_THRESHOLD = 60;

export type ActionBoardVirtualEntry = {
  key: string;
  estimatePx: number;
};

/**
 * The element whose own scrolling moves the list. A box may be allowed to
 * scroll and still be as tall as all it holds, because something around it
 * scrolls instead: counted against such a box, every row would be in view and
 * all of them would be drawn. So the nearest one that holds more than it shows
 * comes first; where nothing is cut off, the nearest that could scroll.
 */
function findScrollContainer(node: HTMLElement | null, includeSelf = false): HTMLElement | null {
  let current = includeSelf ? node : (node?.parentElement ?? null);
  let nearest: HTMLElement | null = null;
  while (current) {
    if (current.clientHeight > 0 && /(auto|scroll|overlay)/.test(window.getComputedStyle(current).overflowY)) {
      if (current.scrollHeight > current.clientHeight + 1) return current;
      nearest ??= current;
    }
    current = current.parentElement;
  }
  return nearest;
}

export function useActionBoardVirtualList<T extends ActionBoardVirtualEntry>(
  entries: readonly T[],
  options: { enabled?: boolean; overscan?: number; threshold?: number; includeSelf?: boolean; keep?: readonly (string | null | undefined)[] } = {},
) {
  const {
    enabled = true,
    overscan = 12,
    threshold = ACTION_BOARD_VIRTUALIZE_THRESHOLD,
    includeSelf = false,
    keep,
  } = options;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
  const [probed, setProbed] = useState(false);
  const [scrollMargin, setScrollMargin] = useState(0);

  const shouldTryVirtualize = enabled && entries.length > threshold;

  // Probe the nearest scrollable container on mount and re-probe when container
  // layout resizes across CSS @container breakpoints (e.g. board-library 56rem
  // promoting `.ab-library-list` to `overflow: auto`).
  useLayoutEffect(() => {
    if (!enabled) {
      setScrollEl(null);
      setProbed(true);
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    // Nothing is drawn before the first look, so the list's height is stood in for.
    const standIn = shouldTryVirtualize && !container.querySelector("[data-index]") ? document.createElement("div") : null;
    if (standIn) {
      standIn.style.flex = "none";
      standIn.style.blockSize = `${entries.reduce((sum, entry) => sum + entry.estimatePx, 0)}px`;
      container.append(standIn);
    }
    let activeScrollEl: HTMLElement | null = null;
    const syncScrollContainer = () => {
      const found = findScrollContainer(container, includeSelf);
      if (found !== activeScrollEl) {
        activeScrollEl = found;
        setScrollEl(found);
      }
      setProbed(true);
      if (!found) {
        setScrollMargin((prev) => (prev === 0 ? prev : 0));
        return;
      }
      if (found === container) {
        setScrollMargin((prev) => (prev === 0 ? prev : 0));
        return;
      }
      const containerTop = container.getBoundingClientRect().top;
      const scrollTop = found.getBoundingClientRect().top;
      const next = Math.max(0, Math.round(containerTop - scrollTop + found.scrollTop));
      setScrollMargin((prev) => (prev === next ? prev : next));
    };
    syncScrollContainer();
    standIn?.remove();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncScrollContainer);
    ro.observe(container);
    let ancestor: HTMLElement | null = container.parentElement;
    // Up to what scrolls: what grows above the list moves it down in there.
    for (let depth = 0, within = true; ancestor && (within || depth < 4); depth += 1) {
      ro.observe(ancestor);
      within &&= ancestor !== activeScrollEl;
      ancestor = ancestor.parentElement;
    }
    return () => ro.disconnect();
  }, [enabled, includeSelf, shouldTryVirtualize]);

  const pendingProbe = shouldTryVirtualize && !probed;
  const virtualize = shouldTryVirtualize && scrollEl !== null;

  const virtualizer = useVirtualizer({
    count: virtualize ? entries.length : 0,
    getScrollElement: () => scrollEl,
    observeElementOffset: observeVirtualElementOffset,
    estimateSize: (index) => entries[index]?.estimatePx ?? 40,
    overscan,
    scrollMargin,
    // What is being dragged or written in stays, however far it is scrolled away.
    rangeExtractor: (range) => {
      const shown = defaultRangeExtractor(range);
      const kept = (keep ?? []).map((key) => (key ? entries.findIndex((entry) => entry.key === key) : -1))
        .filter((index) => index >= 0 && !shown.includes(index));
      return kept.length ? [...new Set([...shown, ...kept])].sort((a, b) => a - b) : shown;
    },
    measureElement: (el) => el?.getBoundingClientRect().height ?? 0,
    getItemKey: (index) => entries[index]?.key ?? index,
  });

  return {
    containerRef,
    pendingProbe,
    virtualize,
    virtualizer,
    scrollMargin,
  };
}
