// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, Transaction } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import {
  chooseLines,
  commentOnSelectedLines,
  lineCommentsAvailable,
  chosenLines,
  lineCommentsFeature,
  lineRangeOf,
  lineThreadsNow,
  setLineChoice,
  setLineThreads,
  type LineThread,
} from "./lineComments";

const DOC = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n");
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.innerHTML = "";
});

function mount(enabled = true) {
  const onLineRangeComment = vi.fn();
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: DOC,
      // The core's bare line numbers, read-only like the Files viewer.
      extensions: [
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        lineNumbers(),
        lineCommentsFeature({ enabled: () => enabled, onLineRangeComment }),
      ],
    }),
  });
  views.push(view);
  return { view, onLineRangeComment };
}

/** The line-number cell of `line`, placed where CodeMirror's height map expects it (jsdom has no layout). */
function numberCell(view: EditorView, line: number): HTMLElement {
  const cell = [...view.dom.querySelectorAll<HTMLElement>(".cm-lineNumbers .cm-gutterElement")]
    .find((element) => element.textContent === String(line))!;
  const block = view.lineBlockAt(view.state.doc.line(line).from);
  cell.getBoundingClientRect = () =>
    ({ top: view.documentTop + block.top, bottom: view.documentTop + block.bottom, left: 0, right: 0, width: 0, height: block.height }) as DOMRect;
  return cell;
}

function middleOf(view: EditorView, line: number): number {
  const block = view.lineBlockAt(view.state.doc.line(line).from);
  return view.documentTop + (block.top + block.bottom) / 2;
}

const thread = (overrides: Partial<LineThread>): LineThread => ({
  start: 2, end: 3, alias: "TH-1", state: "open", label: "1 comment on L2–3", ...overrides,
});

describe("choosing lines", () => {
  it("a click chooses one line, shift-click extends, a reversed drag still reads top to bottom", () => {
    const one = chooseLines(null, 5, false);
    expect(lineRangeOf(one)).toEqual({ start: 5, end: 5 });
    expect(lineRangeOf(chooseLines(one, 8, true))).toEqual({ start: 5, end: 8 });
    expect(lineRangeOf(chooseLines(chooseLines(null, 7, false), 4, true))).toEqual({ start: 4, end: 7 });
    // Shift with nothing chosen is a plain click.
    expect(lineRangeOf(chooseLines(null, 3, true))).toEqual({ start: 3, end: 3 });
  });

  it("clicks on line numbers choose lines, as the feature's own state (not the editor selection)", () => {
    const { view } = mount();
    numberCell(view, 4).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    document.dispatchEvent(new MouseEvent("mouseup"));
    expect(chosenLines(view.state)).toEqual({ start: 4, end: 4 });
    numberCell(view, 6).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, shiftKey: true }));
    document.dispatchEvent(new MouseEvent("mouseup"));
    expect(chosenLines(view.state)).toEqual({ start: 4, end: 6 });
    expect(view.state.selection.main.empty).toBe(true);
    expect(view.dom.querySelectorAll(".cm-lens-chosen-line")).toHaveLength(3);
    expect(view.dom.querySelectorAll(".cm-lineNumbers .cm-lens-chosen-gutter")).toHaveLength(3);
  });

  it("a drag upward from line 7 to line 4 chooses lines 4 to 7", () => {
    const { view } = mount();
    numberCell(view, 7).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    document.dispatchEvent(new MouseEvent("mousemove", { clientY: middleOf(view, 4) }));
    document.dispatchEvent(new MouseEvent("mouseup"));
    expect(chosenLines(view.state)).toEqual({ start: 4, end: 7 });
    // After release, moving the mouse changes nothing.
    document.dispatchEvent(new MouseEvent("mousemove", { clientY: middleOf(view, 9) }));
    expect(chosenLines(view.state)).toEqual({ start: 4, end: 7 });
  });

  it("a second click on the one chosen line clears it", () => {
    const { view } = mount();
    numberCell(view, 2).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    numberCell(view, 2).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    document.dispatchEvent(new MouseEvent("mouseup"));
    expect(chosenLines(view.state)).toBeNull();
  });
});

describe("the comment control and thread marks", () => {
  it("offers a comment beside the last chosen line and reports the range", () => {
    const { view, onLineRangeComment } = mount();
    view.dispatch({ effects: setLineChoice.of({ anchor: 5, head: 3 }) });
    const add = view.dom.querySelector<HTMLButtonElement>(".cm-lens-line-comment-add")!;
    expect(add.getAttribute("aria-label")).toBe("Comment on lines 3 to 5");
    add.click();
    expect(onLineRangeComment).toHaveBeenCalledWith({ start: 3, end: 5 });
  });

  it("draws a mark on a thread's first line that opens that thread", () => {
    const { view, onLineRangeComment } = mount();
    view.dispatch({ effects: setLineThreads.of([thread({}), thread({ start: 8, end: 8, alias: "TH-2", state: "resolved", drift: "drifted", label: "drifted" })]) });
    const marks = [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-lens-line-comment-mark")];
    expect(marks.map((mark) => mark.getAttribute("aria-label"))).toEqual(["1 comment on L2–3", "drifted"]);
    expect(marks[1]!.dataset).toMatchObject({ state: "resolved", drift: "drifted" });
    marks[0]!.click();
    expect(onLineRangeComment).toHaveBeenCalledWith({ start: 2, end: 3 }, "TH-1");
  });

  it("keeps marks and the choice on their text when lines are inserted above", () => {
    const { view } = mount();
    view.dispatch({ effects: [setLineThreads.of([thread({ start: 5, end: 6 })]), setLineChoice.of({ anchor: 5, head: 6 })] });
    view.dispatch({ changes: { from: 0, insert: "new 1\nnew 2\n" } });
    expect(lineThreadsNow(view.state).map(({ start, end }) => ({ start, end }))).toEqual([{ start: 7, end: 8 }]);
    expect(chosenLines(view.state)).toEqual({ start: 7, end: 8 });
  });

  it("a refresh from disk places the host's numbers on the new text, whichever arrives first", () => {
    const refresh = (view: EditorView) =>
      view.dispatch({ changes: { from: 0, insert: "a\nb\nc\n" }, annotations: Transaction.addToHistory.of(false) });
    // Seen live: the relocated thread (now 8-9) arrives, then the file reloads.
    const first = mount().view;
    first.dispatch({ effects: setLineThreads.of([thread({ start: 8, end: 9 })]) });
    refresh(first);
    expect(lineThreadsNow(first.state).map(({ start, end }) => ({ start, end }))).toEqual([{ start: 8, end: 9 }]);
    // The other order: the reload first, then the relocated thread.
    const second = mount().view;
    second.dispatch({ effects: setLineThreads.of([thread({ start: 5, end: 6 })]) });
    refresh(second);
    second.dispatch({ effects: setLineThreads.of([thread({ start: 8, end: 9 })]) });
    expect(lineThreadsNow(second.state).map(({ start, end }) => ({ start, end }))).toEqual([{ start: 8, end: 9 }]);
    // The chosen lines are the user's: they follow their text through a refresh.
    second.dispatch({ effects: setLineChoice.of({ anchor: 4, head: 4 }) });
    refresh(second);
    expect(chosenLines(second.state)).toEqual({ start: 7, end: 7 });
  });

  it("the keyboard route comments on the selection's lines (a selection ending at a line start excludes it)", () => {
    const { view, onLineRangeComment } = mount();
    const { doc } = view.state;
    view.dispatch({ selection: { anchor: doc.line(3).from + 2, head: doc.line(5).from } });
    expect(commentOnSelectedLines(view)).toBe(true);
    expect(onLineRangeComment).toHaveBeenCalledWith({ start: 3, end: 4 });
    expect(chosenLines(view.state)).toEqual({ start: 3, end: 4 });
    view.dispatch({ selection: { anchor: doc.line(6).from + 1 } });
    commentOnSelectedLines(view);
    expect(onLineRangeComment).toHaveBeenLastCalledWith({ start: 6, end: 6 });
  });

  it("stays inert while the host offers no comments", () => {
    const { view, onLineRangeComment } = mount(false);
    numberCell(view, 4).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(chosenLines(view.state)).toBeNull();
    view.dispatch({ effects: setLineThreads.of([thread({})]) });
    expect(view.dom.querySelector(".cm-lens-line-comment-mark")).toBeNull();
    expect(lineCommentsAvailable(view)).toBe(false);
    expect(commentOnSelectedLines(view)).toBe(false);
    expect(onLineRangeComment).not.toHaveBeenCalled();
  });
});
