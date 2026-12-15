import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { observeVirtualElementOffset } from "@/lib/observeVirtualElementOffset";

/**
 * Virtualize Action Board lists once visible rows exceed this threshold and a
 * real scrollable container with non-zero layout height is attached (T-1154).
 * Small lists and headless jsdom tests (clientHeight === 0) stay flat so
 * existing DOM queries and small-board rendering remain unchanged.
 */
export const ACTION_BOARD_VIRTUALIZE_THRESHOLD = 60;

export type ActionBoardVirtualEntry = {
  key: string;
  estimatePx: number;
};

function findScrollContainer(node: HTMLElement | null): HTMLElement | null {
  let current = node?.parentElement ?? null;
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
  options: { enabled?: boolean; overscan?: number } = {},
) {
  const { enabled = true, overscan = 12 } = options;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
  const [probed, setProbed] = useState(false);
  const [scrollMargin, setScrollMargin] = useState(0);

  const shouldTryVirtualize = enabled && entries.length > ACTION_BOARD_VIRTUALIZE_THRESHOLD;

  // Probe the nearest scrollable ancestor once on mount (and keep it attached
  // across search filtering so clearing a search back above the threshold
  // virtualizes immediately without flashing thousands of flat rows).
  useLayoutEffect(() => {
    if (!enabled) {
      setScrollEl(null);
      setProbed(true);
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    const found = findScrollContainer(container);
    setScrollEl(found);
    setProbed(true);
    if (!found) return;
    const measureMargin = () => {
      const containerTop = container.getBoundingClientRect().top;
      const scrollTop = found.getBoundingClientRect().top;
      const next = Math.max(0, Math.round(containerTop - scrollTop + found.scrollTop));
      setScrollMargin((prev) => (prev === next ? prev : next));
    };
    measureMargin();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measureMargin);
    ro.observe(found);
    return () => ro.disconnect();
  }, [enabled]);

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

  // Re-measure scroll container if layout attaches after initial mount.
  useEffect(() => {
    if (!enabled || scrollEl !== null) return;
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const probe = () => {
      const found = findScrollContainer(container);
      if (found) setScrollEl(found);
    };
    const ro = new ResizeObserver(probe);
    if (container.parentElement) ro.observe(container.parentElement);
    return () => ro.disconnect();
  }, [enabled, scrollEl]);

  return {
    containerRef,
    pendingProbe,
    virtualize,
    virtualizer,
    scrollMargin,
  };
}
