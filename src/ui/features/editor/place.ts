// Where one is in a text, kept through another view of the same text: the line at the top and
// the cursor. Counted in lines of the file, since every view has them and none has the same pixels.
import { forceParsing } from "@codemirror/language";
import { Facet, type Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/** A line of the file, counted from 1, and how far into it: 12.5 is the middle of line 12. */
export type Place = number;

/** What the pane keeps while its editor comes and goes. */
export type EditorSeat = {
  path: string;
  /** Null at the very top. */
  top: Place | null;
  /** The cursor, as a position in the text; null where nobody has written. */
  cursor: number | null;
  /** Of the editor that stands there now. */
  read: (() => { top: Place | null; cursor: number }) | null;
};

/** Blocks that are drawn in place of their lines, such as a table. They know where each line went. */
export type DrawnBlocks = Readonly<{
  /** The position of the line drawn at this height, null beside such a block. */
  at(view: EditorView, y: number): number | null;
  /** Where the line of this position is drawn. */
  box(view: EditorView, pos: number): DOMRect | null;
  /** The cursor inside such a block, when it was there last. */
  cursor(view: EditorView): number | null;
  /** Puts the cursor there; false when no such block has this position. */
  write(view: EditorView, pos: number): boolean;
}>;
export const drawnBlocks = Facet.define<DrawnBlocks>();

function first<T>(view: EditorView, ask: (blocks: DrawnBlocks) => T | null): T | null {
  for (const blocks of view.state.facet(drawnBlocks)) {
    const answer = ask(blocks);
    if (answer !== null) return answer;
  }
  return null;
}

const edge = (view: EditorView) => view.scrollDOM.getBoundingClientRect();

function positionAt(view: EditorView, y: number): number {
  const drawn = first(view, (blocks) => blocks.at(view, y));
  if (drawn !== null) return drawn;
  const text = view.contentDOM.getBoundingClientRect().left + (parseFloat(getComputedStyle(view.contentDOM).paddingLeft) || 0);
  return view.posAtCoords({ x: text + 1, y }, false);
}

export function placeOf(doc: Text, pos: number): Place {
  const line = doc.lineAt(pos);
  return line.number + (pos - line.from) / (line.length + 1);
}

export function positionOf(doc: Text, place: Place): number {
  const number = Math.max(1, Math.min(doc.lines, Math.floor(place)));
  const line = doc.line(number);
  return number < Math.floor(place) ? line.to : line.from + Math.round((place - Math.floor(place)) * (line.length + 1));
}

export function readSeat(view: EditorView): { top: Place | null; cursor: number } {
  return {
    top: view.scrollDOM.scrollTop < 4 ? null : placeOf(view.state.doc, positionAt(view, edge(view).top + 2)),
    cursor: first(view, (blocks) => blocks.cursor(view)) ?? view.state.selection.main.head,
  };
}

/** Asking for a position has the editor lay itself out now, its waiting scroll included. */
const layOut = (view: EditorView) => {
  view.requestMeasure();
  view.coordsAtPos(view.state.selection.main.head);
};

const boxOf = (view: EditorView, pos: number) => first(view, (blocks) => blocks.box(view, pos)) ?? view.coordsAtPos(pos);

/** Has this position stand at this height. Heights above it were guessed until now, so it is looked at again. */
function hold(view: EditorView, pos: number, height: number) {
  for (let again = 0; again < 5; again += 1) {
    layOut(view);
    const box = boxOf(view, pos);
    const by = box ? box.top - edge(view).top - height : 0;
    const before = view.scrollDOM.scrollTop;
    if (Math.abs(by) < 1) return;
    view.scrollDOM.scrollTop += by;
    if (view.scrollDOM.scrollTop === before) return;
  }
}

export function goToPlace(view: EditorView, place: Place) {
  const pos = positionOf(view.state.doc, place);
  // What is above has to be drawn as it will stay, or it would push the line away later.
  forceParsing(view, Math.min(view.state.doc.length, pos + 5000), 200);
  view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 0 }) });
  hold(view, pos, 0);
}

/** The keyboard goes into the text: where the cursor was, or else to the first line in sight. Nothing moves. */
export function writeHere(view: EditorView) {
  layOut(view);
  const { top, bottom } = edge(view);
  const whole = (box: { top: number; bottom: number } | null) => Boolean(box && box.top >= top - 1 && box.bottom <= bottom + 1);
  let pos = first(view, (blocks) => blocks.cursor(view)) ?? view.state.selection.main.head;
  if (!whole(boxOf(view, pos))) {
    pos = positionAt(view, top + 2);
    const box = boxOf(view, pos);
    // Cut off at the top: the next one is the first that can be read.
    if (box && box.top < top - 1) pos = positionAt(view, box.bottom + 2);
  }
  const height = (boxOf(view, pos)?.top ?? top) - top;
  if (!view.state.facet(drawnBlocks).some((blocks) => blocks.write(view, pos))) {
    if (pos !== view.state.selection.main.head) view.dispatch({ selection: { anchor: pos } });
    view.focus();
  }
  hold(view, pos, height);
}
