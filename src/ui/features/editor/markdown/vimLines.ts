import { ViewPlugin, type EditorView } from "@codemirror/view";
import { tableField } from "./tableField";

type Place = { line: number; ch: number };
type VimAdapter = { findPosV(start: Place, amount: number, unit: string, goal?: number): Place };

const taught = new WeakSet<VimAdapter>();

/**
 * Vim asks the page where the next line is, and the page steps over a drawn
 * table as over one thing. In Vim a line is a line of the text: j and k go
 * into the table, whose own text is shown while the cursor is in it.
 */
function teach(view: EditorView) {
  const vim = (view as EditorView & { cm?: VimAdapter }).cm;
  if (!vim || taught.has(vim)) return;
  taught.add(vim);
  const page = vim.findPosV;
  vim.findPosV = function (start, amount, unit, goal) {
    const place = page.call(this, start, amount, unit, goal);
    if (unit !== "line") return place;
    const { doc } = view.state;
    const target = Math.max(0, Math.min(doc.lines - 1, start.line + Math.round(amount)));
    const from = doc.line(Math.min(start.line, target) + 1).from;
    const to = doc.line(Math.max(start.line, target) + 1).to;
    const crossed = view.state.field(tableField, false)?.drawn.some((table) => table.from <= to && table.to >= from);
    return crossed ? Object.assign(place, { line: target, ch: Math.min(start.ch, doc.line(target + 1).length) }) : place;
  };
}

export const vimLines = ViewPlugin.define((view) => ({
  update() {
    teach(view);
  },
}));
