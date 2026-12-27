import type { Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

/**
 * The text at the top stays at the top while the editor changes its width and
 * its lines wrap anew. Held as a place in the text: CodeMirror replaces the
 * elements of its lines as they come into view.
 */
export const heldLineFeature: Extension = ViewPlugin.fromClass(
  class {
    /** The first letter in sight, and how far its row reaches above the edge. */
    held: { pos: number; over: number } | null = null;
    width: number;
    timer: ReturnType<typeof setTimeout> | undefined;
    observer: ResizeObserver | null = null;

    constructor(readonly view: EditorView) {
      this.width = view.scrollDOM.clientWidth;
      view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
      if (typeof ResizeObserver === "undefined") return;
      this.observer = new ResizeObserver(this.onResize);
      this.observer.observe(view.scrollDOM);
    }

    onScroll = () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(this.remember, 60);
    };

    remember = () => {
      const { scrollDOM } = this.view;
      if (scrollDOM.clientWidth !== this.width) return;
      this.held = null;
      if (scrollDOM.scrollTop < 4) return;
      const edge = scrollDOM.getBoundingClientRect().top;
      const text = this.view.contentDOM.getBoundingClientRect();
      const pos = this.view.posAtCoords({ x: text.left + 8, y: edge + 4 }, false);
      const row = this.view.coordsAtPos(pos, 1);
      if (row) this.held = { pos, over: edge - row.top };
    };

    onResize = () => {
      const { view } = this;
      const width = view.scrollDOM.clientWidth;
      if (!width || width === this.width) return;
      this.width = width;
      // The phone moves the text for its keyboard itself.
      if (!this.held || view.dom.ownerDocument.documentElement.hasAttribute("data-lens-phone")) return;
      clearTimeout(this.timer);
      const { pos, over } = this.held;
      view.dispatch({
        effects: EditorView.scrollIntoView(Math.min(pos, view.state.doc.length), { y: "start", yMargin: -over }),
      });
    };

    update(update: ViewUpdate) {
      if (update.docChanged && this.held) this.held = { ...this.held, pos: update.changes.mapPos(this.held.pos) };
    }

    destroy() {
      clearTimeout(this.timer);
      this.observer?.disconnect();
      this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
    }
  },
);
