import {
  Compartment,
  Facet,
  RangeSet,
  StateEffect,
  StateField,
  Transaction,
  EditorState,
  type Extension,
  type Range,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  gutter,
  gutterLineClass,
  keymap,
  lineNumbers,
  showTooltip,
  type BlockInfo,
  type DecorationSet,
  type Rect,
  type Tooltip,
  type TooltipView,
} from "@codemirror/view";

// Comments on line ranges, from the line-number gutter (Owner: "highlight line
// numbers and make it into a comment thread"). Click a number to choose that
// line, shift-click or drag for a range; a comment control appears beside the
// last chosen line, and lines that already carry threads show a mark that
// opens them.
//
// The chosen lines are this feature's own decoration state, never the editor
// selection (vim would enter Visual mode, typing would replace it), and the
// gutter is outside contentDOM, so it works read-only and with vim alike.
// Threads come in as data through an effect. The user's own edits move marks
// and the choice with their text; host data re-sent unchanged leaves them
// there, and only new or host-moved threads are placed from the host's line
// numbers. A refresh from disk (`Transaction.remote`) places them again.
//
// Assistive technology: CodeMirror hides the gutters (aria-hidden), so the
// thread marks there are pointer-only (never tab stops). The comment control
// is a tooltip outside the gutters; the code itself is a tab stop while
// comments are on (also read-only), and Ctrl/Cmd+Alt+C chooses the
// selection's lines and moves focus to that control. Its panel lists the
// threads that start in the chosen lines, so the keyboard opens them too.
//
// Off (no host, or the host said null): nothing is installed beyond two
// empty fields, so no pointer cursor, choice or tab stop anywhere else.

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

/** What the host offers: the threads, and why new comments are off now (if they are). */
export type LineComments = { threads: readonly LineThread[]; blocked?: string | null };

export type LineCommentOptions = {
  /** False while the host offers no comments here: the feature stays inert. */
  enabled: () => boolean;
  /** Start a new thread on `range` (no aliases), or open these threads by identity. */
  onLineRangeComment: (range: LineRange, threadAliases?: readonly string[]) => void;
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
/** The host's whole offer; null turns comments off here. */
export const setLineComments = StateEffect.define<LineComments | null>();

const lineCommentOptions = Facet.define<LineCommentOptions, LineCommentOptions | null>({
  combine: (values) => values[0] ?? null,
});

// Kept as document positions so they follow edits; read back as line numbers.
type ChoiceAt = { anchor: number; head: number };
/** `thread` is the host's data as given; `from`/`to` are where it is now. */
type ThreadAt = { from: number; to: number; thread: LineThread };
type ThreadsState = { list: readonly ThreadAt[]; blocked: string | null };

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

/** New host data: a thread the host has not moved keeps its mapped place. */
function reconcile(doc: Text, current: readonly ThreadAt[], incoming: readonly LineThread[]): ThreadAt[] {
  const byAlias = new Map(current.map((at) => [at.thread.alias, at]));
  return incoming.map((thread) => {
    const known = byAlias.get(thread.alias);
    return known && known.thread.start === thread.start && known.thread.end === thread.end
      ? { from: known.from, to: known.to, thread }
      : placeThread(doc, thread);
  });
}

const choiceField = StateField.define<ChoiceAt | null>({
  create: () => null,
  update(value, tr) {
    // Line starts: text inserted at one stays on the line above it.
    if (value && tr.docChanged) {
      value = { anchor: tr.changes.mapPos(value.anchor, 1), head: tr.changes.mapPos(value.head, 1) };
    }
    for (const effect of tr.effects) {
      if (effect.is(setLineChoice)) {
        value = effect.value
          ? { anchor: lineStart(tr.newDoc, effect.value.anchor), head: lineStart(tr.newDoc, effect.value.head) }
          : null;
      } else if (effect.is(setLineComments) && !effect.value) {
        value = null;
      }
    }
    return value;
  },
});

const NO_THREADS: ThreadsState = { list: [], blocked: null };

const threadsField = StateField.define<ThreadsState>({
  create: () => NO_THREADS,
  update(value, tr) {
    let { list, blocked } = value;
    if (tr.docChanged) {
      // A refresh from disk brings the file the host's numbers describe:
      // placed again, never shifted twice. The user's edits move marks.
      list = tr.annotation(Transaction.remote) === true
        ? list.map((at) => placeThread(tr.newDoc, at.thread))
        : list.map((at) => ({ ...at, from: tr.changes.mapPos(at.from, 1), to: tr.changes.mapPos(at.to, -1) }));
    }
    for (const effect of tr.effects) {
      if (effect.is(setLineThreads)) {
        list = reconcile(tr.newDoc, list, effect.value);
      } else if (effect.is(setLineComments)) {
        list = effect.value ? reconcile(tr.newDoc, list, effect.value.threads) : [];
        blocked = effect.value?.blocked ?? null;
      }
    }
    return list === value.list && blocked === value.blocked ? value : { list, blocked };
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

/** The line the choice ended on (a click, a drag's end, a selection's head): the one in view. */
export function chosenHead(state: EditorState): number | null {
  const choice = state.field(choiceField, false);
  return choice ? state.doc.lineAt(choice.head).number : null;
}

/** The threads now, at the lines their ranges have moved to. */
export function lineThreadsNow(state: EditorState): LineThread[] {
  return (state.field(threadsField, false)?.list ?? []).map(({ from, to, thread }) => ({
    ...thread,
    start: state.doc.lineAt(from).number,
    end: Math.max(state.doc.lineAt(from).number, state.doc.lineAt(to).number),
  }));
}

/** Why new comments are off here now (null: they are not). */
export function lineCommentsBlocked(state: EditorState): string | null {
  return state.field(threadsField, false)?.blocked ?? null;
}

// One compartment holds every affordance; the host's offer switches it.
const affordances = new Compartment();
let ACTIVE: Extension = [];

function isActive(state: EditorState): boolean {
  return affordances.get(state) === ACTIVE;
}

/** True when the host offers comments in this editor now. */
export function lineCommentsAvailable(view: EditorView): boolean {
  return isActive(view.state) && (view.state.facet(lineCommentOptions)?.enabled() ?? false);
}

/** The selection's lines; a selection that ends at the start of a line does not include it. */
function selectionLines(state: EditorState): LineRange {
  const { from, to } = state.selection.main;
  const first = state.doc.lineAt(from);
  let last = state.doc.lineAt(to);
  if (to > from && to === last.from && last.number > first.number) last = state.doc.line(last.number - 1);
  return { start: first.number, end: last.number };
}

/**
 * The menu's route ("Comment on lines"): the selection's lines become the
 * chosen lines, and a comment starts there unless the host refuses now.
 */
export function commentOnSelectedLines(view: EditorView): boolean {
  if (!lineCommentsAvailable(view)) return false;
  const range = selectionLines(view.state);
  view.dispatch({ effects: setLineChoice.of({ anchor: range.start, head: range.end }) });
  if (lineCommentsBlocked(view.state)) return false;
  view.state.facet(lineCommentOptions)?.onLineRangeComment(range);
  return true;
}

/**
 * The keyboard's route (Ctrl/Cmd+Alt+C): choose the selection's lines (their
 * head where the selection's head is) and focus the control: "Open comments"
 * when threads start there, else "Comment".
 */
export function chooseSelectedLines(view: EditorView): boolean {
  if (!lineCommentsAvailable(view)) return false;
  const range = selectionLines(view.state);
  const head = view.state.doc.lineAt(view.state.selection.main.head).number;
  const backward = head <= range.start && range.start !== range.end;
  view.dispatch({
    effects: setLineChoice.of(backward ? { anchor: range.end, head: range.start } : { anchor: range.start, head: range.end }),
  });
  const control = view.dom.querySelector<HTMLElement>(".cm-lens-line-comment-open")
    ?? view.dom.querySelector<HTMLElement>(".cm-lens-line-comment-add");
  control?.focus({ preventScroll: true });
  return true;
}

const ICON_ADD =
  '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M12 7v6"/><path d="M9 10h6"/></svg>';
const ICON_THREAD =
  '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>';
const ICON_DRIFT =
  '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';

/** One gutter line's thread mark: pointer-only (the gutters are hidden from assistive technology). */
class LineThreadMarker extends GutterMarker {
  constructor(readonly threads: readonly LineThread[]) {
    super();
  }

  eq(other: GutterMarker): boolean {
    return other instanceof LineThreadMarker && JSON.stringify(other.threads) === JSON.stringify(this.threads);
  }

  toDOM(view: EditorView): Node {
    const box = document.createElement("span");
    box.className = "cm-lens-line-comment";
    const open = this.threads.filter((thread) => thread.state === "open");
    const drift = this.threads.some((thread) => thread.drift === "drifted")
      ? "drifted"
      : this.threads.some((thread) => thread.drift === "edited") ? "edited" : undefined;
    const first = this.threads[0]!;
    const label = this.threads.map((thread) => thread.label).join("; ");
    const mark = document.createElement("button");
    mark.type = "button";
    mark.className = "cm-lens-line-comment-mark";
    mark.tabIndex = -1;
    mark.setAttribute("aria-label", label);
    mark.title = label;
    mark.innerHTML = drift === "drifted" ? ICON_DRIFT : ICON_THREAD;
    mark.dataset.state = open.length ? "open" : "resolved";
    if (drift) mark.dataset.drift = drift;
    if (this.threads.length > 1) {
      const count = document.createElement("span");
      count.className = "cm-lens-line-comment-count";
      count.textContent = String(this.threads.length);
      mark.append(count);
    }
    // The gutter's own mousedown would choose lines; a mark is its own control.
    mark.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    mark.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      view.state.facet(lineCommentOptions)?.onLineRangeComment({ start: first.start, end: first.end }, this.threads.map((thread) => thread.alias));
    });
    box.append(mark);
    return box;
  }
}

/** Keeps the column one control wide, so choosing lines never shifts the code. */
const spacer = new (class extends GutterMarker {
  toDOM(): Node {
    const box = document.createElement("span");
    box.className = "cm-lens-line-comment-spacer";
    return box;
  }
})();

// Threads by their first line, once per state (not once per drawn line).
const byLineCache = new WeakMap<EditorState, Map<number, LineThread[]>>();

function threadsByLine(state: EditorState): Map<number, LineThread[]> {
  let map = byLineCache.get(state);
  if (!map) {
    map = new Map();
    for (const thread of lineThreadsNow(state)) map.set(thread.start, [...(map.get(thread.start) ?? []), thread]);
    byLineCache.set(state, map);
  }
  return map;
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

/** The drag in progress, ended with the view (and on mouseup, blur, Escape). */
const dragPlugin = ViewPlugin.fromClass(
  class {
    stop: (() => void) | null = null;
    destroy() {
      this.stop?.();
    }
  },
);

function startDrag(view: EditorView, anchor: number) {
  const drag = view.plugin(dragPlugin);
  drag?.stop?.();
  const doc = view.dom.ownerDocument;
  const win = doc.defaultView;
  const follow = (move: MouseEvent) => {
    // The button came up outside the window: the drag is over.
    if (move.buttons === 0) {
      stop();
      return;
    }
    const head = lineOf(view, view.lineBlockAtHeight(move.clientY - view.documentTop));
    const latest = view.state.field(choiceField, false);
    const headNow = latest ? view.state.doc.lineAt(latest.head).number : null;
    if (head !== headNow) view.dispatch({ effects: setLineChoice.of({ anchor, head }) });
  };
  const cancel = (key: KeyboardEvent) => {
    if (key.key === "Escape") stop();
  };
  const stop = () => {
    doc.removeEventListener("mousemove", follow);
    doc.removeEventListener("mouseup", stop);
    doc.removeEventListener("keydown", cancel);
    win?.removeEventListener("blur", stop);
    if (drag && drag.stop === stop) drag.stop = null;
  };
  doc.addEventListener("mousemove", follow);
  doc.addEventListener("mouseup", stop);
  doc.addEventListener("keydown", cancel);
  win?.addEventListener("blur", stop);
  if (drag) drag.stop = stop;
}

/**
 * Where the comment control sits: the comment column, at the top of the
 * line. The rectangle reaches the content's edge because CodeMirror hides a
 * tooltip lying wholly over the gutters (it counts them as scroll margin);
 * it is still hidden when its line scrolls out of view.
 */
function controlCoords(view: EditorView, pos: number): Rect {
  const top = view.documentTop + view.lineBlockAt(pos).top;
  const content = view.contentDOM.getBoundingClientRect().left;
  const column = view.dom.querySelector(".cm-lens-line-comments");
  const left = column ? column.getBoundingClientRect().left + 2 : content;
  return { left, right: Math.max(left, content + 1), top, bottom: top };
}

function controlButton(className: string, label: string, icon: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.innerHTML = icon;
  button.setAttribute("aria-label", label);
  button.title = label;
  button.style.pointerEvents = "auto";
  button.addEventListener("click", (event) => {
    event.preventDefault();
    onClick();
  });
  return button;
}

/**
 * The control row, at the choice's head line: in the marks' slot, "Open
 * comments" when threads start in the chosen lines (it stays available
 * while new comments are off); in the next slot, "Comment" (off, with the
 * reason, while the host refuses). Two controls, two tab stops.
 */
function commentControl(
  view: EditorView,
  range: LineRange,
  head: number,
  blocked: string | null,
  threads: readonly LineThread[],
): TooltipView {
  const dom = document.createElement("div");
  dom.className = "cm-lens-line-comment-tip";
  dom.dataset.line = String(head);
  // Only the buttons take the pointer: a mark in the slot beside them stays clickable.
  dom.style.pointerEvents = "none";
  // One text row tall (CodeMirror resets the tooltip's own height), centred like a mark.
  const row = document.createElement("span");
  row.className = "cm-lens-line-comment";
  row.style.height = `${view.defaultLineHeight}px`;
  dom.append(row);
  const lines = range.start === range.end ? `line ${range.start}` : `lines ${range.start} to ${range.end}`;
  const options = () => view.state.facet(lineCommentOptions);
  if (threads.length) {
    const count = `${threads.length} comment thread${threads.length === 1 ? "" : "s"}`;
    const first = threads[0]!;
    row.append(controlButton(
      "cm-lens-line-comment-open",
      `Open comments on ${lines}, ${count}`,
      first.drift === "drifted" ? ICON_DRIFT : ICON_THREAD,
      () => options()?.onLineRangeComment(range, threads.map((thread) => thread.alias)),
    ));
  } else {
    const slot = document.createElement("span");
    slot.className = "cm-lens-line-comment-slot";
    row.append(slot);
  }
  const words = `Comment on ${lines}`;
  const add = controlButton("cm-lens-line-comment-add", blocked ? `${words}. ${blocked}` : words, ICON_ADD, () => {
    if (!blocked) options()?.onLineRangeComment(range);
  });
  if (blocked) {
    add.title = blocked;
    add.setAttribute("aria-disabled", "true");
  }
  row.append(add);
  dom.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    view.dispatch({ effects: setLineChoice.of(null) });
    view.focus();
  });
  return { dom, overlap: true, resize: false, getCoords: (pos) => controlCoords(view, pos) };
}

// The control's tooltip, kept (and its focus with it) while nothing it shows changes.
const controlKeys = new WeakMap<Tooltip, string>();

function controlFor(state: EditorState, previous: Tooltip | null): Tooltip | null {
  const range = chosenLines(state);
  const head = chosenHead(state);
  if (!range || head === null) return null;
  // At the head: the line the click, drag or selection ended on, which is in view.
  const pos = state.doc.line(head).from;
  const blocked = lineCommentsBlocked(state);
  const threads = lineThreadsNow(state)
    .filter((thread) => thread.start >= range.start && thread.start <= range.end)
    .sort((a, b) => a.start - b.start);
  const key = JSON.stringify([range.start, range.end, head, pos, blocked, threads.map((thread) => [thread.alias, thread.drift])]);
  if (previous && controlKeys.get(previous) === key) return previous;
  const tooltip: Tooltip = { pos, strictSide: true, create: (view) => commentControl(view, range, head, blocked, threads) };
  controlKeys.set(tooltip, key);
  return tooltip;
}

const controlField = StateField.define<Tooltip | null>({
  create: (state) => controlFor(state, null),
  update: (tooltip, tr) => controlFor(tr.state, tooltip),
  provide: (field) => showTooltip.from(field),
});

ACTIVE = [
  EditorView.editorAttributes.of({ class: "cm-lens-line-comments-on" }),
  // The code is a tab stop while comments are on, read-only too.
  EditorView.contentAttributes.of({ tabindex: "0" }),
  EditorView.decorations.compute([choiceField], chosenDecorations),
  gutterLineClass.compute([choiceField], chosenGutter),
  dragPlugin,
  // Merged into the core's line numbers (CodeMirror combines every
  // lineNumbers config's handlers and draws the gutter once).
  lineNumbers({
    domEventHandlers: {
      mousedown(view, block, event) {
        const mouse = event as MouseEvent;
        if (mouse.button !== 0 || !lineCommentsAvailable(view)) return false;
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
        startDrag(view, choice.anchor);
        return true;
      },
    },
  }),
  gutter({
    class: "cm-lens-line-comments",
    initialSpacer: () => spacer,
    lineMarker(view, block) {
      const threads = threadsByLine(view.state).get(lineOf(view, block));
      return threads ? new LineThreadMarker(threads) : null;
    },
    lineMarkerChange: (update) => update.startState.field(threadsField, false) !== update.state.field(threadsField, false),
  }),
  controlField,
  keymap.of([{ key: "Mod-Alt-c", run: chooseSelectedLines, preventDefault: true }]),
  EditorView.baseTheme({
    "&.cm-lens-line-comments-on .cm-lineNumbers .cm-gutterElement": { cursor: "pointer" },
    ".cm-lens-line-comments .cm-gutterElement": { padding: "0 2px" },
    // One text row tall, so on a wrapped line it sits beside the line number.
    ".cm-lens-line-comment": { display: "inline-flex", alignItems: "center", gap: "2px", height: "1lh" },
    // Two slots: marks, then the comment control (which never covers a mark).
    ".cm-lens-line-comment-spacer": { display: "inline-block", width: "34px" },
    ".cm-lens-line-comment-slot": { display: "inline-block", width: "16px", flex: "none" },
    ".cm-lens-line-comment-mark, .cm-lens-line-comment-add, .cm-lens-line-comment-open": {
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
    ".cm-lens-line-comment-mark svg, .cm-lens-line-comment-add svg, .cm-lens-line-comment-open svg": {
      width: "12px", height: "12px", flex: "none",
    },
    ".cm-lens-line-comment-mark, .cm-lens-line-comment-open": {
      borderColor: "var(--lens-border-subtle)",
      background: "var(--lens-surface-raised)",
      color: "var(--lens-text-secondary)",
    },
    ".cm-lens-line-comment-mark[data-state=resolved]": { opacity: "0.6" },
    ".cm-lens-line-comment-mark[data-drift]": { color: "var(--lens-warning, var(--lens-text-secondary))" },
    // The row itself takes no pointer: only its buttons do, so a mark beside them stays clickable.
    "&light .cm-tooltip.cm-lens-line-comment-tip, &dark .cm-tooltip.cm-lens-line-comment-tip": {
      display: "flex",
      alignItems: "center",
      padding: "0",
      border: "none",
      backgroundColor: "transparent",
      pointerEvents: "none",
    },
    ".cm-lens-line-comment-tip button": { pointerEvents: "auto" },
    ".cm-lens-line-comment-add": {
      color: "var(--lens-accent)",
      background: "var(--lens-bg-secondary)",
    },
    ".cm-lens-line-comment-add[aria-disabled=true]": { color: "var(--lens-text-faint)", cursor: "not-allowed" },
    ".cm-lens-line-comment-mark:hover, .cm-lens-line-comment-open:hover, .cm-lens-line-comment-add:not([aria-disabled=true]):hover": {
      borderColor: "var(--lens-accent)",
      color: "var(--lens-text-primary)",
    },
    ".cm-lens-line-comment-add:focus-visible, .cm-lens-line-comment-open:focus-visible": {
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
  }),
];

/** On/off follows the host's offer: null turns every affordance off, data turns them on. */
const followOffer = EditorState.transactionExtender.of((tr) => {
  for (const effect of tr.effects) {
    if (!effect.is(setLineComments)) continue;
    const want = effect.value !== null;
    if (want !== isActive(tr.startState)) return { effects: affordances.reconfigure(want ? ACTIVE : []) };
  }
  return null;
});

export function lineCommentsFeature(options: LineCommentOptions): Extension {
  return [
    lineCommentOptions.of(options),
    choiceField,
    threadsField,
    followOffer,
    affordances.of(options.enabled() ? ACTIVE : []),
  ];
}
