import { useLayoutEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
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

function findScrollContainer(node: HTMLElement | null, includeSelf = false): HTMLElement | null {
  let current = includeSelf ? node : (node?.parentElement ?? null);
  while (current) {
    if (current.clientHeight > 0) {
      const style = window.getComputedStyle(current);
      if (/(auto|scroll|overlay)/.test(style.overflowY)) {
        return current;
      }
    }
    current = current.parentElement;
  }
  return null;
}

export function useActionBoardVirtualList<T extends ActionBoardVirtualEntry>(
  entries: readonly T[],
  options: { enabled?: boolean; overscan?: number; threshold?: number; includeSelf?: boolean } = {},
) {
  const {
    enabled = true,
    overscan = 12,
    threshold = ACTION_BOARD_VIRTUALIZE_THRESHOLD,
    includeSelf = false,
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
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncScrollContainer);
    ro.observe(container);
    let ancestor: HTMLElement | null = container.parentElement;
    for (let depth = 0; ancestor && depth < 4; depth += 1) {
      ro.observe(ancestor);
      ancestor = ancestor.parentElement;
    }
    return () => ro.disconnect();
  }, [enabled, includeSelf]);

  const pendingProbe = shouldTryVirtualize && !probed;
  const virtualize = shouldTryVirtualize && scrollEl !== null;

  const virtualizer = useVirtualizer({
    count: virtualize ? entries.length : 0,
    getScrollElement: () => scrollEl,
    observeElementOffset: observeVirtualElementOffset,
    estimateSize: (index) => entries[index]?.estimatePx ?? 40,
    overscan,
    scrollMargin,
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
