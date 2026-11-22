import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * How long a task takes to expand or collapse in place: the shared standard
 * duration (`--lens-duration-standard`), which the stylesheet's transition uses.
 */
export const EXPAND_MS = 180;

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function motionQuery(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  return window.matchMedia(REDUCED_MOTION);
}

function subscribeMotion(notify: () => void) {
  const query = motionQuery();
  if (!query || typeof query.addEventListener !== "function") return () => undefined;
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

/** Motion is allowed only where the window can say so and does not prefer reduced motion. */
const readAnimate = () => {
  const query = motionQuery();
  return query !== null && !query.matches;
};

/** Whether an in-place expansion animates: false under prefers-reduced-motion (and with no media queries). */
export function useExpandMotion(): boolean {
  return useSyncExternalStore(subscribeMotion, readAnimate, () => false);
}

/**
 * A row's task, expanded in place: a region directly after the row, its rows
 * growing from 0fr to 1fr (the rail's collapse pattern) and back. Closing, it
 * stays mounted while it collapses, out of the accessibility tree and inert,
 * then is removed. Already open when mounted (the panel returning), it
 * shows at once; without motion it opens and closes at once.
 */
export function ExpandInPlace({
  open,
  animate,
  id,
  labelledBy,
  className,
  children,
}: {
  open: boolean;
  animate: boolean;
  id: string;
  labelledBy: string;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLElement | null>(null);
  const [wasOpen, setWasOpen] = useState(open);
  const [present, setPresent] = useState(open);
  const [shown, setShown] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    setPresent(open || animate);
    setShown(open && !animate);
  }

  // Opening: the closed rows are laid out first, so the change animates.
  useLayoutEffect(() => {
    if (!open || shown) return;
    ref.current?.getBoundingClientRect();
    setShown(true);
  }, [open, shown]);

  // Collapsed: removed once the rows have closed.
  useEffect(() => {
    if (open || !present) return;
    const timer = window.setTimeout(() => setPresent(false), EXPAND_MS + 40);
    return () => window.clearTimeout(timer);
  }, [open, present]);

  useLayoutEffect(() => {
    if (ref.current) ref.current.inert = !open;
  }, [open, present]);

  if (!open && !present) return null;
  return (
    <section
      ref={ref}
      id={id}
      aria-labelledby={labelledBy}
      aria-hidden={open ? undefined : true}
      tabIndex={-1}
      className={cn("lens-project-action-expand", animate && "lens-project-action-expand-animated", className)}
      data-open={shown ? "true" : "false"}
    >
      <div className="lens-project-action-expand-inner">{children}</div>
    </section>
  );
}

type Span = Readonly<{ top: number; bottom: number }>;

/**
 * How far to scroll a view so an expanded block shows: its header (the row)
 * stays in view and as much of the block as fits. Never scrolls the header
 * past the view's top; a header above or below the view is brought back.
 */
export function revealScrollDelta(block: Span, view: Span): number {
  if (block.top < view.top) return block.top - view.top;
  const overflow = block.bottom - view.bottom;
  if (overflow <= 0) return 0;
  return Math.min(overflow, block.top - view.top);
}

function scrollParent(node: HTMLElement): HTMLElement | null {
  for (let current = node.parentElement; current; current = current.parentElement) {
    const { overflowY } = window.getComputedStyle(current);
    if ((overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") && current.scrollHeight > current.clientHeight) {
      return current;
    }
  }
  return null;
}

/**
 * Scrolls the nearest scrolling ancestor the least it needs so the region's
 * header (the element before it) and as much of its block (the region's
 * parent) as fits are in view.
 */
export function revealExpanded(region: HTMLElement, smooth: boolean) {
  const block = region.parentElement;
  const header = region.previousElementSibling;
  if (!block || !(header instanceof HTMLElement)) return;
  revealBlock(block, header, smooth);
}

export function revealBlock(block: HTMLElement, header: HTMLElement, smooth: boolean) {
  const scroller = scrollParent(block);
  if (!scroller) return;
  const view = scroller.getBoundingClientRect();
  const delta = revealScrollDelta(
    { top: header.getBoundingClientRect().top, bottom: block.getBoundingClientRect().bottom },
    { top: view.top, bottom: view.bottom },
  );
  if (delta === 0) return;
  if (typeof scroller.scrollBy === "function") scroller.scrollBy({ top: delta, behavior: smooth ? "smooth" : "auto" });
  else scroller.scrollTop += delta;
}
