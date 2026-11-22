import { Annotation, Compartment, EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { loadVimModule, type VimModule } from "../vim";

// Vim for one Lens editor: loaded lazily on opt-in, applied through its own
// compartment, and fenced so a late load or failure only ever reaches the
// editor and request it belongs to (on -> off -> on, a replaced view, unmount).
export type VimStatus =
  | { kind: "off" }
  | { kind: "loading" }
  | { kind: "on" }
  | { kind: "failed"; reason: string };

// Marks a change that is not the user's (an external refresh), which a
// read-only editor still accepts.
export const lensExternalChange = Annotation.define<boolean>();

// Read-only editors get vim's motions only: vim edits bypass CodeMirror's own
// read-only commands, so changes are dropped here unless they are external.
const motionsOnlyWhenReadOnly = EditorState.transactionFilter.of((transaction) =>
  transaction.docChanged && transaction.startState.readOnly && !transaction.annotation(lensExternalChange)
    ? []
    : transaction,
);

// Keys typed while an input method is composing belong to the IME: vim must
// not act on them. Reported as handled, without preventing the default.
const imeKeysStayWithTheIme = Prec.highest(EditorView.domEventHandlers({ keydown: (event) => event.isComposing }));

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

export class VimMode {
  readonly compartment = new Compartment();
  private wanted = false;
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
    if (enabled === this.wanted && this.status.kind !== "failed") return;
    this.wanted = enabled;
    this.request();
  }

  retry() {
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
    if (!this.wanted) {
      saveFor.delete(view);
      view.dispatch({ effects: this.compartment.reconfigure([]) });
      this.setStatus({ kind: "off" });
      return;
    }
    this.setStatus({ kind: "loading" });
    loadVimModule().then(
      (module) => {
        if (generation !== this.generation || this.view !== view) return;
        defineWrite(module);
        saveFor.set(view, this.save);
        view.dispatch({ effects: this.compartment.reconfigure([imeKeysStayWithTheIme, module.vim(), motionsOnlyWhenReadOnly]) });
        this.setStatus({ kind: "on" });
      },
      (error: unknown) => {
        if (generation !== this.generation || this.view !== view) return;
        this.setStatus({ kind: "failed", reason: error instanceof Error ? error.message : String(error) });
      },
    );
  }

  private setStatus(status: VimStatus) {
    this.status = status;
    for (const listener of this.listeners) listener();
  }
}
