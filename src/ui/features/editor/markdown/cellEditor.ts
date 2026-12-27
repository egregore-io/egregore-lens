import { isolateHistory, redo, standardKeymap, undo } from "@codemirror/commands";
import { openSearchPanel } from "@codemirror/search";
import { Annotation, EditorState, Prec, Transaction, type TransactionSpec } from "@codemirror/state";
import { EditorView, drawSelection, keymap } from "@codemirror/view";
import { finishedText } from "./finishedText";
import { cellMarkdown } from "./grammar";
import { markdownDoors } from "./doors";
import { touched } from "./touched";

export type Way = "next" | "back" | "enter" | "down" | "up" | "left" | "right" | "out";

/** Text put in from outside; it is in the document already. */
const fromDocument = Annotation.define<boolean>();

/**
 * The one cell being written in: a small editor over the words of the cell.
 * It keeps no history and no copy of the truth. Every change goes on to the
 * document at once, where undo, Save and everything else find it.
 */
export function openCell({ parent, words, label, outer, onChange, onLeave }: {
  parent: HTMLElement;
  words: string;
  label: string;
  outer: EditorView;
  onChange: (words: string, userEvent: string | undefined) => void;
  onLeave: (way: Way) => boolean;
}): EditorView {
  const leave = (way: Way) => () => onLeave(way);
  const onlyRow = (view: EditorView, forward: boolean) => {
    const { main } = view.state.selection;
    const at = view.coordsAtPos(main.head);
    const edge = view.coordsAtPos(forward ? view.state.doc.length : 0);
    return !at || !edge || Math.abs(at.top - edge.top) < (at.bottom - at.top) / 2;
  };
  const vertical = (forward: boolean) => (view: EditorView) =>
    onlyRow(view, forward) && onLeave(forward ? "down" : "up");
  const sideways = (forward: boolean) => (view: EditorView) => {
    const { main } = view.state.selection;
    return main.empty && main.head === (forward ? view.state.doc.length : 0) && onLeave(forward ? "right" : "left");
  };
  const onDocument = (run: (view: EditorView) => boolean) => () => {
    run(outer);
    return true;
  };
  return new EditorView({
    parent,
    state: EditorState.create({
      doc: words,
      selection: { anchor: words.length },
      extensions: [
        Prec.highest(keymap.of([
          { key: "Tab", run: leave("next"), shift: leave("back") },
          { key: "Enter", run: leave("enter"), shift: leave("up") },
          { key: "Escape", run: leave("out") },
          { key: "ArrowDown", run: vertical(true) },
          { key: "ArrowUp", run: vertical(false) },
          { key: "ArrowRight", run: sideways(true) },
          { key: "ArrowLeft", run: sideways(false) },
          { key: "Mod-z", run: onDocument(undo), shift: onDocument(redo), preventDefault: true },
          { key: "Mod-y", run: onDocument(redo), preventDefault: true },
          { key: "Mod-f", run: onDocument(openSearchPanel), preventDefault: true },
        ])),
        keymap.of(standardKeymap),
        EditorView.domEventHandlers({
          beforeinput(event) {
            if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") return false;
            event.preventDefault();
            (event.inputType === "historyUndo" ? undo : redo)(outer);
            return true;
          },
        }),
        // A cell is one line, whatever is put in.
        EditorView.clipboardInputFilter.of((text) => text.replace(/\s*[\r\n]+\s*/g, " ")),
        EditorState.changeFilter.of((tr) => Boolean(tr.annotation(fromDocument)) || !outer.state.readOnly),
        EditorView.contentAttributes.of({ "aria-label": label, "aria-multiline": "false" }),
        EditorView.lineWrapping,
        drawSelection(),
        cellMarkdown,
        touched,
        finishedText,
        markdownDoors.of(outer.state.facet(markdownDoors)),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged || update.transactions.every((tr) => tr.annotation(fromDocument))) return;
          onChange(update.state.doc.toString(), update.transactions.at(-1)?.annotation(Transaction.userEvent));
        }),
      ],
    }),
  });
}

/** What the document says the cell holds now (an undo, a change on disk). */
export function setCellWords(view: EditorView, words: string) {
  const old = view.state.doc.toString();
  if (old === words) return;
  let from = 0;
  while (from < old.length && from < words.length && old[from] === words[from]) from += 1;
  let end = 0;
  while (end < old.length - from && end < words.length - from && old[old.length - 1 - end] === words[words.length - 1 - end]) end += 1;
  view.dispatch({
    changes: { from, to: old.length - end, insert: words.slice(from, words.length - end) },
    annotations: fromDocument.of(true),
  });
}

/** A step of its own in the history. */
export function asOneStep(spec: TransactionSpec): TransactionSpec {
  return { ...spec, annotations: isolateHistory.of("full") };
}
