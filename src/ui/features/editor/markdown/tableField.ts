import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { RangeSet, StateField, type EditorState, type Extension, type Range, type Transaction } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { MOST_CELLS, MOST_ROWS, namesInOrder, readTable, tableName, type TableModel } from "./tableModel";
import { touchedSpans } from "./touched";
import { cursorInTable, tableOnPage, TableWidget } from "./tableWidget";
import { drawnBlocks } from "../place";


type Drawn = Readonly<{ id: number; from: number; to: number; model: TableModel; widget: TableWidget }>;
type Tables = Readonly<{ drawn: readonly Drawn[]; open: ReadonlySet<number>; decorations: DecorationSet }>;
type Found = Readonly<{ from: number; to: number; model: TableModel }>;

const HOLDERS = new Set(["Document", "Blockquote", "BulletList", "OrderedList", "ListItem"]);
let lastId = 0;

function tableAt(state: EditorState, node: { from: number; to: number }): Found | null {
  const first = state.doc.lineAt(node.from);
  if (!/^[ \t>]*$/.test(first.text.slice(0, node.from - first.from))) return null;
  const to = state.doc.lineAt(node.to).to;
  if (state.doc.lineAt(to).number - first.number > MOST_ROWS) return null;
  const model = readTable(state.doc.sliceString(first.from, to));
  return model && model.rows.length * model.columns <= MOST_CELLS ? { from: first.from, to, model } : null;
}

function tablesBetween(state: EditorState, from: number, to: number): Found[] {
  const found: Found[] = [];
  syntaxTree(state).iterate({
    from,
    to,
    enter(node) {
      if (node.name === "Table") {
        const table = tableAt(state, node);
        if (table) found.push(table);
        return false;
      }
      return node.type.isAnonymous || HOLDERS.has(node.name);
    },
  });
  return found;
}

/** What a place is in, outermost last: the same before and after an edit when the edit ends above it. */
function around(state: EditorState, at: number) {
  let names = "";
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(at, 1); node; node = node.parent) names += `${node.name} `;
  return names;
}

function opened(state: EditorState, drawn: readonly Drawn[], before?: ReadonlySet<number>): ReadonlySet<number> {
  const open = new Set<number>();
  for (const span of touchedSpans(state)) {
    for (const table of drawn) {
      const inside = (at: number) => at > table.from && at < table.to;
      if (span.from === span.to ? span.from >= table.from && span.from <= table.to : inside(span.from) || inside(span.to)) {
        open.add(table.id);
      }
    }
  }
  return before && before.size === open.size && [...open].every((id) => before.has(id)) ? before : open;
}

function settle(state: EditorState, found: readonly Found[], known: readonly Drawn[], open?: ReadonlySet<number>): Tables {
  const nameOf = namesInOrder();
  let next = 0;
  const drawn = found.map((table): Drawn => {
    while (next < known.length && known[next]!.to < table.from) next += 1;
    const old = next < known.length && known[next]!.from <= table.to ? known[next++]! : null;
    const key = nameOf(tableName(table.model));
    const model = old?.model.source === table.model.source ? old.model : table.model;
    if (old && old.model === model && old.widget.key === key) {
      return old.from === table.from && old.to === table.to ? old : { ...old, from: table.from, to: table.to };
    }
    const id = old?.id ?? ++lastId;
    return { id, from: table.from, to: table.to, model, widget: new TableWidget(id, model, key) };
  });
  const now = opened(state, drawn, open);
  return { drawn, open: now, decorations: decorate(drawn, now) };
}

function decorate(drawn: readonly Drawn[], open: ReadonlySet<number>): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  for (const table of drawn) {
    if (!open.has(table.id)) ranges.push(Decoration.replace({ widget: table.widget, block: true }).range(table.from, table.to));
  }
  return RangeSet.of(ranges);
}

function edited(value: Tables, tr: Transaction): Tables {
  const { state, startState, changes } = tr;
  let from = state.doc.length;
  let to = 0;
  changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
    from = Math.min(from, fromB);
    to = Math.max(to, toB);
  });
  // One line more on both sides: what was typed may join a table, or part from it.
  from = Math.max(0, state.doc.lineAt(from).from - 1);
  to = Math.min(state.doc.length, state.doc.lineAt(to).to + 1);
  const moved = value.drawn.map((table) => ({
    ...table, from: changes.mapPos(table.from, 1), to: changes.mapPos(table.to, -1),
  })).filter((table) => table.from < table.to);
  if (!syntaxTreeAvailable(state, to)) {
    // Not read that far yet: a table is still one if its text is.
    const still = moved.flatMap((table): Found[] => {
      if (table.to < from || table.from > to) return [table];
      const start = state.doc.lineAt(table.from).from;
      const end = state.doc.lineAt(table.to).to;
      const model = readTable(state.doc.sliceString(start, end));
      return model ? [{ from: start, to: end, model }] : [];
    });
    return settle(state, still, moved, value.open);
  }
  const old = changes.invertedDesc.mapPos(to, 1);
  const end = Math.min(syntaxTree(state).length, state.doc.length);
  const same = to >= state.doc.length || (syntaxTreeAvailable(startState, old) && around(startState, old) === around(state, to));
  if (!same) return settle(state, tablesBetween(state, 0, end), moved, value.open);
  const near = tablesBetween(state, from, to);
  const low = Math.min(from, near[0]?.from ?? from);
  const high = Math.max(to, near.at(-1)?.to ?? to);
  return settle(state, [
    ...moved.filter((table) => table.to < low),
    ...near,
    ...moved.filter((table) => table.from > high),
  ], moved, value.open);
}

export const tableField = StateField.define<Tables>({
  create: (state) => settle(state, tablesBetween(state, 0, state.doc.length), []),
  update(value, tr) {
    const { state, startState } = tr;
    if (tr.docChanged) return edited(value, tr);
    const tree = syntaxTree(state);
    const before = syntaxTree(startState);
    if (tree !== before) {
      // The file is read on in the background: only the new part is looked at.
      const from = tree.length > before.length ? Math.max(0, before.length - 1) : 0;
      const fresh = tablesBetween(state, from, tree.length);
      if (!fresh.length && !value.drawn.some((table) => table.to >= from)) return value;
      const start = Math.min(from, fresh[0]?.from ?? from);
      return settle(state, [...value.drawn.filter((table) => table.to < start), ...fresh], value.drawn, value.open);
    }
    if (touchedSpans(state) !== touchedSpans(startState)) {
      const open = opened(state, value.drawn, value.open);
      return open === value.open ? value : { ...value, open, decorations: decorate(value.drawn, open) };
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

/** A table drawn as one now (not shown as its text), by its id. */
export function drawnTable(state: EditorState, id: number): Drawn | null {
  return state.field(tableField, false)?.drawn.find((table) => table.id === id) ?? null;
}

/** The drawn table that begins (`side` 1) or ends (`side` -1) at this place. */
export function tableBeside(state: EditorState, at: number, side: 1 | -1): Drawn | null {
  const tables = state.field(tableField, false);
  return tables?.drawn.find((table) => (side > 0 ? table.from : table.to) === at && !tables.open.has(table.id)) ?? null;
}

export const drawnTables: Extension = tableField;

/** The tables that are drawn, and not open as text. */
const closed = (view: EditorView) => {
  const tables = view.state.field(tableField, false);
  return tables?.drawn.filter((table) => !tables.open.has(table.id)) ?? [];
};
const holding = (view: EditorView, pos: number) => {
  const table = closed(view).find(({ from, to }) => pos >= from && pos <= to);
  const part = table && tableOnPage(view, table.id);
  return part ? { part, at: pos - table.from } : null;
};

/** Finds a line of the file in a drawn table, and the cursor's way into it. */
export const linesOfTables = drawnBlocks.of({
  at(view, y) {
    for (const table of closed(view)) {
      const rows = [...tableOnPage(view, table.id)?.table.rows ?? []].map((row) => row.getBoundingClientRect());
      if (!rows.length || y < rows[0]!.top || y >= rows.at(-1)!.bottom) continue;
      return table.from + tableOnPage(view, table.id)!.rowStart(rows.findIndex((row) => row.bottom > y));
    }
    return null;
  },
  box(view, pos) {
    const found = holding(view, pos);
    return found?.part.table.rows[found.part.rowOf(found.at)]?.getBoundingClientRect() ?? null;
  },
  cursor(view) {
    for (const table of closed(view)) {
      const at = cursorInTable(view, table.id);
      if (at !== null) return table.from + at;
    }
    return null;
  },
  write(view, pos) {
    const found = holding(view, pos);
    return found ? found.part.writeAt(found.at) : false;
  },
});
