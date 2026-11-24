import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { KANBAN_STATUSES, statusLabel, type ActionItem, type ActionStatus } from "./actionBoardModel";
import type { useActionCardDrag } from "./useActionCardDrag";

const STRIP_REM = 2;
const CARD_MIN_REM = 11;

type Column = { status: ActionStatus; items: ActionItem[] };

export function statusColumns(rows: readonly ActionItem[]): Column[] {
  return KANBAN_STATUSES.map(status => ({ status, items: rows.filter(row => row.status === status) }));
}

// Each snap position starts a page of complete columns. Only the occupied
// columns split the space left after its empty strips. Keep DOM keys stable
// across a resize so a focused control or an open editor stays mounted.
function columnPages<C extends Column>(columns: C[], widthRem: number) {
  const pages: C[][] = [];
  let used = 0;
  for (const column of columns) {
    const cost = column.items.length ? CARD_MIN_REM : STRIP_REM;
    if (!pages.length || used + cost > widthRem) {
      pages.push([]);
      used = 0;
    }
    pages[pages.length - 1].push(column);
    used += cost;
  }
  return pages;
}

export function BoardColumnsViewport<C extends Column>({ columns, columnProps, openId, className, columnClassName, children }: {
  columns: C[];
  columnProps: ReturnType<typeof useActionCardDrag>["columnProps"];
  openId?: string | null;
  className: string;
  columnClassName: string;
  children(column: C): ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [widthRem, setWidthRem] = useState(Infinity);
  const pages = columnPages(columns, widthRem);
  const overflow = pages.length > 1;

  useLayoutEffect(() => {
    const lane = ref.current!;
    const frames: HTMLElement[] = [];
    for (let parent = lane.parentElement; parent; parent = parent.parentElement) {
      if (/^(auto|scroll|overlay|hidden|clip)$/.test(getComputedStyle(parent).overflowY)) frames.push(parent);
    }
    function update() {
      const bounds = lane.getBoundingClientRect();
      let visibleTop = 0;
      let visibleBottom = window.innerHeight;
      for (const frame of frames) {
        const top = frame.getBoundingClientRect().top + frame.clientTop;
        visibleTop = Math.max(visibleTop, top);
        visibleBottom = Math.min(visibleBottom, top + frame.clientHeight);
      }
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      if (lane.clientWidth) setWidthRem(lane.clientWidth / rem);
      lane.style.setProperty("--board-available-height", `${Math.max(0, visibleBottom - Math.max(visibleTop, bounds.top))}px`);
      lane.style.setProperty("--board-visible-top", `${Math.max(0, visibleTop - bounds.top)}px`);
      lane.style.setProperty("--board-visible-bottom", `${Math.max(0, bounds.top + lane.clientHeight - visibleBottom)}px`);
      const frame = lane.parentElement!;
      frame.dataset.moreLeft = String(lane.scrollLeft > 1);
      frame.dataset.moreRight = String(lane.scrollLeft + lane.clientWidth < lane.scrollWidth - 1);
    }
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(lane);
    lane.addEventListener("scroll", update, { passive: true });
    for (const frame of frames) {
      frame.addEventListener("scroll", update, { passive: true });
      observer?.observe(frame);
    }
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      lane.removeEventListener("scroll", update);
      for (const frame of frames) frame.removeEventListener("scroll", update);
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [pages.length]);

  return (
    <div className="lens-board-columns-frame" data-overflow={overflow}>
      <div ref={ref} className={`lens-board-columns-viewport ${className}`} data-pages={pages.length}
        tabIndex={0} role="region" aria-label="Status columns">
        <div className="lens-board-column-track">
          {pages.flatMap(page => {
            const entries = page.map(column => {
              const drop = columnProps(column.status);
              return { column, drop, collapsed: !column.items.length && !drop["data-drag-over"] };
            });
            const strips = entries.filter(entry => entry.collapsed).length;
            const occupied = page.filter(column => column.items.length > 0).length;
            const hasDropTarget = occupied + strips < page.length;
            // Keep the drop target under the pointer on the same page. Grow
            // into spare width first, preserving space for neighboring cards.
            const spare = widthRem - strips * STRIP_REM - occupied * CARD_MIN_REM;
            const targetWidth = hasDropTarget ? Math.min(CARD_MIN_REM, Math.max(4, spare)) : 0;
            const reserved = strips * STRIP_REM + targetWidth;
            return entries.map(({ column, drop, collapsed }, index) => {
              const basis = column.items.length
                ? `calc((100% - ${reserved}rem) / ${occupied})`
                : `${collapsed ? STRIP_REM : targetWidth}rem`;
              const style = { "--board-column-basis": basis } as CSSProperties;
              // A final page containing only strips still needs a full snap distance.
              if (!occupied && index === entries.length - 1 && overflow) {
                style.marginInlineEnd = `calc(100% - ${reserved}rem)`;
              }
              return (
                <section key={column.status} className={`lens-board-column ${columnClassName}`} {...drop}
                  data-stage={column.status} data-collapsed={collapsed} data-page-start={index === 0}
                  data-open={openId && column.items.some(row => row.id === openId) ? true : undefined}
                  title={collapsed ? statusLabel(column.status) : undefined} style={style}>
                  {children(column)}
                </section>
              );
            });
          })}
        </div>
      </div>
    </div>
  );
}
