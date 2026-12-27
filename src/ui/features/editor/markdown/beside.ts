import { EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap, type Command } from "@codemirror/view";
import { tableBeside } from "./tableField";
import { enterTable } from "./tableWidget";

/** The cursor is on the last (or first) row of its line as it is drawn. */
function onEdgeRow(view: EditorView, forward: boolean) {
  const { head } = view.state.selection.main;
  const line = view.state.doc.lineAt(head);
  const at = view.coordsAtPos(head);
  const edge = view.coordsAtPos(forward ? line.to : line.from);
  return !at || !edge || Math.abs(at.top - edge.top) < (at.bottom - at.top) / 2;
}

const into = (side: 1 | -1, vertical: boolean): Command => (view) => {
  const { main, ranges } = view.state.selection;
  if (!main.empty || ranges.length > 1) return false;
  const line = view.state.doc.lineAt(main.head);
  if (vertical ? !onEdgeRow(view, side > 0) : main.head !== (side > 0 ? line.to : line.from)) return false;
  const table = tableBeside(view.state, side > 0 ? line.to + 1 : line.from - 1, side);
  if (!table) return false;
  return enterTable(view, table.id, vertical ? (side > 0 ? "above" : "below") : side > 0 ? "before" : "after");
};

/** Delete against a table goes into it. It never glues words to its last row. */
const deleteInto = (side: 1 | -1): Command => (view) => {
  const { main } = view.state.selection;
  if (!main.empty) return false;
  const line = view.state.doc.lineAt(main.head);
  if (main.head !== (side > 0 ? line.to : line.from)) return false;
  const table = tableBeside(view.state, side > 0 ? line.to + 1 : line.from - 1, side);
  if (!table) return false;
  if (!line.length && !view.state.readOnly) {
    view.dispatch({
      changes: side > 0 ? { from: line.from, to: line.to + 1 } : { from: line.from - 1, to: line.to },
      userEvent: "delete",
    });
  }
  return enterTable(view, table.id, side > 0 ? "before" : "after");
};

/** The empty line under a table: words written there would become its next row. */
function underTable(state: EditorState, at: number) {
  const line = state.doc.lineAt(at);
  return line.length === 0 && line.from > 0 && tableBeside(state, line.from - 1, -1) !== null;
}

const apart = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent("input") || tr.isUserEvent("input.type.compose")) return tr;
  let at = -1;
  let count = 0;
  tr.changes.iterChanges((from, to, _fromB, _toB, text) => {
    count += 1;
    if (from === to && text.line(1).text.trim() !== "") at = from;
  });
  if (count !== 1 || at < 0 || !underTable(tr.startState, at)) return tr;
  return [tr, { changes: { from: at, insert: "\n" }, sequential: true }];
});

/** An input method writes past every filter, so the line is made before it begins. */
const apartForComposition = EditorView.domEventHandlers({
  keydown(event, view) {
    if (event.keyCode !== 229 || view.composing || view.state.readOnly) return false;
    const { main } = view.state.selection;
    if (main.empty && underTable(view.state, main.head)) {
      view.dispatch({ changes: { from: main.head, insert: "\n" }, selection: { anchor: main.head + 1 }, userEvent: "input" });
    }
    return false;
  },
});

/** Above the keys of the editor, below those of Vim. */
export const besideTables: Extension = [
  Prec.high(keymap.of([
    { key: "ArrowDown", run: into(1, true) },
    { key: "ArrowUp", run: into(-1, true) },
    { key: "ArrowRight", run: into(1, false) },
    { key: "ArrowLeft", run: into(-1, false) },
    { key: "Backspace", run: deleteInto(-1) },
    { key: "Delete", run: deleteInto(1) },
  ])),
  apart,
  apartForComposition,
];
