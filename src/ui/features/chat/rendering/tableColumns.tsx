import {
  useLayoutEffect, useRef, useState,
  type KeyboardEvent, type PointerEvent, type RefObject,
} from "react";
import { createPortal } from "react-dom";

/** Shares of the box, in percent. They follow the pane when it gets wider or narrower. */
type Shares = number[];

const NARROWEST = 56;
const STEP = 20;
const REMEMBERED = 200;

/* A message is taken down and drawn again as the chat scrolls or its saved
   record arrives, so the widths outlive the table while Lens runs. */
const remembered = new Map<string, Shares>();

function remember(key: string, shares: Shares | null) {
  remembered.delete(key);
  if (!shares) return;
  remembered.set(key, shares);
  if (remembered.size > REMEMBERED) remembered.delete(remembered.keys().next().value!);
}

const headings = (table: HTMLTableElement | null) => {
  const cells = [...(table?.tHead?.rows[0]?.cells ?? [])];
  return cells.some((cell) => cell.colSpan > 1) ? [] : cells;
};

const keyOf = (table: HTMLTableElement) =>
  JSON.stringify([table.tHead?.rows[0], table.tBodies[0]?.rows[0]].map((row) =>
    [...(row?.cells ?? [])].map((cell) => cell.textContent)));

/** The line between two columns moves; past the narrowest neighbour, and at the right edge, the table grows. */
export function moveLine(widths: number[], line: number, by: number, room: number): number[] {
  const next = widths.slice();
  const least = (index: number) => Math.min(NARROWEST, widths[index]!);
  next[line] = Math.max(least(line), widths[line]! + by);
  if (line < widths.length - 1) {
    next[line + 1] = Math.max(least(line + 1), widths[line + 1]! - (next[line]! - widths[line]!));
  }
  const missing = room - next.reduce((sum, width) => sum + width, 0);
  if (missing > 0) next[next.length - 1]! += missing;
  return next;
}

/** Widths of the columns of a table, set by dragging the lines between its headings.
 *  Nothing is measured or drawn before the pointer or the keyboard reaches the table. */
export function useTableColumns(tableRef: RefObject<HTMLTableElement>, enabled: boolean) {
  const [shares, setShares] = useState<Shares | null>(null);
  const [cells, setCells] = useState<HTMLTableCellElement[]>([]);
  const drag = useRef<{ pointer: number; from: number; widths: number[]; room: number; before: Shares | null } | null>(null);

  useLayoutEffect(() => {
    const table = tableRef.current;
    if (!enabled || !table || remembered.size === 0) return;
    const known = remembered.get(keyOf(table));
    if (known?.length === headings(table).length) setShares(known);
  }, [enabled, tableRef]);

  const show = () => {
    if (!enabled || drag.current) return;
    const now = headings(tableRef.current);
    if (now.length !== cells.length || now.some((cell, index) => cell !== cells[index])) setCells(now);
  };

  const measure = () => ({
    widths: cells.map((cell) => cell.getBoundingClientRect().width),
    room: tableRef.current?.parentElement?.clientWidth ?? 0,
  });
  const inShares = (widths: number[], room: number) => widths.map((width) => Math.round((width / room) * 1e4) / 100);
  const keep = (next: Shares | null) => {
    setShares(next);
    if (tableRef.current) remember(keyOf(tableRef.current), next);
  };

  const start = (event: PointerEvent<HTMLSpanElement>) => {
    const { widths, room } = measure();
    if (event.button !== 0 || drag.current || room <= 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, from: event.clientX, widths, room, before: shares };
  };
  const dragged = (event: PointerEvent, line: number) => {
    const held = drag.current;
    if (held?.pointer !== event.pointerId) return null;
    return inShares(moveLine(held.widths, line, event.clientX - held.from, held.room), held.room);
  };
  const byKey = (event: KeyboardEvent, line: number) => {
    const by = { ArrowLeft: -STEP, ArrowRight: STEP }[event.key];
    const { widths, room } = measure();
    if (by === undefined || room <= 0) return;
    event.preventDefault();
    event.stopPropagation();
    keep(inShares(moveLine(widths, line, by, room), room));
  };

  const total = shares?.reduce((sum, share) => sum + share, 0) ?? 0;
  const grips = cells.map((cell, line) => createPortal(
    <span
      role="separator"
      aria-orientation="vertical"
      aria-label={`Width of ${cell.textContent?.trim() || `column ${line + 1}`}`}
      className="lens-chat-table__grip"
      tabIndex={0}
      title="Drag to change the width, double-click to reset"
      onPointerDown={start}
      onPointerMove={(event) => {
        const next = dragged(event, line);
        if (next) setShares(next);
      }}
      onPointerUp={(event) => {
        const next = dragged(event, line);
        if (!next) return;
        const moved = event.clientX !== drag.current!.from;
        drag.current = null;
        if (moved) keep(next);
      }}
      onLostPointerCapture={() => {
        if (!drag.current) return;
        setShares(drag.current.before);
        drag.current = null;
      }}
      onDoubleClick={() => keep(null)}
      onKeyDown={(event) => byKey(event, line)}
    />, cell, line));

  return {
    show,
    grips,
    tableStyle: shares ? { width: `${total}%`, tableLayout: "fixed" as const } : undefined,
    columns: shares && (
      <colgroup>{shares.map((share, index) => <col key={index} style={{ width: `${Math.round((share / total) * 1e4) / 100}%` }} />)}</colgroup>
    ),
  };
}
