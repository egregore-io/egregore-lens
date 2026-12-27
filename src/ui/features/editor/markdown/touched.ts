import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";

export type Span = Readonly<{ from: number; to: number }>;

const NONE: readonly Span[] = [];
const setAwake = StateEffect.define<boolean>();
const setHeld = StateEffect.define<boolean>();

/**
 * Where the cursor or the selection is, as far as it shows marks: nowhere
 * while the text has no focus, and still what it was while the pointer is
 * down, so the text does not move under a selection being made.
 */
const touchState = StateField.define<{ awake: boolean; held: boolean; spans: readonly Span[] }>({
  create: () => ({ awake: false, held: false, spans: NONE }),
  update(value, tr) {
    let { awake, held } = value;
    // Find selects its match while its own field has the focus.
    if (tr.selection && tr.isUserEvent("select")) awake = true;
    for (const effect of tr.effects) {
      if (effect.is(setAwake)) awake = effect.value;
      if (effect.is(setHeld)) held = effect.value;
    }
    const spans = !awake
      ? NONE
      : held
        ? tr.docChanged ? value.spans.map((span) => ({ from: tr.changes.mapPos(span.from, -1), to: tr.changes.mapPos(span.to, 1) })) : value.spans
        : tr.state.selection.ranges;
    return awake === value.awake && held === value.held && same(spans, value.spans) ? value : { awake, held, spans };
  },
});

function same(a: readonly Span[], b: readonly Span[]) {
  return a === b || (a.length === b.length && a.every((span, i) => span.from === b[i]!.from && span.to === b[i]!.to));
}

export function touchedSpans(state: EditorState): readonly Span[] {
  return state.field(touchState, false)?.spans ?? NONE;
}

/** The cursor stands in or against `from`-`to`, or the selection reaches into it. */
export function touches(spans: readonly Span[], from: number, to: number) {
  return spans.some((span) => span.from <= to && span.to >= from);
}

const watch = ViewPlugin.fromClass(
  class {
    down = false;
    timer: ReturnType<typeof setTimeout> | undefined;
    constructor(readonly view: EditorView) {
      view.dom.addEventListener("focusin", this.onFocus);
      view.dom.addEventListener("focusout", this.onFocus);
      view.contentDOM.addEventListener("mousedown", this.onDown, true);
    }
    onFocus = () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        const at = this.view.root.activeElement;
        const inside = Boolean(at && this.view.dom.contains(at));
        // A cell, a check box or a border has the keyboard, not the text.
        const text = inside && !at!.closest("[data-md-part]");
        if ((this.view.state.field(touchState, false)?.awake ?? false) !== text) {
          this.view.dispatch({ effects: setAwake.of(text) });
        }
      }, 0);
    };
    onDown = (event: MouseEvent) => {
      if (event.button !== 0 || (event.target as Element).closest?.("[data-md-part]")) return;
      this.down = true;
      this.view.dispatch({ effects: setHeld.of(true) });
      this.view.dom.ownerDocument.addEventListener("mouseup", this.onUp, true);
      this.view.dom.ownerDocument.addEventListener("dragend", this.onUp, true);
    };
    onUp = () => {
      this.release();
      // After the editor's own handler has set the selection.
      setTimeout(() => {
        if (!this.down && this.view.dom.isConnected) this.view.dispatch({ effects: setHeld.of(false) });
      }, 0);
    };
    release() {
      this.down = false;
      this.view.dom.ownerDocument.removeEventListener("mouseup", this.onUp, true);
      this.view.dom.ownerDocument.removeEventListener("dragend", this.onUp, true);
    }
    destroy() {
      clearTimeout(this.timer);
      this.release();
      this.view.dom.removeEventListener("focusin", this.onFocus);
      this.view.dom.removeEventListener("focusout", this.onFocus);
      this.view.contentDOM.removeEventListener("mousedown", this.onDown, true);
    }
  },
);

export const touched: Extension = [touchState, watch];
