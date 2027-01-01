import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import {
  createContext, useContext, useLayoutEffect, useRef, useState,
  type ComponentPropsWithoutRef, type PointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { Layers, Maximize2, Minimize2, RotateCcw } from "lucide-react";
import { DialogFrame } from "@/ui/design/patterns/frames";
import { createExtensionStorage } from "@/ui/extensions/host";
import "./DocumentTable.css";

type Scope = { documentKey?: string; tableKey?: string };
export const DocumentTableScope = createContext<Scope>({});
type Props = ComponentPropsWithoutRef<"table"> & Scope & { node?: unknown };
const MIN = 115;
const MAX = 900;
const clamp = (n: number) => Math.max(MIN, Math.min(MAX, Math.round(n)));
const defaults = (count: number) => count === 4 ? [124, 156, 218, 174] : count === 3 ? [200, 170, 250] : Array<number>(count).fill(200);

// Streamdown supplies its own cell components. Portals keep their links, source
// offsets, inline formatting and selection intact without parsing the text again.
export function DocumentTable({ documentKey, tableKey, node: _node, ...table }: Props) {
  const scope = useContext(DocumentTableScope);
  const page = documentKey ?? scope.documentKey;
  const key = tableKey ?? scope.tableKey;
  return <TableView key={JSON.stringify([page, key])} page={page} block={key} table={table} />;
}

type ViewProps = {
  page?: string;
  block?: string;
  table: ComponentPropsWithoutRef<"table">;
};

function TableView({ page, block, table }: ViewProps) {
  const tableRef = useRef<HTMLTableElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  const expanded = height !== null;
  const [cells, setCells] = useState<HTMLTableCellElement[]>([]);
  const phone = usePhoneLayout();
  const [narrow, setNarrow] = useState(false);
  const [manual, setManual] = useState<boolean | null>(null);
  const [widths, setWidths] = useState<number[]>([]);
  const [storage] = useState(() => createExtensionStorage("project-wiki", { phoneScoped: true }));
  const storageKey = useRef("");
  const drag = useRef<{ pointer: number; left: number; widths: number[] } | null>(null);
  const title = table["aria-label"] || table.title || "Table";

  const stackable = cells.length > 1;
  const stacked = stackable && (manual ?? narrow);
  // On a phone nobody drags a divider: up to three columns share the width.
  const fits = phone && cells.length <= 3;

  useLayoutEffect(() => {
    const region = scroll.current;
    if (!region || !stackable || typeof ResizeObserver === "undefined") return;
    // The split pane, review rail and expanded dialog can all resize independently.
    const threshold = fits ? 0 : cells.length >= 4 ? 674 : cells.length === 3 ? 520 : 400;
    const measure = (width: number) => {
      if (width > 0) setNarrow(width < threshold);
    };
    measure(region.clientWidth);
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width));
    observer.observe(region);
    return () => observer.disconnect();
  }, [cells.length, stackable, expanded, fits]);
  useLayoutEffect(() => { setManual(null); }, [narrow, expanded]);

  useLayoutEffect(() => {
    const element = tableRef.current;
    const row = element?.tHead?.rows[0];
    if (!element || !row) return;
    const columns = Array.from(row.cells);
    if (columns.some(cell => cell.colSpan > 1)) {
      setCells([]);
      return;
    }
    // CSS labels leave the single set of real cells, links and comment offsets intact.
    const labels = columns.map(cell => cell.textContent?.trim() || "");
    for (const body of Array.from(element.tBodies)) {
      for (const row of Array.from(body.rows)) {
        Array.from(row.cells).forEach((cell, i) => cell.dataset.field = labels[i] ?? "");
      }
    }
    setCells(columns);
    if (expanded) return;
    const root = element.closest(".lens-page-markdown");
    const ordinal = root ? Array.from(root.querySelectorAll(".nerve-table")).indexOf(element) : 0;
    const identity = page ? JSON.stringify(["widths-v1", page, block, ordinal, columns.length]) : "";
    if (storageKey.current === identity && widths.length === columns.length) return;
    storageKey.current = identity;
    const saved = identity ? storage.readJson<unknown>(identity, null) : null;
    setWidths(Array.isArray(saved) && saved.length === columns.length && saved.every(Number.isFinite)
      ? saved.map(clamp) : defaults(columns.length));
  }, [table.children, expanded, page, block, storage, widths.length]);

  function commit(next: number[] | null) {
    setWidths(next ?? defaults(cells.length));
    if (!storageKey.current) return;
    try {
      if (next) storage.writeJson(storageKey.current, next);
      else storage.remove(storageKey.current);
    } catch {
      // Widths still work for this visit when local persistence is unavailable.
    }
  }

  function resize(index: number, delta: number, sizes = widths) {
    const next = sizes.slice();
    next[index] = clamp(sizes[index] + delta);
    return next;
  }

  function start(event: PointerEvent<HTMLSpanElement>) {
    if (event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    const sizes = cells.map((cell, idx) => cell.getBoundingClientRect().width || widths[idx]);
    drag.current = { pointer: event.pointerId, left: event.clientX, widths: sizes };
  }

  const content = <div className="nerve-table-scroll" ref={scroll} tabIndex={0}
    role="region" aria-label={title + " data"} data-stacked={stacked}>
    <table {...table} className={["nerve-table", table.className].filter(Boolean).join(" ")}
      ref={tableRef} style={{ ...table.style, width: stacked || fits ? "100%" : `max(100%, ${widths.reduce((sum, w) => sum + w, 0)}px)` }}>
      {widths.length > 0 && !fits && <colgroup>{widths.map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup>}
      {table.children}
    </table>
    {!stacked && !fits && cells.map((cell, i) => createPortal(<span role="separator" aria-orientation="vertical" tabIndex={0}
      aria-label={`Resize ${cell.textContent?.trim() || "column " + (i + 1)}`}
      aria-valuenow={widths[i]} aria-valuemin={MIN} aria-valuemax={MAX}
      title="Drag or use arrow keys" className="nerve-table-grip"
      onPointerDown={start}
      onPointerMove={event => {
        const d = drag.current;
        if (d?.pointer === event.pointerId) setWidths(resize(i, event.clientX - d.left, d.widths));
      }}
      onPointerUp={event => {
        const d = drag.current;
        if (d?.pointer !== event.pointerId) return;
        drag.current = null;
        commit(resize(i, event.clientX - d.left, d.widths));
      }}
      onLostPointerCapture={event => {
        if (drag.current?.pointer === event.pointerId) {
          setWidths(drag.current.widths);
          drag.current = null;
        }
      }}
      onKeyDown={event => {
        const delta = { ArrowLeft: -20, ArrowRight: 20, Home: -MAX, End: MAX }[event.key];
        if (delta === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        commit(resize(i, delta));
      }} />, cell, i))}
  </div>;

  function toolbar(open: boolean) {
    const Icon = open ? Minimize2 : Maximize2;
    return <div className="nerve-table-bar">
      <span>{title !== "Table" ? title : stacked ? "Stacked rows" : fits ? "" : "Drag a divider to resize"}</span>
      <div>
        {stackable && <button type="button" onClick={() => setManual(!stacked)}>
          <Layers aria-hidden size="1em" />{stacked ? "Table" : "Stack rows"}
        </button>}
        {!stacked && !fits && <button type="button" onClick={() => commit(null)} title="Reset column widths" aria-label="Reset">
          <RotateCcw aria-hidden size="1.1em" />
        </button>}
        <button type="button" ref={open ? undefined : expandButton} aria-haspopup={open ? undefined : "dialog"}
          aria-label={open ? "Close table" : "Expand"} title={open ? "Close table" : "Expand"}
          onClick={() => setHeight(open ? null : scroll.current?.offsetHeight ?? 0)}>
          <Icon aria-hidden size="1.1em" />
        </button>
      </div>
    </div>;
  }

  return <div className="nerve-table-box">
    <div hidden={expanded}>{toolbar(false)}</div>
    {!expanded ? content : <div style={{ height }} />}
    {expanded && createPortal(<DialogFrame kind="shows" ariaLabel={title} returnFocusTo={expandButton.current}
      overlayClassName="nerve-table-overlay" panelClassName="nerve-table-box nerve-table-expanded"
      layout="own" header={toolbar(true)} closeOnOverlayMouseDown onClose={() => setHeight(null)}>
      {content}
    </DialogFrame>, document.body)}
  </div>;
}
