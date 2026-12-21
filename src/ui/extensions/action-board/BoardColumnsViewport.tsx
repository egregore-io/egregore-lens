import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { isPanelDragActive, subscribePanelDragActive } from "@/ui/extensions/host";
import { KANBAN_STATUSES, statusLabel, type ActionItem, type ActionStatus } from "./actionBoardModel";
import { builtInColumns, columnsFor, columnsState, firstColumnOfKind, itemScope, knownItemKind, type ActionColumn, type ActionColumnKind } from "./actionBoardColumns";
import { statusStage } from "./ActionBoardShared";
import type { useActionCardDrag } from "./useActionCardDrag";
import { orderTodos } from "./todoOrder";

const STRIP_REM = 2;
const CARD_MIN_REM = 11;

type Column = { status: ActionStatus; items: ActionItem[]; column?: ActionColumn; label?: string };

/** The global board's column for tickets whose board's columns are not known (not read yet, or unreadable). */
export const UNPLACED = "__unplaced";

// The built-in column each kind lands in on the global board.
const KIND_HOME: Record<ActionColumnKind, ActionStatus> = {
  not_started: "todo",
  active: "in_progress",
  waiting: "blocked",
  review: "in_review",
  done: "done",
  dropped: "cancelled",
};
const BUILT_IN_KIND = new Map(builtInColumns("").columns.map((column) => [column.id, column.kind] as const));

/**
 * The global board's column for a ticket: its own id when it is a built-in
 * column that still means what the built-in means, else the built-in column
 * of its kind. Names never decide.
 */
export function globalColumnOf(item: ActionItem): ActionStatus {
  const known = knownItemKind(item);
  if (known === null) return UNPLACED;
  return BUILT_IN_KIND.get(item.status) === known ? item.status : KIND_HOME[known];
}

/** Where a drop on global column `status` puts a ticket of another board: that id, or its board's first column of the same kind. */
export function globalDropTarget(item: ActionItem, status: ActionStatus): ActionStatus | null {
  const kind = BUILT_IN_KIND.get(status);
  if (!kind) return null;
  const scope = itemScope(item);
  const own = columnsFor(scope).columns.find((column) => column.id === status);
  if (own?.kind === kind) return status;
  return firstColumnOfKind(scope, kind)?.id ?? null;
}

/** What a board column means: its own column's kind, the built-in's kind on the global board, none for Unplaced. */
export function columnKind(column: Column): ActionColumnKind | null {
  if (column.column) return column.column.kind;
  return column.status === UNPLACED ? null : BUILT_IN_KIND.get(column.status) ?? null;
}

/** Finished work (a done or dropped column): reference, not the board to work from. */
export function isTerminalColumn(column: Column): boolean {
  const kind = columnKind(column);
  return kind === "done" || kind === "dropped";
}

/**
 * A board's columns with their tickets. A project board (`scope` a project
 * id, "" for tickets with no project) shows that scope's own columns; the
 * global board (`scope` null) keeps the built-in columns and places each
 * ticket by its column's kind.
 */
export function statusColumns(rows: readonly ActionItem[], scope: string | null = null): Column[] {
  rows = orderTodos(rows);
  if (scope === null) {
    const placed: Column[] = KANBAN_STATUSES.map(status => ({ status, items: rows.filter(row => globalColumnOf(row) === status) }));
    // Never shown as a built-in: a ticket whose board's columns are unknown is unplaced until they are read.
    const unplaced = rows.filter(row => globalColumnOf(row) === UNPLACED);
    return unplaced.length ? [...placed, { status: UNPLACED, items: unplaced, label: "Unplaced" }] : placed;
  }
  const { columns, fallback_id } = columnsFor(scope);
  const known = new Set(columns.map((column) => column.id));
  // Until the board's columns are read, a ticket of a column the defaults do not have is unplaced, not put in one.
  const loaded = columnsState(scope) === "loaded";
  const placed: Column[] = columns.map(column => ({
    status: column.id,
    column,
    items: rows.filter(row => row.status === column.id || (loaded && !known.has(row.status) && column.id === fallback_id)),
  }));
  const unplaced = loaded ? [] : rows.filter(row => !known.has(row.status));
  return unplaced.length ? [...placed, { status: UNPLACED, items: unplaced, label: "Unplaced" }] : placed;
}

// Each snap position starts a page of complete columns. Only the open
// occupied columns split the space left after its strips (empty or folded).
// Keep DOM keys stable across a resize so a focused control or an open
// editor stays mounted.
function columnPages<C extends Column>(columns: C[], widthRem: number, cardMinRem: number, shut: (column: C) => boolean) {
  const pages: C[][] = [];
  let used = 0;
  for (const column of columns) {
    const cost = shut(column) ? STRIP_REM : cardMinRem;
    if (!pages.length || used + cost > widthRem) {
      pages.push([]);
      used = 0;
    }
    pages[pages.length - 1].push(column);
    used += cost;
  }
  return pages;
}

export function BoardColumnsViewport<C extends Column>({ columns, folded, columnProps, openId, expandedId, landed, className, columnClassName, cardMinWidth, trailing, children }: {
  columns: C[];
  /** Columns folded with their cards: drawn as the empty column's strip (name, count), opened the same ways. */
  folded?: ReadonlySet<string>;
  columnProps: ReturnType<typeof useActionCardDrag>["columnProps"];
  openId?: string | null;
  /** An empty column shown open in place (its title is being renamed), never as a strip. */
  expandedId?: string | null;
  /** The last drop (useActionCardDrag): its column is kept in view once the card is in it. */
  landed?: ReturnType<typeof useActionCardDrag>["landed"];
  className: string;
  columnClassName: string;
  /** Minimum width in pixels for a column containing cards. */
  cardMinWidth?: number;
  /** After the last column (a project board's Add column). */
  trailing?: ReactNode;
  children(column: C): ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [widthRem, setWidthRem] = useState(Infinity);
  const [rootFontSize, setRootFontSize] = useState(16);
  const cardMinRem = cardMinWidth === undefined ? CARD_MIN_REM : cardMinWidth / rootFontSize;
  // An empty or folded column is a strip unless something opens it.
  const shut = (column: C) => !column.items.length || folded?.has(column.status) === true;
  const pages = columnPages(columns, widthRem, cardMinRem, shut);
  const overflow = pages.length > 1;
  const shown = useRef<number | null>(null);

  // A drop into an empty column fills it, and a filled column costs a page
  // more than a strip: at a narrow width the pages split again and the
  // column it went to can fall to the next page, out of view (live check
  // context). Once the card is in it, that column's page is scrolled
  // into view, once per drop.
  useLayoutEffect(() => {
    if (!landed || shown.current === landed.seq) return;
    const column = columns.find((entry) => entry.status === landed.status);
    if (!column?.items.some((item) => item.id === landed.id)) return;
    shown.current = landed.seq;
    const lane = ref.current;
    const section = lane
      ? [...lane.querySelectorAll<HTMLElement>(".lens-board-column")].find((node) => node.dataset.column === landed.status)
      : undefined;
    if (!lane || !section) return;
    const view = lane.getBoundingClientRect();
    const box = section.getBoundingClientRect();
    if (box.left >= view.left - 0.5 && box.right <= view.right + 0.5) return;
    let start: HTMLElement = section;
    while (start.dataset.pageStart !== "true" && start.previousElementSibling instanceof HTMLElement) {
      start = start.previousElementSibling;
    }
    lane.scrollLeft += start.getBoundingClientRect().left - view.left;
  });

  useLayoutEffect(() => {
    const lane = ref.current!;
    const frameEl = lane.parentElement!;
    const frames: HTMLElement[] = [];
    for (let parent = lane.parentElement; parent; parent = parent.parentElement) {
      if (/^(auto|scroll|overlay|hidden|clip)$/.test(getComputedStyle(parent).overflowY)) frames.push(parent);
    }
    let cachedRem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    let lastAvail = "";
    let lastTop = "";
    let lastBottom = "";
    let lastMoreLeft = "";
    let lastMoreRight = "";
    let lastWidthRem = -1;
    let rafId = 0;
    let trailingScrollPending = false;

    function updateHorizontalEdges() {
      const moreLeft = String(lane.scrollLeft > 1);
      const moreRight = String(lane.scrollLeft + lane.clientWidth < lane.scrollWidth - 1);
      if (moreLeft !== lastMoreLeft) {
        lastMoreLeft = moreLeft;
        frameEl.dataset.moreLeft = moreLeft;
      }
      if (moreRight !== lastMoreRight) {
        lastMoreRight = moreRight;
        frameEl.dataset.moreRight = moreRight;
      }
    }

    function updateGeometry(refreshRem: boolean) {
      const bounds = lane.getBoundingClientRect();
      let visibleTop = 0;
      let visibleBottom = window.innerHeight;
      for (const frame of frames) {
        const top = frame.getBoundingClientRect().top + frame.clientTop;
        visibleTop = Math.max(visibleTop, top);
        visibleBottom = Math.min(visibleBottom, top + frame.clientHeight);
      }
      if (refreshRem) {
        cachedRem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
        setRootFontSize((prev) => (prev === cachedRem ? prev : cachedRem));
        if (lane.clientWidth) {
          const nextWidthRem = lane.clientWidth / cachedRem;
          if (Math.abs(nextWidthRem - lastWidthRem) > 0.01) {
            lastWidthRem = nextWidthRem;
            setWidthRem(nextWidthRem);
          }
        }
      }
      const nextAvail = `${Math.round(Math.max(0, visibleBottom - Math.max(visibleTop, bounds.top)))}px`;
      const nextTop = `${Math.round(Math.max(0, visibleTop - bounds.top))}px`;
      const nextBottom = `${Math.round(Math.max(0, bounds.top + lane.clientHeight - visibleBottom))}px`;
      if (nextAvail !== lastAvail) {
        lastAvail = nextAvail;
        lane.style.setProperty("--board-available-height", nextAvail);
      }
      if (nextTop !== lastTop) {
        lastTop = nextTop;
        lane.style.setProperty("--board-visible-top", nextTop);
      }
      if (nextBottom !== lastBottom) {
        lastBottom = nextBottom;
        lane.style.setProperty("--board-visible-bottom", nextBottom);
      }
      updateHorizontalEdges();
    }

    function onVerticalScroll() {
      if (rafId !== 0) {
        trailingScrollPending = true;
        return;
      }
      updateGeometry(false);
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        if (trailingScrollPending) {
          trailingScrollPending = false;
          updateGeometry(false);
        }
      });
    }

    updateGeometry(true);
    let pendingAfterDrag = false;
    const onResize = () => {
      if (isPanelDragActive()) {
        pendingAfterDrag = true;
        return;
      }
      updateGeometry(true);
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onResize);
    observer?.observe(lane);
    const unsubDrag = subscribePanelDragActive((active) => {
      if (!active && pendingAfterDrag) {
        pendingAfterDrag = false;
        updateGeometry(true);
      }
    });
    lane.addEventListener("scroll", updateHorizontalEdges, { passive: true });
    for (const frame of frames) {
      frame.addEventListener("scroll", onVerticalScroll, { passive: true });
      observer?.observe(frame);
    }
    window.addEventListener("scroll", onVerticalScroll, { passive: true });
    window.addEventListener("resize", onResize);
    return () => {
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      lane.removeEventListener("scroll", updateHorizontalEdges);
      for (const frame of frames) frame.removeEventListener("scroll", onVerticalScroll);
      window.removeEventListener("scroll", onVerticalScroll);
      window.removeEventListener("resize", onResize);
      observer?.disconnect();
      unsubDrag();
    };
  }, [pages.length]);

  const frame = (
    <div className="lens-board-columns-frame" data-overflow={overflow}>
      <div ref={ref} className={`lens-board-columns-viewport ${className}`} data-pages={pages.length}
        tabIndex={0} role="region" aria-label="Status columns">
        <div className="lens-board-column-track">
          {pages.flatMap(page => {
            const entries = page.map(column => {
              const drop = columnProps(column.status);
              // An empty or folded column opens for a drag over it, or while it is renamed.
              const collapsed = shut(column) && !drop["data-drag-over"] && column.status !== expandedId;
              return { column, drop, collapsed };
            });
            const strips = entries.filter(entry => entry.collapsed).length;
            const occupied = page.filter(column => !shut(column)).length;
            const openEmpty = page.length - occupied - strips;
            // Keep an opened empty column (the drop target under the pointer,
            // a title being renamed) on the same page. Grow into spare width
            // first, preserving space for neighboring cards.
            const spare = widthRem - strips * STRIP_REM - occupied * cardMinRem;
            const targetWidth = openEmpty ? Math.min(cardMinRem, Math.max(4, spare / openEmpty)) : 0;
            const reserved = strips * STRIP_REM + targetWidth * openEmpty;
            return entries.map(({ column, drop, collapsed }, index) => {
              const basis = !shut(column)
                ? `calc((100% - ${reserved}rem) / ${occupied})`
                : `${collapsed ? STRIP_REM : targetWidth}rem`;
              const style = { "--board-column-basis": basis, minInlineSize: shut(column) ? undefined : cardMinWidth } as CSSProperties;
              // A final page containing only strips still needs a full snap distance.
              if (!occupied && index === entries.length - 1 && overflow) {
                style.marginInlineEnd = `calc(100% - ${reserved}rem)`;
              }
              return (
                <section key={column.status} className={`lens-board-column ${columnClassName}`} {...drop} data-column={column.status}
                  data-stage={statusStage(column.status, column.column?.project_scope)} data-collapsed={collapsed} data-page-start={index === 0}
                  data-colour={column.column?.colour || undefined}
                  data-open={openId && column.items.some(row => row.id === openId) ? true : undefined}
                  title={collapsed ? (column.column?.name ?? column.label ?? statusLabel(column.status)) : undefined} style={style}>
                  {children(column)}
                </section>
              );
            });
          })}
        </div>
      </div>
    </div>
  );
  if (!trailing) return frame;
  // The trailing control (a project board's Add column) sits BESIDE the
  // scrolling columns, never inside them: the columns fill the viewport
  // exactly and it snaps to page starts, so anything after the last column
  // lay past the visible edge and could not be scrolled to (live check
  // context). Its open form takes its width from the columns.
  return (
    <div className="lens-board-columns-row">
      {frame}
      <div className="lens-board-columns-trailing">{trailing}</div>
    </div>
  );
}
