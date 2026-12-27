import "./table.css";
import { EditorView, WidgetType } from "@codemirror/view";
import { cellContent } from "./cellText";
import { asOneStep, openCell, setCellWords, type Way } from "./cellEditor";
import { markdownDoors } from "./doors";
import { cellSlot, columnAtEnd, rowAfter, writeCell, type TableModel } from "./tableModel";
import { wantsToFollow } from "./words";

const LEAST = 60;
const MOST_WHEN_FITTED = 480;
const STEP = 12;
const NEW_COLUMN = 130;
const PLUS = "M12 6v12M6 12h12";

const parts = new WeakMap<EditorView, Map<number, TablePart>>();
const partOf = new WeakMap<HTMLElement, TablePart>();

export class TableWidget extends WidgetType {
  constructor(readonly id: number, readonly model: TableModel, readonly key: string) {
    super();
  }
  eq(other: TableWidget) {
    return other === this || (other.id === this.id && other.model === this.model && other.key === this.key);
  }
  get estimatedHeight() {
    return this.model.rows.length * 41 + 46;
  }
  toDOM(view: EditorView) {
    return new TablePart(view, this).dom;
  }
  updateDOM(dom: HTMLElement) {
    const part = partOf.get(dom);
    if (!part || part.widget.id !== this.id) return false;
    part.update(this);
    return true;
  }
  ignoreEvent() {
    return true;
  }
  destroy(dom: HTMLElement) {
    partOf.get(dom)?.destroy();
  }
}

/** Puts the cursor into a drawn table. False when it is not on the page. */
export function enterTable(view: EditorView, id: number, from: "above" | "below" | "before" | "after"): boolean {
  const part = parts.get(view)?.get(id);
  if (!part) return false;
  const { rows, columns } = part.widget.model;
  const last = rows.length - 1;
  if (from === "above") return part.write(0, 0, "start");
  if (from === "below") return part.write(last, 0, "end");
  return from === "before" ? part.write(0, 0, "start") : part.write(last, columns - 1, "end");
}

/** Where the last cell was written in, as long as the cursor of the text has not moved since. */
const lastCell = new WeakMap<EditorView, { id: number; at: number; beside: number }>();

/** A table on the page, for whoever has to find a line of the file in it. */
export function tableOnPage(view: EditorView, id: number) {
  const part = parts.get(view)?.get(id);
  return part && view.contentDOM.contains(part.dom) ? part : null;
}

/** The cursor in this table, counted from its beginning; null when it is not there. */
export function cursorInTable(view: EditorView, id: number): number | null {
  const open = tableOnPage(view, id)?.writtenAt() ?? null;
  const last = lastCell.get(view);
  return open ?? (last?.id === id && last.beside === view.state.selection.main.head ? last.at : null);
}

class TablePart {
  readonly dom = document.createElement("div");
  readonly scroll = document.createElement("div");
  readonly table = document.createElement("table");
  readonly columns = document.createElement("colgroup");
  readonly head = document.createElement("thead");
  readonly body = document.createElement("tbody");
  readonly borders = document.createElement("div");
  /** Null while the page finds the widths. */
  widths: number[] | null;
  open: { row: number; column: number; view: EditorView; from: number; to: number; place: number } | null = null;
  /** A change of the open cell is on its way through the document. */
  sending = false;
  sizes: ResizeObserver | null = null;

  constructor(readonly view: EditorView, public widget: TableWidget) {
    this.dom.className = "lens-md-table";
    this.dom.dataset.mdPart = "table";
    this.dom.setAttribute("role", "group");
    this.scroll.className = "lens-md-table-scroll";
    this.borders.className = "lens-md-borders";
    this.table.append(this.columns, this.head, this.body);
    this.scroll.append(this.table, this.borders);
    this.dom.append(
      this.scroll,
      this.adder("column", "Add a column", () => this.addColumn()),
      this.adder("row", "Add a row", () => this.addRow(this.widget.model.rows.length - 1, 0)),
    );
    this.widths = this.kept(widget);
    this.fill();
    // The page's own menu, as in every other field of the editor.
    this.dom.addEventListener("contextmenu", (event) => event.stopPropagation());
    this.dom.addEventListener("mousedown", this.onDown);
    this.dom.addEventListener("focusout", this.onFocusOut);
    if (typeof ResizeObserver !== "undefined") {
      this.sizes = new ResizeObserver(() => {
        this.placeBorders();
        view.requestMeasure();
      });
      this.sizes.observe(this.table);
    }
    partOf.set(this.dom, this);
    let known = parts.get(view);
    if (!known) parts.set(view, (known = new Map()));
    known.set(widget.id, this);
  }

  destroy() {
    const { open, view } = this;
    if (open?.view.hasFocus) {
      // Scrolled away, or no table any more: the cursor stays with these words.
      setTimeout(() => {
        if (!view.dom.isConnected || view.root.activeElement !== view.dom.ownerDocument.body) return;
        view.focus();
        view.dispatch({ selection: { anchor: Math.min(open.place, view.state.doc.length) } });
      }, 0);
    }
    this.close();
    this.sizes?.disconnect();
    const known = parts.get(this.view);
    if (known?.get(this.widget.id) === this) known.delete(this.widget.id);
  }

  kept(widget: TableWidget): number[] | null {
    const found = this.view.state.facet(markdownDoors).widths.read(widget.key);
    return found?.length === widget.model.columns ? [...found] : null;
  }

  update(widget: TableWidget) {
    const { key, model } = this.widget;
    this.widget = widget;
    if (widget.key !== key && this.widths) {
      // Another heading, the same table: it keeps its widths.
      if (this.widths.length === widget.model.columns) this.keep();
    }
    const { open } = this;
    const writing = Boolean(open?.view.hasFocus);
    if (widget.model.columns !== model.columns) {
      this.close();
      this.widths = this.widths && widget.model.columns > this.widths.length
        ? [...this.widths, ...Array<number>(widget.model.columns - this.widths.length).fill(NEW_COLUMN)]
        : this.kept(widget);
      if (this.widths) this.keep();
      this.head.replaceChildren();
      this.body.replaceChildren();
    }
    if (this.open && this.open.row >= widget.model.rows.length) this.close();
    if (this.open && !this.sending) {
      const cell = widget.model.rows[this.open.row]!.cells[this.open.column];
      if (cell) {
        this.open.from = cell.from;
        this.open.to = cell.to;
      }
      setCellWords(this.open.view, cell?.text ?? "");
    }
    this.fill();
    if (open && writing && !this.open) {
      // Its row or column is gone, by an undo: on in the cell next to it. The
      // keys pressed until then go to the document.
      this.view.contentDOM.focus({ preventScroll: true });
      setTimeout(() => {
        if (this.open || !this.dom.isConnected) return;
        this.write(Math.min(open.row, this.widget.model.rows.length - 1), Math.min(open.column, this.widget.model.columns - 1), "end");
      }, 0);
    }
  }

  /** Draws what differs from what is there. */
  fill() {
    const { rows, columns, align } = this.widget.model;
    this.dom.setAttribute("aria-label", `Table: ${rows[0]!.cells.map((cell) => cell.text).filter(Boolean).join(", ") || "no headings"}`);
    if (this.columns.childElementCount !== columns) {
      this.columns.replaceChildren(...Array.from({ length: columns }, () => document.createElement("col")));
    }
    const lines = [this.head, this.body].flatMap((part) => [...part.children]);
    lines.slice(rows.length).forEach((line) => line.remove());
    rows.forEach((row, y) => {
      let line = lines[y] as HTMLTableRowElement | undefined;
      if (!line) {
        line = document.createElement("tr");
        for (let x = 0; x < columns; x += 1) {
          const cell = document.createElement(y ? "td" : "th");
          if (!y) cell.scope = "col";
          // The first cell is on the way of Tab; from there the keys of the table go on.
          cell.tabIndex = y || x ? -1 : 0;
          cell.addEventListener("focus", () => this.write(line!.sectionRowIndex + (y ? 1 : 0), x, "end"));
          line.append(cell);
        }
        (y ? this.body : this.head).append(line);
      }
      for (let x = 0; x < columns; x += 1) {
        const cell = line.children[x] as HTMLTableCellElement;
        cell.style.textAlign = align[x] ?? "";
        if (this.open?.row === y && this.open.column === x) continue;
        const words = row.cells[x]?.text ?? "";
        if (cell.dataset.words === words) continue;
        this.finish(cell, words);
      }
    });
    this.applyWidths();
    this.placeBorders();
  }

  finish(cell: HTMLElement, words: string) {
    cell.dataset.words = words;
    cell.replaceChildren(cellContent(words, this.view.state.facet(markdownDoors), () => this.view.requestMeasure()));
  }

  cell(row: number, column: number) {
    return this.table.rows[row]?.cells[column] ?? null;
  }

  onDown = (event: MouseEvent) => {
    const target = event.target as Element;
    if (event.button !== 0 || this.open?.view.dom.contains(target) || target.closest("button, [role=separator]")) return;
    const link = target.closest<HTMLElement>("[data-md-href]");
    event.preventDefault();
    if (link && wantsToFollow(event)) {
      this.view.state.facet(markdownDoors).follow(link.dataset.mdHref!, link.textContent ?? "");
      return;
    }
    const cell = target.closest<HTMLTableCellElement>("td, th");
    if (!cell) return;
    if (!this.write((cell.parentElement as HTMLTableRowElement).rowIndex, cell.cellIndex, "end")) return;
    // The cell's own editor takes the press on: a click, a double click, a drag.
    this.open!.view.contentDOM.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, cancelable: true, button: 0, buttons: 1, detail: event.detail,
      clientX: event.clientX, clientY: event.clientY, shiftKey: event.shiftKey,
    }));
  };

  onFocusOut = () => {
    setTimeout(() => {
      const at = this.view.root.activeElement;
      if (this.open && !this.open.view.dom.contains(at)) this.close();
    }, 0);
  };

  // Lines and cells by their place in the table's own text.

  /** The line of marks under the headings is no row of its own. */
  rowOf(at: number) {
    const line = this.widget.model.source.slice(0, at).split("\n").length - 1;
    return line < 2 ? 0 : line - 1;
  }

  rowStart(row: number) {
    const above = this.widget.model.source.split("\n").slice(0, row ? row + 1 : 0);
    return above.reduce((sum, line) => sum + line.length + 1, 0);
  }

  writtenAt() {
    const { open } = this;
    return open && Math.min(open.to, open.from + open.view.state.selection.main.head);
  }

  /** Into the cell that is there, or the first one of its row. */
  writeAt(at: number) {
    const { model } = this.widget;
    const row = this.rowOf(at);
    const slot = (column: number) => cellSlot(model, row, column, model.rows[row]?.cells[column]?.text ?? "");
    const column = Math.max(0, Array.from({ length: model.columns }, (_, x) => slot(x)).findIndex(({ from, to }) => at >= from && at <= to));
    if (!this.write(row, column, "start")) return false;
    const { open } = this;
    if (open) open.view.dispatch({ selection: { anchor: Math.max(0, Math.min(at - open.from, open.view.state.doc.length)) } });
    return true;
  }

  /** Opens a cell for writing. */
  write(row: number, column: number, at: "start" | "end" | "all"): boolean {
    const { model } = this.widget;
    const cell = this.cell(row, column);
    if (!cell) return false;
    if (this.view.state.readOnly) return false;
    if (this.open?.row !== row || this.open.column !== column) {
      this.close();
      const words = model.rows[row]!.cells[column]?.text ?? "";
      const slot = cellSlot(model, row, column, words);
      cell.replaceChildren();
      delete cell.dataset.words;
      cell.dataset.open = "";
      const heading = model.rows[0]!.cells[column]?.text || `Column ${column + 1}`;
      const view = openCell({
        parent: cell,
        words,
        label: row ? `${heading}, row ${row}` : `Heading of column ${column + 1}`,
        outer: this.view,
        onChange: (next, userEvent) => this.send(next, userEvent),
        onLeave: (way) => this.go(way),
      });
      this.open = { row, column, view, from: slot.from, to: slot.to, place: this.start() + slot.from };
    }
    const { view } = this.open;
    const end = view.state.doc.length;
    view.dispatch({ selection: at === "all" ? { anchor: 0, head: end } : { anchor: at === "start" ? 0 : end } });
    view.focus();
    cell.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    return true;
  }

  close() {
    const { open } = this;
    if (!open) return;
    lastCell.set(this.view, { id: this.widget.id, at: this.writtenAt()!, beside: this.view.state.selection.main.head });
    this.open = null;
    const cell = open.view.dom.parentElement;
    open.view.destroy();
    if (!cell) return;
    delete cell.dataset.open;
    this.finish(cell, this.widget.model.rows[open.row]?.cells[open.column]?.text ?? "");
  }

  /** What was written goes into the document, and only that. */
  send(words: string, userEvent: string | undefined) {
    const { open, view } = this;
    if (!open || view.state.readOnly) return;
    const { model } = this.widget;
    const fresh = open.from === open.to;
    const next = writeCell(words);
    const slot = cellSlot(model, open.row, open.column, next);
    // While it is being written in, a cell may end in a space the table would not count.
    const from = fresh ? slot.from : open.from;
    const to = fresh ? slot.to : open.to;
    const { before, after } = slot;
    const old = model.source.slice(from, to);
    const insert = before + next + after;
    let head = 0;
    while (head < old.length && head < insert.length && old[head] === insert[head]) head += 1;
    let tail = 0;
    while (tail < old.length - head && tail < insert.length - head && old[old.length - 1 - tail] === insert[insert.length - 1 - tail]) tail += 1;
    const start = this.start();
    open.from = from + before.length;
    open.to = open.from + next.length;
    open.place = start + open.to;
    this.sending = true;
    try {
      view.dispatch({
        changes: { from: start + from + head, to: start + to - tail, insert: insert.slice(head, insert.length - tail) },
        userEvent: userEvent ?? "input",
      });
    } finally {
      this.sending = false;
    }
  }

  start() {
    return this.view.posAtDOM(this.dom);
  }

  go(way: Way): boolean {
    const { open } = this;
    if (!open) return false;
    const { rows, columns } = this.widget.model;
    const last = rows.length - 1;
    const { row, column } = open;
    if (way === "next" || way === "right") {
      if (column + 1 < columns) return this.write(row, column + 1, way === "next" ? "all" : "start");
      if (row < last) return this.write(row + 1, 0, way === "next" ? "all" : "start");
      return way === "next" ? this.addRow(last, 0) : this.leave(1);
    }
    if (way === "back" || way === "left") {
      if (column) return this.write(row, column - 1, way === "back" ? "all" : "end");
      if (row) return this.write(row - 1, columns - 1, way === "back" ? "all" : "end");
      return way === "back" ? true : this.leave(-1);
    }
    if (way === "up") return row ? this.write(row - 1, column, "end") : this.leave(-1);
    if (way === "out") return this.leave(1);
    if (row < last) return this.write(row + 1, column, "end");
    return way === "enter" ? this.addRow(last, column) : this.leave(1);
  }

  /** On to the text around the table. With none there, the table's own text is shown to go on from. */
  leave(side: 1 | -1): boolean {
    const { view } = this;
    const start = this.start();
    const end = start + this.widget.model.source.length;
    const at = side > 0 ? Math.min(view.state.doc.length, end + 1) : Math.max(0, start - 1);
    this.close();
    view.focus();
    view.dispatch({ selection: { anchor: at }, scrollIntoView: true, userEvent: "select" });
    return true;
  }

  addRow(after: number, column: number): boolean {
    if (this.view.state.readOnly) return true;
    this.change([rowAfter(this.widget.model, after)]);
    return this.write(after + 1, column, "end");
  }

  addColumn() {
    if (this.view.state.readOnly) return;
    const column = this.widget.model.columns;
    this.change(columnAtEnd(this.widget.model));
    this.write(0, column, "end");
  }

  change(changes: readonly { from: number; to: number; insert: string }[]) {
    const start = this.start();
    this.view.dispatch(asOneStep({
      changes: changes.map(({ from, to, insert }) => ({ from: start + from, to: start + to, insert })),
      userEvent: "input",
    }));
  }

  adder(kind: "row" | "column", name: string, run: () => void) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "lens-md-add";
    button.dataset.kind = kind;
    button.title = name;
    button.setAttribute("aria-label", name);
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${PLUS}"/></svg>`;
    button.addEventListener("click", run);
    return button;
  }

  applyWidths() {
    const { widths } = this;
    this.table.toggleAttribute("data-pulled", widths !== null);
    this.table.style.width = widths ? `${widths.reduce((sum, width) => sum + width, 0)}px` : "";
    [...this.columns.children].forEach((column, i) => {
      (column as HTMLElement).style.width = widths ? `${widths[i]}px` : "";
    });
  }

  measured(): number[] {
    // To the hundredth, and never less: a column that loses half a pixel breaks its longest word.
    return [...(this.table.rows[0]?.cells ?? [])].map((cell) => Math.ceil(cell.getBoundingClientRect().width * 100) / 100);
  }

  keep() {
    if (this.widths) this.view.state.facet(markdownDoors).widths.write(this.widget.key, this.widths);
  }

  setWidth(column: number, width: number) {
    this.widths ??= this.measured();
    this.widths[column] = Math.max(LEAST, Math.round(width));
    this.applyWidths();
    this.placeBorders();
  }

  /** As wide as its longest words need on one line. */
  fit(column: number) {
    const before = this.widths ?? this.measured();
    this.dom.dataset.fitting = "";
    this.table.removeAttribute("data-pulled");
    this.table.style.width = "";
    [...this.columns.children].forEach((part) => { (part as HTMLElement).style.width = ""; });
    const wanted = this.measured()[column] ?? LEAST;
    delete this.dom.dataset.fitting;
    this.widths = before;
    this.setWidth(column, Math.min(MOST_WHEN_FITTED, wanted + 1));
    this.keep();
  }

  placeBorders() {
    const heads = [...(this.table.rows[0]?.cells ?? [])];
    while (this.borders.children.length > heads.length) this.borders.lastElementChild!.remove();
    while (this.borders.children.length < heads.length) this.borders.append(this.border(this.borders.children.length));
    const height = this.table.offsetHeight;
    heads.forEach((head, i) => {
      const border = this.borders.children[i] as HTMLElement;
      border.style.left = `${head.offsetLeft + head.offsetWidth}px`;
      border.style.height = `${height}px`;
      border.setAttribute("aria-label", `Width of ${this.widget.model.rows[0]!.cells[i]?.text || `column ${i + 1}`}`);
      border.setAttribute("aria-valuenow", String(Math.round(this.widths?.[i] ?? head.offsetWidth)));
    });
  }

  border(column: number) {
    const border = document.createElement("div");
    border.className = "lens-md-border";
    border.tabIndex = 0;
    border.title = "Pull to change the width. Double-click to fit";
    border.setAttribute("role", "separator");
    border.setAttribute("aria-orientation", "vertical");
    border.setAttribute("aria-valuemin", String(LEAST));
    border.addEventListener("keydown", (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        const now = this.widths?.[column] ?? this.measured()[column]!;
        this.setWidth(column, now + (event.key === "ArrowRight" ? STEP : -STEP));
        this.keep();
      } else if (event.key === "Enter") this.fit(column);
      else return;
      event.preventDefault();
      event.stopPropagation();
    });
    border.addEventListener("dblclick", () => this.fit(column));
    border.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const from = event.clientX;
      const width = this.widths?.[column] ?? this.measured()[column]!;
      let moved = false;
      border.setPointerCapture?.(event.pointerId);
      border.dataset.pulled = "";
      const move = (next: PointerEvent) => {
        if (!moved && Math.abs(next.clientX - from) < 2) return;
        moved = true;
        this.setWidth(column, width + next.clientX - from);
      };
      const end = () => {
        border.removeEventListener("pointermove", move);
        border.removeEventListener("pointerup", end);
        border.removeEventListener("pointercancel", end);
        delete border.dataset.pulled;
        if (moved) this.keep();
      };
      border.addEventListener("pointermove", move);
      border.addEventListener("pointerup", end);
      border.addEventListener("pointercancel", end);
    });
    return border;
  }
}
