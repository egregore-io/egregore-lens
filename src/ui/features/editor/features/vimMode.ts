import { CharCategory, Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, keymap, type Command } from "@codemirror/view";
import { loadVimModule, type VimModule } from "../vim";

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

// Keys typed while an input method is composing belong to the IME. They are
// stopped at the editor's root before vim, the editor's keymaps and Lens's
// shortcuts (all below it) see them, and are never canceled, so native
// composition goes on. Chrome marks the key that starts a composition with
// keyCode 229 before isComposing is set.
const imeKeysStayWithTheIme = ViewPlugin.fromClass(
  class {
    constructor(readonly view: EditorView) {
      view.dom.addEventListener("keydown", this.onKeyDown, true);
    }
    onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) event.stopPropagation();
    };
    destroy() {
      this.view.dom.removeEventListener("keydown", this.onKeyDown, true);
    }
  },
);

// Read-only motions: vim's movement keys, as plain cursor moves. Counts,
// searches, marks and jumps are not offered here.
const moveTo = (view: EditorView, pos: number) => {
  view.dispatch({ selection: EditorSelection.cursor(pos), scrollIntoView: true, userEvent: "select" });
  return true;
};
const head = (state: EditorState) => state.selection.main.head;
// The last character of a line (vim's Normal-mode cursor never sits past it).
const lastOf = (line: { from: number; to: number }) => Math.max(line.from, line.to - 1);
// 0 a line break or space, 1 a word character, 2 other punctuation, -1 the end.
const kindAt = (state: EditorState, pos: number) => {
  const char = state.sliceDoc(pos, pos + 1);
  if (char === "") return -1;
  if (/\s/.test(char)) return 0;
  return state.charCategorizer(pos)(char) === CharCategory.Word ? 1 : 2;
};
const horizontal = (step: 1 | -1): Command => (view) => {
  const line = view.state.doc.lineAt(head(view.state));
  return moveTo(view, Math.min(lastOf(line), Math.max(line.from, head(view.state) + step)));
};
const vertical = (step: 1 | -1): Command => (view) => {
  const { doc } = view.state;
  const line = doc.lineAt(head(view.state));
  const number = line.number + step;
  if (number < 1 || number > doc.lines) return true;
  const target = doc.line(number);
  return moveTo(view, Math.min(lastOf(target), target.from + (head(view.state) - line.from)));
};
const wordForward: Command = (view) => {
  const { state } = view;
  let pos = head(state);
  const start = kindAt(state, pos);
  if (start > 0) while (kindAt(state, pos) === start) pos += 1;
  while (kindAt(state, pos) === 0) pos += 1;
  return moveTo(view, Math.min(pos, Math.max(0, state.doc.length - 1)));
};
const wordEnd: Command = (view) => {
  const { state } = view;
  let pos = head(state) + 1;
  while (kindAt(state, pos) === 0) pos += 1;
  const kind = kindAt(state, pos);
  if (kind > 0) while (kindAt(state, pos + 1) === kind) pos += 1;
  return moveTo(view, Math.min(pos, Math.max(0, state.doc.length - 1)));
};
const wordBackward: Command = (view) => {
  const { state } = view;
  let pos = head(state) - 1;
  while (pos > 0 && kindAt(state, pos) === 0) pos -= 1;
  const kind = kindAt(state, pos);
  if (kind > 0) while (pos > 0 && kindAt(state, pos - 1) === kind) pos -= 1;
  return moveTo(view, Math.max(0, pos));
};
const lineStart: Command = (view) => moveTo(view, view.state.doc.lineAt(head(view.state)).from);
const lineFirstNonBlank: Command = (view) => {
  const line = view.state.doc.lineAt(head(view.state));
  return moveTo(view, line.from + Math.min(line.length, line.text.search(/\S|$/)));
};
const lineEnd: Command = (view) => moveTo(view, lastOf(view.state.doc.lineAt(head(view.state))));
const docStart: Command = (view) => moveTo(view, 0);
const docLastLine: Command = (view) => {
  const line = view.state.doc.line(view.state.doc.lines);
  return moveTo(view, line.from + Math.min(line.length, line.text.search(/\S|$/)));
};

// Ctrl-F and Ctrl-B are left to Find here: a read-only editor has no Insert
// mode to reach Find from.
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
    { key: "g g", run: docStart },
    { key: "G", run: docLastLine },
  ]),
];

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
      view.dispatch({ effects: this.compartment.reconfigure([imeKeysStayWithTheIme, readOnlyMotions]) });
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
            imeKeysStayWithTheIme,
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
