import { Facet, StateEffect, StateField, Transaction, type EditorState, type Extension, type Text } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  gutter,
  gutterLineClass,
  lineNumbers,
  type BlockInfo,
  type DecorationSet,
} from "@codemirror/view";
import { RangeSet, type Range } from "@codemirror/state";

// Comments on line ranges, from the line-number gutter (Earl: "highlight line
// numbers and make it into a comment thread"). Click a number to choose that
// line, shift-click or drag for a range; a comment control appears beside the
// last chosen line, and lines that already carry threads show a mark that
// opens them.
//
// The chosen lines are this feature's own decoration state, never the editor
// selection (vim would enter Visual mode, typing would replace it), and the
// gutter is outside contentDOM, so it works read-only and with vim alike.
// Threads come in through an effect; their ranges map through every change, so
// marks follow typing and external refreshes. Events go out through the
// options' callback. The view is never remounted for any of this.

/** 1-based, inclusive source lines. */
export type LineRange = { start: number; end: number };

/** A thread drawn in the gutter: where its comment is now. */
export type LineThread = LineRange & {
  alias: string;
  state: "open" | "resolved";
  drift?: "edited" | "drifted";
  /** Spoken and hover text of its mark. */
  label: string;
};

export type LineCommentOptions = {
  /** False while the host offers no comments here: the feature stays inert. */
  enabled: () => boolean;
  /** Start a thread on `range`, or open the threads there (`threadAlias`). */
  onLineRangeComment: (range: LineRange, threadAlias?: string) => void;
};

/** The chosen lines as anchor and head (anchor is where the click started). */
export type LineChoice = { anchor: number; head: number };

/** Click a line (a new choice) or extend the current one to it (shift-click, drag). */
export function chooseLines(current: LineChoice | null, line: number, extend: boolean): LineChoice {
  return extend && current ? { anchor: current.anchor, head: line } : { anchor: line, head: line };
}

export function lineRangeOf(choice: LineChoice): LineRange {
  return { start: Math.min(choice.anchor, choice.head), end: Math.max(choice.anchor, choice.head) };
}

/** Choose lines (or clear the choice with null). */
export const setLineChoice = StateEffect.define<LineChoice | null>();
/** Replace the threads drawn in the gutter. */
export const setLineThreads = StateEffect.define<readonly LineThread[]>();

const lineCommentOptions = Facet.define<LineCommentOptions, LineCommentOptions | null>({
  combine: (values) => values[0] ?? null,
});

// Kept as document positions so they follow edits; read back as line numbers.
type ChoiceAt = { anchor: number; head: number };
type ThreadAt = { from: number; to: number; thread: LineThread };

function lineStart(doc: Text, line: number): number {
  return doc.line(Math.min(Math.max(line, 1), doc.lines)).from;
}

function lineEnd(doc: Text, line: number): number {
  return doc.line(Math.min(Math.max(line, 1), doc.lines)).to;
}

function placeThread(doc: Text, thread: LineThread): ThreadAt {
  const from = lineStart(doc, thread.start);
  return { from, to: Math.max(from, lineEnd(doc, thread.end)), thread };
}

const choiceField = StateField.define<ChoiceAt | null>({
  create: () => null,
  update(value, tr) {
    if (value && tr.docChanged) {
      value = { anchor: tr.changes.mapPos(value.anchor), head: tr.changes.mapPos(value.head) };
    }
    for (const effect of tr.effects) {
      if (effect.is(setLineChoice)) {
        value = effect.value
          ? { anchor: lineStart(tr.newDoc, effect.value.anchor), head: lineStart(tr.newDoc, effect.value.head) }
          : null;
      }
    }
    return value;
  },
});

const threadsField = StateField.define<readonly ThreadAt[]>({
  create: () => [],
  update(value, tr) {
    let next = value;
    if (tr.docChanged) {
      // The user's own edits move marks with their text. A refresh from disk
      // (kept out of the undo history) brings the file the host's line
      // numbers already describe: those are placed again, never shifted twice.
      const refresh = tr.annotation(Transaction.addToHistory) === false;
      next = refresh
        ? next.map((at) => placeThread(tr.newDoc, at.thread))
        : next.map((at) => ({ ...at, from: tr.changes.mapPos(at.from, 1), to: tr.changes.mapPos(at.to, -1) }));
    }
    for (const effect of tr.effects) {
      if (effect.is(setLineThreads)) next = effect.value.map((thread) => placeThread(tr.newDoc, thread));
    }
    return next;
  },
});

/** The chosen range now, as line numbers. */
export function chosenLines(state: EditorState): LineRange | null {
  const choice = state.field(choiceField, false);
  if (!choice) return null;
  return lineRangeOf({
    anchor: state.doc.lineAt(choice.anchor).number,
    head: state.doc.lineAt(choice.head).number,
  });
}

/** True when the host offers comments in this editor now. */
export function lineCommentsAvailable(view: EditorView): boolean {
  return view.state.facet(lineCommentOptions)?.enabled() ?? false;
}

/**
 * The keyboard route (the right-click menu's "Comment on lines"): the lines
 * of the editor selection become the chosen lines, and a comment starts there.
 * A selection that ends at the start of a line does not include that line.
 */
export function commentOnSelectedLines(view: EditorView): boolean {
  const options = view.state.facet(lineCommentOptions);
  if (!options?.enabled()) return false;
  const { from, to } = view.state.selection.main;
  const first = view.state.doc.lineAt(from);
  let last = view.state.doc.lineAt(to);
  if (to > from && to === last.from && last.number > first.number) last = view.state.doc.line(last.number - 1);
  const range = { start: first.number, end: last.number };
  view.dispatch({ effects: setLineChoice.of({ anchor: range.start, head: range.end }) });
  options.onLineRangeComment(range);
  return true;
}

/** The threads now, at the lines their ranges have moved to. */
export function lineThreadsNow(state: EditorState): LineThread[] {
  return (state.field(threadsField, false) ?? []).map(({ from, to, thread }) => ({
    ...thread,
    start: state.doc.lineAt(from).number,
    end: Math.max(state.doc.lineAt(from).number, state.doc.lineAt(to).number),
  }));
}

const ICON_ADD =
  '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M12 7v6"/><path d="M9 10h6"/></svg>';
const ICON_THREAD =
  '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>';
const ICON_DRIFT =
  '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';

function button(className: string, label: string, icon: string, onClick: () => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.setAttribute("aria-label", label);
  element.title = label;
  element.innerHTML = icon;
  // The gutter's own mousedown would choose lines; a button is its own control.
  element.addEventListener("mousedown", (event) => event.stopPropagation());
  element.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return element;
}

/** One gutter line: the threads that start there, and the control beside the last chosen line. */
class LineCommentMarker extends GutterMarker {
  constructor(
    readonly threads: readonly LineThread[],
    readonly add: LineRange | null,
  ) {
    super();
  }

  eq(other: GutterMarker): boolean {
    return (
      other instanceof LineCommentMarker &&
      JSON.stringify(other.threads) === JSON.stringify(this.threads) &&
      JSON.stringify(other.add) === JSON.stringify(this.add)
    );
  }

  toDOM(view: EditorView): Node {
    const box = document.createElement("span");
    box.className = "cm-lens-line-comment";
    const options = () => view.state.facet(lineCommentOptions);
    if (this.threads.length) {
      const open = this.threads.filter((thread) => thread.state === "open");
      const drift = this.threads.some((thread) => thread.drift === "drifted")
        ? "drifted"
        : this.threads.some((thread) => thread.drift === "edited") ? "edited" : undefined;
      const first = this.threads[0]!;
      const mark = button(
        "cm-lens-line-comment-mark",
        this.threads.map((thread) => thread.label).join("; "),
        drift === "drifted" ? ICON_DRIFT : ICON_THREAD,
        () => options()?.onLineRangeComment({ start: first.start, end: first.end }, first.alias),
      );
      mark.dataset.state = open.length ? "open" : "resolved";
      if (drift) mark.dataset.drift = drift;
      if (this.threads.length > 1) {
        const count = document.createElement("span");
        count.className = "cm-lens-line-comment-count";
        count.textContent = String(this.threads.length);
        mark.append(count);
      }
      box.append(mark);
    }
    if (this.add) {
      const range = this.add;
      const label = range.start === range.end
        ? `Comment on line ${range.start}`
        : `Comment on lines ${range.start} to ${range.end}`;
      box.append(button("cm-lens-line-comment-add", label, ICON_ADD, () => options()?.onLineRangeComment(range)));
    }
    return box;
  }
}

const chosenLineDecoration = Decoration.line({ class: "cm-lens-chosen-line" });
const chosenGutterMarker = new (class extends GutterMarker {
  elementClass = "cm-lens-chosen-gutter";
})();

function chosenDecorations(state: EditorState): DecorationSet {
  const range = chosenLines(state);
  if (!range) return Decoration.none;
  const marks: Range<Decoration>[] = [];
  for (let line = range.start; line <= range.end; line += 1) {
    marks.push(chosenLineDecoration.range(state.doc.line(line).from));
  }
  return Decoration.set(marks);
}

function chosenGutter(state: EditorState): RangeSet<GutterMarker> {
  const range = chosenLines(state);
  if (!range) return RangeSet.empty;
  const marks: Range<GutterMarker>[] = [];
  for (let line = range.start; line <= range.end; line += 1) {
    marks.push(chosenGutterMarker.range(state.doc.line(line).from));
  }
  return RangeSet.of(marks);
}

function lineOf(view: EditorView, block: BlockInfo): number {
  return view.state.doc.lineAt(block.from).number;
}

export function lineCommentsFeature(options: LineCommentOptions): Extension {
  return [
    lineCommentOptions.of(options),
    choiceField,
    threadsField,
    EditorView.decorations.compute([choiceField], chosenDecorations),
    gutterLineClass.compute([choiceField], chosenGutter),
    // Merged into the core's line numbers (CodeMirror combines every
    // lineNumbers config's handlers and draws the gutter once).
    lineNumbers({
      domEventHandlers: {
        mousedown(view, block, event) {
          const mouse = event as MouseEvent;
          if (mouse.button !== 0 || !options.enabled()) return false;
          const line = lineOf(view, block);
          const now = chosenLines(view.state);
          const current = view.state.field(choiceField, false);
          const currentChoice = current
            ? { anchor: view.state.doc.lineAt(current.anchor).number, head: view.state.doc.lineAt(current.head).number }
            : null;
          // A second click on the one chosen line clears the choice.
          if (!mouse.shiftKey && now && now.start === line && now.end === line) {
            view.dispatch({ effects: setLineChoice.of(null) });
            return true;
          }
          const choice = chooseLines(currentChoice, line, mouse.shiftKey);
          view.dispatch({ effects: setLineChoice.of(choice) });
          const doc = view.dom.ownerDocument;
          const follow = (move: MouseEvent) => {
            const over = view.lineBlockAtHeight(move.clientY - view.documentTop);
            const head = lineOf(view, over);
            const latest = view.state.field(choiceField, false);
            const headNow = latest ? view.state.doc.lineAt(latest.head).number : null;
            if (head !== headNow) view.dispatch({ effects: setLineChoice.of({ anchor: choice.anchor, head }) });
          };
          const release = () => {
            doc.removeEventListener("mousemove", follow);
            doc.removeEventListener("mouseup", release);
          };
          doc.addEventListener("mousemove", follow);
          doc.addEventListener("mouseup", release);
          return true;
        },
      },
    }),
    gutter({
      class: "cm-lens-line-comments",
      lineMarker(view, block) {
        if (!options.enabled()) return null;
        const line = lineOf(view, block);
        const threads = lineThreadsNow(view.state).filter((thread) => thread.start === line);
        const range = chosenLines(view.state);
        const add = range && range.end === line ? range : null;
        return threads.length || add ? new LineCommentMarker(threads, add) : null;
      },
      lineMarkerChange: (update) =>
        update.startState.field(choiceField, false) !== update.state.field(choiceField, false) ||
        update.startState.field(threadsField, false) !== update.state.field(threadsField, false),
    }),
    EditorView.baseTheme({
      ".cm-lens-line-comments .cm-gutterElement": { padding: "0 2px" },
      // One text row tall, so on a wrapped line it sits beside the line number.
      ".cm-lens-line-comment": { display: "inline-flex", alignItems: "center", gap: "2px", height: "1lh" },
      ".cm-lens-line-comment-mark, .cm-lens-line-comment-add": {
        display: "inline-flex",
        alignItems: "center",
        gap: "1px",
        height: "16px",
        minWidth: "16px",
        padding: "0 2px",
        border: "1px solid transparent",
        borderRadius: "var(--lens-radius-xs, 4px)",
        background: "transparent",
        color: "var(--lens-text-muted)",
        font: "inherit",
        fontSize: "10px",
        cursor: "pointer",
      },
      ".cm-lens-line-comment-mark svg, .cm-lens-line-comment-add svg": { width: "12px", height: "12px", flex: "none" },
      ".cm-lens-line-comment-mark": {
        borderColor: "var(--lens-border-subtle)",
        background: "var(--lens-surface-raised)",
        color: "var(--lens-text-secondary)",
      },
      ".cm-lens-line-comment-mark[data-state=resolved]": { opacity: "0.6" },
      ".cm-lens-line-comment-mark[data-drift]": { color: "var(--lens-warning, var(--lens-text-secondary))" },
      ".cm-lens-line-comment-add": { color: "var(--lens-accent)" },
      ".cm-lens-line-comment-mark:hover, .cm-lens-line-comment-add:hover": {
        borderColor: "var(--lens-accent)",
        color: "var(--lens-text-primary)",
      },
      ".cm-lens-line-comment-mark:focus-visible, .cm-lens-line-comment-add:focus-visible": {
        outline: "2px solid var(--lens-border-focus)",
        outlineOffset: "1px",
      },
      ".cm-lens-chosen-line": {
        backgroundColor: "color-mix(in srgb, var(--lens-accent) 12%, transparent)",
      },
      ".cm-lineNumbers .cm-lens-chosen-gutter": {
        color: "var(--lens-accent)",
        backgroundColor: "color-mix(in srgb, var(--lens-accent) 12%, transparent)",
      },
      ".cm-lineNumbers .cm-gutterElement": { cursor: "pointer" },
    }),
  ];
}
