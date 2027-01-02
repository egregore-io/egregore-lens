import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { ArrowUp, Plus } from "lucide-react";
import { compareCells, rowLines, setCell, type DelimitedTable } from "./delimitedText";
import "./TableView.css";

type Lines = Readonly<{ start: number; end: number }>;
type Sort = Readonly<{ column: number; direction: 1 | -1 }>;
type Entry = Readonly<{ table: DelimitedTable; field: string }>;
export type TableUndo = Readonly<{ undo(): void; canUndo(): boolean }>;

const ROW_PX = 36;
const ROW_COMPACT_PX = 40;
/** Rows drawn above and below what is in sight. */
const SPARE = 10;
const WIDEST = 44;

/**
 * A table of a text file. Sorting changes only what is seen. Each field is
 * written back where it stands; `onChange` gets the whole table.
 */
export function TableView({ name, table, compact = false, onChange, onUndoReady, onFind, comments, onComment, showLine, focusFrom }: {
  name: string;
  table: DelimitedTable;
  /** Little room: the first column stays in sight, the numbers go. */
  compact?: boolean;
  /** Absent while the table is only read. */
  onChange?: (table: DelimitedTable) => void;
  onUndoReady?: (handle: TableUndo | null) => void;
  onFind?: () => void;
  /** Lines of the file that open comments are on. */
  comments?: readonly Lines[];
  /** Absent where no comment can start. */
  onComment?: (lines: Lines) => void;
  /** Brings the row with this line into sight, once for each nonce. */
  showLine?: Readonly<{ line: number; nonce: number | string }> | null;
  /** Takes the cursor from here once the fields can be written in. */
  focusFrom?: RefObject<HTMLElement | null>;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [sort, setSort] = useState<Sort | null>(null);
  const [seen, setSeen] = useState({ first: 0, count: 60 });
  const rowPx = compact ? ROW_COMPACT_PX : ROW_PX;

  // The rows keep their places while somebody types; a sort, or a file that
  // changed by itself, puts them in order.
  const own = useRef(new WeakSet<DelimitedTable>());
  const basis = useRef(table);
  const last = useRef(table);
  const history = useRef<{ past: Entry[]; future: Entry[]; fresh: boolean }>({ past: [], future: [], fresh: true });
  if (last.current !== table) {
    if (!own.current.has(table)) {
      basis.current = table;
      history.current = { past: [], future: [], fresh: true };
    }
    last.current = table;
  }
  const ordered = basis.current;
  const order = useMemo(() => {
    const rows = ordered.rows.map((_, row) => row).slice(1);
    if (!sort) return rows;
    const value = (row: number) => ordered.rows[row]!.cells[sort.column]?.value ?? "";
    return rows.sort((a, b) => compareCells(value(a), value(b), sort.direction) || a - b);
  }, [ordered, sort]);
  const widths = useMemo(() => {
    const most: number[] = [];
    ordered.rows.forEach(({ cells }, row) => {
      // A name also needs room for its arrow.
      cells.forEach(({ value }, column) => { most[column] = Math.max(most[column] ?? 4, Math.min(WIDEST, value.length + (row ? 0 : 3))); });
    });
    return most;
  }, [ordered]);
  const head = table.rows[0]!.cells;
  const headName = (column: number) => head[column]?.value.trim() || `Column ${column + 1}`;
  const lines = useMemo(() => comments?.length || onComment || showLine ? rowLines(table) : null, [Boolean(comments?.length || onComment || showLine), table]);

  // What is typed and taken back.
  const latest = useRef({ table, onChange });
  latest.current = { table, onChange };
  const give = useCallback((next: DelimitedTable) => {
    own.current.add(next);
    latest.current.table = next;
    latest.current.onChange?.(next);
  }, []);
  const write = (row: number, column: number, value: string) => {
    const before = latest.current.table;
    const next = setCell(before, row, column, value);
    if (next === before) return;
    const { past, fresh } = history.current;
    const field = `${row}:${column}`;
    // One entry for each visit to a field, not for each key.
    history.current = {
      past: !fresh && past.at(-1)?.field === field ? past : [...past.slice(-199), { table: before, field }],
      future: [], fresh: false,
    };
    own.current.add(before);
    give(next);
  };
  const step = useCallback((back: boolean) => {
    const { past, future } = history.current;
    const entry = (back ? past : future).at(-1);
    if (!entry || !latest.current.onChange) return false;
    const here = { table: latest.current.table, field: entry.field };
    history.current = back
      ? { past: past.slice(0, -1), future: [...future, here], fresh: true }
      : { past: [...past, here], future: future.slice(0, -1), fresh: true };
    give(entry.table);
    return true;
  }, [give]);
  const editable = Boolean(onChange);
  useEffect(() => {
    if (!onUndoReady || !editable) return;
    onUndoReady({ undo: () => { step(true); }, canUndo: () => history.current.past.length > 0 });
    return () => onUndoReady(null);
  }, [editable, onUndoReady, step]);

  const look = useCallback(() => {
    const node = scroller.current;
    if (!node) return;
    const first = Math.max(0, Math.floor(node.scrollTop / rowPx) - SPARE);
    const count = Math.ceil(node.clientHeight / rowPx) + 2 * SPARE;
    setSeen((before) => before.first === first && before.count === count ? before : { first, count });
  }, [rowPx]);
  // The row at the top stays there when the rows get another height.
  const drawnPx = useRef(rowPx);
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    if (drawnPx.current !== rowPx) node.scrollTop *= rowPx / drawnPx.current;
    drawnPx.current = rowPx;
    look();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(look);
    observer.observe(node);
    return () => observer.disconnect();
  }, [look, rowPx]);

  const reach = (place: number) => {
    const node = scroller.current;
    if (!node) return;
    const top = place * rowPx, room = node.clientHeight - 2 * rowPx;
    if (top < node.scrollTop) node.scrollTop = top;
    else if (top > node.scrollTop + room) node.scrollTop = top - room;
    look();
  };
  const [going, setGoing] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!going) return;
    scroller.current?.querySelector<HTMLElement>(`[data-field="${going}"]`)?.focus({ preventScroll: true });
    setGoing(null);
  }, [going, seen]);
  useEffect(() => {
    if (!editable || !focusFrom?.current || document.activeElement !== focusFrom.current) return;
    scroller.current?.querySelector<HTMLElement>("tbody [data-field]")?.focus({ preventScroll: true });
  }, [editable, focusFrom]);
  const shownNonce = useRef<number | string | null>(null);
  useEffect(() => {
    if (!showLine || !lines || shownNonce.current === showLine.nonce) return;
    shownNonce.current = showLine.nonce;
    const row = lines.findIndex(([, end]) => end >= showLine.line);
    if (row > 0) reach(order.indexOf(row));
  });

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const command = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (command && key === "f" && onFind) {
      event.preventDefault();
      event.stopPropagation();
      onFind();
      return;
    }
    if (editable && command && !event.altKey && (key === "z" || key === "y")) {
      // The field's own undo would know nothing of the others.
      event.preventDefault();
      step(key === "z" && !event.shiftKey);
      return;
    }
    const field = event.target instanceof HTMLTextAreaElement ? event.target : null;
    const at = field?.dataset.field;
    if (!field || !at) return;
    const [row, column] = at.split(":").map(Number) as [number, number];
    if (event.key === "Escape") {
      if (history.current.fresh || history.current.past.at(-1)?.field !== at) return;
      event.preventDefault();
      event.stopPropagation();
      step(true);
    } else if (event.key === "Enter" && event.altKey) {
      event.preventDefault();
      const { selectionStart: from, selectionEnd: to, value } = field;
      write(row, column, `${value.slice(0, from)}\n${value.slice(to)}`);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const next = order.indexOf(row) + (event.shiftKey ? -1 : 1);
      if (next < 0 || next >= order.length) return;
      reach(next);
      setGoing(`${order[next]}:${column}`);
    }
  };
  const field = (row: number, column: number, label: string) => (
    <textarea rows={1} wrap="off" spellCheck={false} autoComplete="off" aria-label={label} data-field={`${row}:${column}`}
      value={table.rows[row]!.cells[column]?.value ?? ""}
      onFocus={() => { history.current.fresh = true; }}
      onChange={(event) => write(row, column, event.target.value)} />
  );

  const columns = widths.map((_, column) => column);
  const from = Math.min(seen.first, Math.max(0, order.length - 1));
  const drawn = order.slice(from, from + seen.count);
  const space = (rows: number) => rows > 0
    ? <tr aria-hidden="true" className="table-view-space"><td colSpan={columns.length + 1} style={{ height: rows * rowPx }} /></tr>
    : null;
  return (
    <div ref={scroller} className="table-view" data-compact={compact ? "" : undefined} data-editing={editable ? "" : undefined}
      tabIndex={editable ? undefined : 0} role="region" aria-label={`Table ${name}`} onScroll={look} onKeyDown={onKeyDown}>
      <table aria-label={name} aria-rowcount={order.length + 1}
        style={{ width: `calc(${widths.reduce((sum, width) => sum + width, 0)}ch + ${columns.length * 1.75 + (compact ? 0 : 2.375)}rem)` }}>
        <colgroup>
          <col className="table-view-number" />
          {widths.map((width, column) => <col key={column} style={{ width: `calc(${width}ch + 1.75rem)` }} />)}
        </colgroup>
        <thead>
          <tr aria-rowindex={1}>
            <th className="table-view-number"><span>Row</span></th>
            {columns.map((column) => {
              const sorted = sort?.column === column ? sort.direction : null;
              const turn = () => {
                basis.current = table;
                setSort(sorted === 1 ? { column, direction: -1 } : sorted ? null : { column, direction: 1 });
              };
              return (
                <th key={column} scope="col" aria-sort={sorted ? sorted > 0 ? "ascending" : "descending" : undefined}>
                  {editable ? field(0, column, `Name of column ${column + 1}`) : null}
                  <button type="button" onClick={turn} title={`Sort by ${headName(column)}`} aria-label={`Sort by ${headName(column)}`}>
                    {editable ? null : <span>{head[column]?.value}</span>}<ArrowUp aria-hidden="true" />
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {space(from)}
          {drawn.map((row, at) => {
            const place = lines?.[row];
            const commented = place && comments?.some(({ start, end }) => start <= place[1] && end >= place[0]);
            return (
              <tr key={row} aria-rowindex={from + at + 2} data-commented={commented ? "" : undefined} style={{ height: rowPx }}>
                <td className="table-view-number">
                  {onComment && place ? (
                    <button type="button" aria-label={`Comment on row ${row}`} title={`Comment on row ${row}`}
                      onClick={() => onComment({ start: place[0], end: place[1] })}>
                      <span>{row}</span><Plus aria-hidden="true" />
                    </button>
                  ) : row}
                </td>
                {columns.map((column) => {
                  const value = table.rows[row]!.cells[column]?.value ?? "";
                  return (
                    <td key={column} title={value.length > widths[column]! || value.includes("\n") ? value : undefined}>
                      {editable ? field(row, column, `${headName(column)}, row ${row}`) : value}
                    </td>
                  );
                })}
              </tr>
            );
          })}
          {space(order.length - from - drawn.length)}
        </tbody>
      </table>
    </div>
  );
}
