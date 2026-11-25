import { Prec, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";

// Input-method composition belongs to the input method, with the editor
// preview on (vim on or off, loading or failed).

const composingKey = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229;

// Keys typed while an input method is composing are stopped at the editor's
// root, before vim, the editor's keymaps, Lens's shortcuts and the window's
// host actions (the floating chat, the Escape coordinator) see them. They are
// never canceled, so native composition goes on. Chrome marks the key that
// starts a composition with keyCode 229 before isComposing is set.
export const compositionKeysStayWithTheIme: Extension = ViewPlugin.fromClass(
  class {
    constructor(readonly view: EditorView) {
      view.dom.addEventListener("keydown", this.onKeyDown, true);
    }
    onKeyDown = (event: KeyboardEvent) => {
      if (composingKey(event)) event.stopPropagation();
    };
    destroy() {
      this.view.dom.removeEventListener("keydown", this.onKeyDown, true);
    }
  },
);

// Composed text stays text. In Normal mode the vim adapter turns a one-
// character input that follows a compositionstart into a vim command ("x"
// from an input method would delete a character; "あ" would vanish). From a
// compositionstart until the next ordinary key press, text input is inserted
// as CodeMirror would insert it, ahead of the adapter's handler: never a vim
// command, inserted once, no register touched. Only with vim attached.
//
// `committed` runs after composed text went in, so vim can drop a command
// left pending before the composition (d, r, f, a count, a register): it
// must neither run on the next key nor read the composed text.
const composition = ViewPlugin.fromClass(
  class {
    active = false;
    constructor(readonly view: EditorView) {
      view.contentDOM.addEventListener("compositionstart", this.onStart);
      view.contentDOM.addEventListener("keydown", this.onKeyDown);
    }
    onStart = () => {
      this.active = true;
    };
    onKeyDown = (event: KeyboardEvent) => {
      if (!composingKey(event) && event.key !== "Process") this.active = false;
    };
    destroy() {
      this.view.contentDOM.removeEventListener("compositionstart", this.onStart);
      this.view.contentDOM.removeEventListener("keydown", this.onKeyDown);
    }
  },
);

export function composedTextStaysText(committed: (view: EditorView) => void): Extension {
  return [
    composition,
    Prec.highest(
      EditorView.inputHandler.of((view, _from, _to, text, insert) => {
        if (!view.plugin(composition)?.active) return false;
        view.dispatch(insert());
        if (text !== "") committed(view);
        return true;
      }),
    ),
  ];
}
