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

/** Reveal the row and start of its detail, keeping a visible row anchored. */
export function revealScrollDelta(header: Span, detailBottom: number, view: Span): number {
  if (header.top < view.top) return header.top - view.top;
  if (header.bottom < view.bottom) return 0;
  const firstDetailLine = Math.min(detailBottom, header.bottom + 24);
  return Math.min(firstDetailLine - view.bottom, header.top - view.top);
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

/** An inline detail follows its header in the same item. */
export function revealExpanded(region: HTMLElement, smooth: boolean) {
  const header = region.previousElementSibling;
  if (!(header instanceof HTMLElement)) return;
  revealBlock(region, header, smooth);
}

export function revealBlock(block: HTMLElement, header: HTMLElement, smooth: boolean) {
  const scroller = scrollParent(block);
  if (!scroller) return;
  const view = scroller.getBoundingClientRect();
  const headerRect = header.getBoundingClientRect();
  // A standalone editor has no preceding row. Reveal the top of its own header.
  const delta = revealScrollDelta(
    { top: headerRect.top, bottom: header === block ? headerRect.top : headerRect.bottom },
    block.getBoundingClientRect().bottom,
    view,
  );
  if (delta === 0) return;
  if (typeof scroller.scrollBy === "function") scroller.scrollBy({ top: delta, behavior: smooth ? "smooth" : "auto" });
  else scroller.scrollTop += delta;
}
