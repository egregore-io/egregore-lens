import {
  CharCategory,
  Compartment,
  EditorSelection,
  EditorState,
  findClusterBreak,
  type Extension,
  type Line,
  type Text,
} from "@codemirror/state";
import { EditorView, keymap, type Command } from "@codemirror/view";
import { loadVimModule, type VimModule } from "../vim";
import { composedTextStaysText } from "./composition";

// Vim for one Lens editor: loaded lazily on opt-in, applied through its own
// compartment, and fenced so a late load or failure only ever reaches the
// editor and request it belongs to (on -> off -> on, a replaced view, unmount).
//
// An editable editor gets vim itself. A read-only editor never gets vim: it
// gets Lens's own motion keys (below), so no vim command, register, macro,
// mode or :w can run there. Switching between the two swaps one for the other.
export type VimRecovery = "reload" | "restart";
export type VimStatus =
  | { kind: "off" }
  | { kind: "loading" }
  | { kind: "on" }
  | { kind: "motions" }
  | { kind: "failed"; reason: string; recovery: VimRecovery };

// Read-only motions: a small named set of vim's movement keys, as plain
// cursor moves on character (grapheme cluster) boundaries: h l 0 ^ $ w b e
// j k gg G. No counts, searches, marks, jumps or operators. Differences from
// vim, by design: the goal column of j and k counts characters, not display
// width (a wide character or a tab is one column), and j and k move by
// logical line.
type Head = { view: EditorView; head: number };
// The column j and k keep while moving through shorter lines, as vim's does;
// $ asks for the end of every line. Remembered for the position it put the
// cursor at, so any other move forgets it.
const goals = new WeakMap<EditorView, { at: number; column: number }>();
const moveTo = (view: EditorView, pos: number, column?: number) => {
  if (column === undefined) goals.delete(view);
  else goals.set(view, { at: pos, column });
  view.dispatch({ selection: EditorSelection.cursor(pos), scrollIntoView: true, userEvent: "select" });
  return true;
};
const at = (view: EditorView): Head => ({ view, head: view.state.selection.main.head });
const nextIn = (line: Line, pos: number) => line.from + findClusterBreak(line.text, pos - line.from, true);
const prevIn = (line: Line, pos: number) => line.from + findClusterBreak(line.text, pos - line.from, false);
// The start of a line's last character (vim's Normal-mode cursor never sits past it).
const lastOf = (line: Line) => (line.length ? prevIn(line, line.to) : line.from);
// The first character (cluster) that does not start with white space; a
// space carrying a combining mark is white space.
const firstNonBlank = (line: Line) => {
  let pos = line.from;
  while (pos < lastOf(line) && /^\s/.test(line.text.slice(pos - line.from, nextIn(line, pos) - line.from))) pos = nextIn(line, pos);
  return pos;
};
const columnOf = (line: Line, pos: number) => {
  let column = 0;
  for (let p = line.from; p < pos; p = nextIn(line, p)) column += 1;
  return column;
};
const atColumn = (line: Line, column: number) => {
  let pos = line.from;
  for (let c = 0; c < column && pos < lastOf(line); c += 1) pos = nextIn(line, pos);
  return pos;
};
// Across the whole document, a line break counting as one character.
const next = (doc: Text, pos: number) => {
  if (pos >= doc.length) return doc.length;
  const line = doc.lineAt(pos);
  return pos >= line.to ? pos + 1 : nextIn(line, pos);
};
const prev = (doc: Text, pos: number) => {
  if (pos <= 0) return 0;
  const line = doc.lineAt(pos);
  return pos <= line.from ? pos - 1 : prevIn(line, pos);
};
// 0 a line break or space, 1 a word character, 2 anything else, -1 the end.
const kindAt = (state: EditorState, pos: number) => {
  const { doc } = state;
  if (pos >= doc.length) return -1;
  const line = doc.lineAt(pos);
  if (pos >= line.to) return 0;
  const char = doc.sliceString(pos, nextIn(line, pos));
  if (/^\s/.test(char)) return 0;
  return state.charCategorizer(pos)(char) === CharCategory.Word ? 1 : 2;
};
const isEmptyLineStart = (doc: Text, pos: number) => {
  const line = doc.lineAt(pos);
  return line.from === pos && line.length === 0;
};
// The last place the cursor can be, and never behind where it started.
const forwardTo = ({ view, head }: Head, pos: number) => {
  const { doc } = view.state;
  return moveTo(view, Math.max(head, Math.min(pos, lastOf(doc.line(doc.lines)))));
};

const horizontal = (step: 1 | -1): Command => (view) => {
  const { head } = at(view);
  const line = view.state.doc.lineAt(head);
  return moveTo(view, step > 0 ? Math.min(lastOf(line), nextIn(line, head)) : Math.max(line.from, prevIn(line, head)));
};
const vertical = (step: 1 | -1): Command => (view) => {
  const { head } = at(view);
  const { doc } = view.state;
  const line = doc.lineAt(head);
  const number = line.number + step;
  if (number < 1 || number > doc.lines) return true;
  const remembered = goals.get(view);
  const column = remembered && remembered.at === head ? remembered.column : columnOf(line, head);
  return moveTo(view, atColumn(doc.line(number), column), column);
};
const wordForward: Command = (view) => {
  const start = at(view);
  const { state } = view;
  let pos = start.head;
  const kind = kindAt(state, pos);
  if (kind > 0) while (kindAt(state, pos) === kind) pos = next(state.doc, pos);
  while (kindAt(state, pos) === 0) {
    pos = next(state.doc, pos);
    if (isEmptyLineStart(state.doc, pos)) break;
  }
  return forwardTo(start, pos);
};
const wordEnd: Command = (view) => {
  const start = at(view);
  const { state } = view;
  let pos = next(state.doc, start.head);
  while (kindAt(state, pos) === 0) pos = next(state.doc, pos);
  const kind = kindAt(state, pos);
  // No word end left (only white space follows): the last position, as
  // editable vim does.
  if (kind < 0) return forwardTo(start, state.doc.length);
  while (kindAt(state, next(state.doc, pos)) === kind) pos = next(state.doc, pos);
  return forwardTo(start, pos);
};
const wordBackward: Command = (view) => {
  const { state } = view;
  let pos = prev(state.doc, at(view).head);
  while (pos > 0 && kindAt(state, pos) === 0 && !isEmptyLineStart(state.doc, pos)) pos = prev(state.doc, pos);
  const kind = kindAt(state, pos);
  if (kind > 0) while (pos > 0 && kindAt(state, prev(state.doc, pos)) === kind) pos = prev(state.doc, pos);
  return moveTo(view, Math.max(0, pos));
};
const lineStart: Command = (view) => moveTo(view, view.state.doc.lineAt(at(view).head).from);
const lineFirstNonBlank: Command = (view) => moveTo(view, firstNonBlank(view.state.doc.lineAt(at(view).head)));
const lineEnd: Command = (view) => moveTo(view, lastOf(view.state.doc.lineAt(at(view).head)), Infinity);
const docFirstLine: Command = (view) => moveTo(view, firstNonBlank(view.state.doc.line(1)));
const docLastLine: Command = (view) => moveTo(view, firstNonBlank(view.state.doc.line(view.state.doc.lines)));

// Not bound here: Ctrl-F, so it reaches Find when Find is available; and
// Ctrl-B, which is no Find key and keeps whatever the host gives it.
const readOnlyMotions: Extension = [
  // Focusable, so the motions can be used from the keyboard.
  EditorView.contentAttributes.of({ tabindex: "0" }),
  keymap.of([
    { key: "h", run: horizontal(-1) },
    { key: "l", run: horizontal(1) },
    { key: "j", run: vertical(1) },
    { key: "k", run: vertical(-1) },
    { key: "w", run: wordForward },
    { key: "e", run: wordEnd },
    { key: "b", run: wordBackward },
    { key: "0", run: lineStart },
    { key: "^", run: lineFirstNonBlank },
    { key: "$", run: lineEnd },
    { key: "g g", run: docFirstLine },
    { key: "G", run: docLastLine },
  ]),
];

// A command left pending in Normal or Visual mode when a composition
// commits is abandoned, as vim's own clearInputState does: a fresh input
// state, no literal expected, and the command-done signal (the adapter
// clears its status). Nothing runs, no register or count is touched, the
// mode stays. Not in Insert mode, and only when something is pending.
type PendingVim = {
  insertMode?: boolean;
  expectLiteralNext?: boolean;
  inputState?: {
    constructor: new () => unknown;
    keyBuffer: unknown[];
    operator: unknown;
    motion: unknown;
    prefixRepeat: unknown[];
    motionRepeat: unknown[];
    registerName?: string;
  };
};
const abandonPendingCommand = (module: VimModule) => (view: EditorView) => {
  const cm = module.getCM(view);
  const vim = (cm as unknown as { state?: { vim?: PendingVim } } | null)?.state?.vim;
  const pending = vim?.inputState;
  if (!cm || !vim || !pending || vim.insertMode) return;
  const somethingPending =
    vim.expectLiteralNext ||
    pending.keyBuffer.length > 0 ||
    pending.operator != null ||
    pending.motion != null ||
    pending.prefixRepeat.length > 0 ||
    pending.motionRepeat.length > 0 ||
    pending.registerName !== undefined;
  if (!somethingPending) return;
  vim.inputState = new pending.constructor() as PendingVim["inputState"];
  vim.expectLiteralNext = false;
  module.CodeMirror.signal(cm, "vim-command-done", "composition");
};

// :w is defined once per loaded vim module and saves the editor that asked,
// through that editor's own save path, once.
const saveFor = new WeakMap<EditorView, () => void>();
const defined = new WeakSet<object>();
function defineWrite(module: VimModule) {
  if (defined.has(module.Vim)) return;
  defined.add(module.Vim);
  module.Vim.defineEx("write", "w", (cm: { cm6?: EditorView }) => {
    const view = cm.cm6;
    if (view) saveFor.get(view)?.();
  });
}

// How a failed load can be recovered. The editor offers no Retry: no failure
// is known to clear within the same page.
// - The dev server refused vim (its install did not verify, or vim is not
//   installed): the refusal is a module that throws as it runs, and the page
//   keeps that error for the same URL. Fix the install, restart the server,
//   reload.
// - Anything else (the module could not be fetched, or failed as it ran):
//   the page may keep that failure too, so reloading is what helps.
const REFUSED = /Vim keys are unavailable/;
const recoveryFor = (message: string): VimRecovery => (REFUSED.test(message) ? "restart" : "reload");

export class VimMode {
  readonly compartment = new Compartment();
  private wanted = false;
  private editable = false;
  private generation = 0;
  private view: EditorView | null = null;
  private status: VimStatus = { kind: "off" };
  private readonly listeners = new Set<() => void>();

  constructor(private readonly save: () => void) {}

  extension(): Extension {
    return this.compartment.of([]);
  }

  getStatus = (): VimStatus => this.status;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** The editor's view was created (or replaced): apply the wanted state to it. */
  attach(view: EditorView) {
    this.view = view;
    this.request();
  }

  /** The view is going away: nothing pending may reach it. */
  detach(view: EditorView) {
    if (this.view !== view) return;
    this.generation += 1;
    saveFor.delete(view);
    this.view = null;
  }

  setEnabled(enabled: boolean) {
    if (enabled === this.wanted) return;
    this.wanted = enabled;
    this.request();
  }

  /** Editable editors get vim; read-only ones get the motions only. */
  setEditable(editable: boolean) {
    if (editable === this.editable) return;
    this.editable = editable;
    if (this.wanted) this.request();
  }

  destroy() {
    this.generation += 1;
    if (this.view) saveFor.delete(this.view);
    this.view = null;
    this.listeners.clear();
  }

  private request() {
    const generation = ++this.generation;
    const view = this.view;
    if (!view) return;
    saveFor.delete(view);
    if (!this.wanted) {
      view.dispatch({ effects: this.compartment.reconfigure([]) });
      this.setStatus({ kind: "off" });
      return;
    }
    if (!this.editable) {
      view.dispatch({ effects: this.compartment.reconfigure(readOnlyMotions) });
      this.setStatus({ kind: "motions" });
      return;
    }
    // Plain editing while vim loads (and if it fails).
    view.dispatch({ effects: this.compartment.reconfigure([]) });
    this.setStatus({ kind: "loading" });
    loadVimModule().then(
      (module) => {
        if (generation !== this.generation || this.view !== view) return;
        defineWrite(module);
        saveFor.set(view, this.save);
        view.dispatch({
          effects: this.compartment.reconfigure([
            composedTextStaysText(abandonPendingCommand(module)),
            // Visual block (Ctrl-V) is one selection range per line; without
            // this CodeMirror merges them into one. Only while vim is on.
            EditorState.allowMultipleSelections.of(true),
            module.vim(),
          ]),
        });
        this.setStatus({ kind: "on" });
      },
      (error: unknown) => {
        if (generation !== this.generation || this.view !== view) return;
        const reason = error instanceof Error ? error.message : String(error);
        this.setStatus({ kind: "failed", reason, recovery: recoveryFor(reason) });
      },
    );
  }

  private setStatus(status: VimStatus) {
    this.status = status;
    for (const listener of this.listeners) listener();
  }
}
