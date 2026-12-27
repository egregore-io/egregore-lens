// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, Transaction } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import {
  chooseLines,
  commentOnSelectedLines,
  lineCommentsAvailable,
  lineCommentsBlocked,
  chosenLines,
  chosenQuote,
  lineCommentsFeature,
  lineRangeOf,
  lineThreadsNow,
  setLineChoice,
  setLineComments,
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
    document.dispatchEvent(new MouseEvent("mousemove", { clientY: middleOf(view, 4), buttons: 1 }));
    document.dispatchEvent(new MouseEvent("mouseup"));
    expect(chosenLines(view.state)).toEqual({ start: 4, end: 7 });
    // After release, moving the mouse changes nothing.
    document.dispatchEvent(new MouseEvent("mousemove", { clientY: middleOf(view, 9), buttons: 1 }));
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

describe("one press beside a line", () => {
  const press = (view: EditorView, line: number, more: MouseEventInit = {}) => {
    numberCell(view, line).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, ...more }));
    document.dispatchEvent(new MouseEvent("mouseup"));
  };

  it("starts a comment on that line; more lines are still chosen first", () => {
    const { view, onLineRangeComment } = mount();
    press(view, 4);
    expect(onLineRangeComment.mock.calls).toEqual([[{ start: 4, end: 4 }]]);
    press(view, 6, { shiftKey: true });
    press(view, 6);
    press(view, 6);
    // Shift made a range, then 6 alone was chosen and let go again.
    expect(onLineRangeComment.mock.calls).toEqual([[{ start: 4, end: 4 }], [{ start: 6, end: 6 }]]);
    numberCell(view, 7).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    document.dispatchEvent(new MouseEvent("mousemove", { clientY: middleOf(view, 9), buttons: 1 }));
    document.dispatchEvent(new MouseEvent("mousemove", { clientY: middleOf(view, 7), buttons: 1 }));
    document.dispatchEvent(new MouseEvent("mouseup"));
    expect(onLineRangeComment).toHaveBeenCalledTimes(2);
  });

  it("starts nothing where the host refuses, where a comment is already, or when the press is broken off", () => {
    const { view, onLineRangeComment } = mount();
    view.dispatch({ effects: setLineComments.of({ threads: [thread({})], blocked: null }) });
    press(view, 2);
    expect(chosenLines(view.state)).toEqual({ start: 2, end: 2 });
    numberCell(view, 5).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    document.dispatchEvent(new MouseEvent("mouseup"));
    view.dispatch({ effects: setLineComments.of({ threads: [], blocked: "Save the file first" }) });
    press(view, 7);
    expect(onLineRangeComment).not.toHaveBeenCalled();
  });

  it("marks the lines an open comment is on", () => {
    const { view } = mount();
    const lines = () => [...view.dom.querySelectorAll(".cm-lens-commented-line")].map((line) => line.textContent);
    view.dispatch({ effects: setLineComments.of({ threads: [thread({}), thread({ alias: "TH-2", start: 6, end: 6, state: "resolved" })], blocked: null }) });
    expect(lines()).toEqual(["line 2", "line 3"]);
    view.dispatch({ effects: setLineComments.of(null) });
    expect(lines()).toEqual([]);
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
    expect(onLineRangeComment).toHaveBeenCalledWith({ start: 2, end: 3 }, ["TH-1"]);
  });

  it("keeps marks and the choice on their text when lines are inserted above", () => {
    const { view } = mount();
    view.dispatch({ effects: [setLineThreads.of([thread({ start: 5, end: 6 })]), setLineChoice.of({ anchor: 5, head: 6 })] });
    view.dispatch({ changes: { from: 0, insert: "new 1\nnew 2\n" } });
    expect(lineThreadsNow(view.state).map(({ start, end }) => ({ start, end }))).toEqual([{ start: 7, end: 8 }]);
    expect(chosenLines(view.state)).toEqual({ start: 7, end: 8 });
  });

  it("a refresh from disk (a remote change) places the host's numbers on the new text, whichever arrives first", () => {
    const refresh = (view: EditorView) =>
      view.dispatch({ changes: { from: 0, insert: "a\nb\nc\n" }, annotations: [Transaction.addToHistory.of(false), Transaction.remote.of(true)] });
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
    expect(onLineRangeComment).toHaveBeenCalledWith({ start: 3, end: 4 }, undefined, "ne 3\nline 4\n");
    expect(chosenLines(view.state)).toEqual({ start: 3, end: 4 });
    view.dispatch({ selection: { anchor: doc.line(6).from + 1 } });
    commentOnSelectedLines(view);
    expect(onLineRangeComment).toHaveBeenLastCalledWith({ start: 6, end: 6 });
  });

  //: selecting text and commenting on exactly that selection works in the source view too.
  it("selected text offers a comment on its lines at once, carrying the text, and a click in the text takes it away", () => {
    const { view, onLineRangeComment } = mount();
    const { doc } = view.state;
    view.dispatch({ selection: { anchor: doc.line(2).from + 5, head: doc.line(4).from + 4 }, userEvent: "select.pointer" });
    expect(chosenLines(view.state)).toEqual({ start: 2, end: 4 });
    expect(chosenQuote(view.state)).toBe("2\nline 3\nline");
    const add = view.dom.querySelector<HTMLButtonElement>(".cm-lens-line-comment-add")!;
    expect(add.getAttribute("aria-label")).toBe("Comment on lines 2 to 4");
    expect(view.dom.querySelector<HTMLElement>(".cm-lens-line-comment-tip")!.dataset.line).toBe("4");
    add.click();
    expect(onLineRangeComment).toHaveBeenLastCalledWith({ start: 2, end: 4 }, undefined, "2\nline 3\nline");
    // A selection on one line is that line.
    view.dispatch({ selection: { anchor: doc.line(7).from, head: doc.line(7).from + 4 }, userEvent: "select" });
    expect([chosenLines(view.state), chosenQuote(view.state)]).toEqual([{ start: 7, end: 7 }, "line"]);
    // Collapsed by a click: the selection's choice goes with it.
    view.dispatch({ selection: { anchor: doc.line(9).from }, userEvent: "select.pointer" });
    expect(chosenLines(view.state)).toBeNull();
    expect(view.dom.querySelector(".cm-lens-line-comment-add")).toBeNull();
  });

  it("a choice made on the line numbers stays when the text selection changes, and carries no text", () => {
    const { view, onLineRangeComment } = mount();
    numberCell(view, 5).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    view.dispatch({ selection: { anchor: view.state.doc.line(8).from }, userEvent: "select.pointer" });
    expect([chosenLines(view.state), chosenQuote(view.state)]).toEqual([{ start: 5, end: 5 }, null]);
    view.dom.querySelector<HTMLButtonElement>(".cm-lens-line-comment-add")!.click();
    expect(onLineRangeComment).toHaveBeenLastCalledWith({ start: 5, end: 5 });
  });

  it("a selection made by the program (not the person) chooses nothing", () => {
    const { view } = mount();
    view.dispatch({ selection: { anchor: 0, head: 12 } });
    expect(chosenLines(view.state)).toBeNull();
  });

  it("a chosen line stays on its text when a whole line is inserted at its start", () => {
    const { view } = mount();
    view.dispatch({ effects: setLineChoice.of({ anchor: 4, head: 4 }) });
    view.dispatch({ changes: { from: view.state.doc.line(4).from, insert: "inserted\n" } });
    expect(chosenLines(view.state)).toEqual({ start: 5, end: 5 });
    expect(view.state.doc.line(5).text).toBe("line 4");
  });

  it("host data that only changes words keeps the mapped mark; a host move places it again", () => {
    const { view } = mount();
    view.dispatch({ effects: setLineThreads.of([thread({ start: 5, end: 5 })]) });
    view.dispatch({ changes: { from: 0, insert: "new\n" } });
    view.dispatch({ effects: setLineThreads.of([thread({ start: 5, end: 5, label: "2 comments on L5", state: "resolved" })]) });
    expect(lineThreadsNow(view.state).map(({ start, state }) => ({ start, state }))).toEqual([{ start: 6, state: "resolved" }]);
    view.dispatch({ effects: setLineThreads.of([thread({ start: 9, end: 9 })]) });
    expect(lineThreadsNow(view.state)[0]!.start).toBe(9);
  });
});

describe("the drag", () => {
  function dragFrom(view: EditorView, line: number) {
    numberCell(view, line).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  }
  const moveTo = (view: EditorView, line: number) =>
    document.dispatchEvent(new MouseEvent("mousemove", { clientY: middleOf(view, line), buttons: 1 }));

  it("stops following the mouse on window blur, on Escape and when the button is found released", () => {
    const { view } = mount();
    dragFrom(view, 3);
    window.dispatchEvent(new Event("blur"));
    moveTo(view, 6);
    expect(chosenLines(view.state)).toEqual({ start: 3, end: 3 });

    dragFrom(view, 5);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    moveTo(view, 8);
    expect(chosenLines(view.state)).toEqual({ start: 5, end: 5 });

    dragFrom(view, 2);
    document.dispatchEvent(new MouseEvent("mousemove", { clientY: middleOf(view, 4), buttons: 0 }));
    moveTo(view, 7);
    expect(chosenLines(view.state)).toEqual({ start: 2, end: 2 });
  });

  it("removes every document and window listener when the view is destroyed mid-drag", () => {
    const { view } = mount();
    const added: Array<[EventTarget, string, unknown]> = [];
    const removed: Array<[EventTarget, string, unknown]> = [];
    for (const target of [document, window] as EventTarget[]) {
      const add = target.addEventListener.bind(target);
      const remove = target.removeEventListener.bind(target);
      vi.spyOn(target, "addEventListener").mockImplementation((type, listener, options) => {
        added.push([target, type, listener]);
        add(type, listener, options);
      });
      vi.spyOn(target, "removeEventListener").mockImplementation((type, listener, options) => {
        removed.push([target, type, listener]);
        remove(type, listener, options);
      });
    }
    dragFrom(view, 3);
    expect(added.length).toBeGreaterThan(0);
    views.splice(views.indexOf(view), 1);
    view.destroy();
    for (const [target, type, listener] of added) {
      expect(removed.some(([t, ty, l]) => t === target && ty === type && l === listener)).toBe(true);
    }
    vi.restoreAllMocks();
  });
});

describe("when comments are off or blocked", () => {
  it("the host turning comments off removes the affordance; turning them on brings it back", () => {
    const { view, onLineRangeComment } = mount();
    expect(view.dom.classList.contains("cm-lens-line-comments-on")).toBe(true);
    view.dispatch({ effects: [setLineChoice.of({ anchor: 2, head: 2 }), setLineComments.of(null)] });
    expect(view.dom.classList.contains("cm-lens-line-comments-on")).toBe(false);
    expect(chosenLines(view.state)).toBeNull();
    expect(view.dom.querySelector(".cm-lens-line-comments")).toBeNull();
    expect(view.contentDOM.hasAttribute("tabindex")).toBe(false);
    expect(lineCommentsAvailable(view)).toBe(false);
    numberCell(view, 4).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(chosenLines(view.state)).toBeNull();
    expect(onLineRangeComment).not.toHaveBeenCalled();

    view.dispatch({ effects: setLineComments.of({ threads: [thread({})] }) });
    expect(view.dom.classList.contains("cm-lens-line-comments-on")).toBe(true);
    expect(view.dom.querySelectorAll(".cm-lens-line-comment-mark")).toHaveLength(1);
  });

  it("while the host blocks new comments the control says why and does nothing; marks still open", () => {
    const { view, onLineRangeComment } = mount();
    view.dispatch({
      effects: [
        setLineComments.of({ threads: [thread({})], blocked: "Save the file to comment on its lines" }),
        setLineChoice.of({ anchor: 5, head: 5 }),
      ],
    });
    const add = view.dom.querySelector<HTMLButtonElement>(".cm-lens-line-comment-add")!;
    expect(add.getAttribute("aria-disabled")).toBe("true");
    expect(add.title).toBe("Save the file to comment on its lines");
    add.click();
    expect(lineCommentsBlocked(view.state)).toBe("Save the file to comment on its lines");
    expect(onLineRangeComment).not.toHaveBeenCalled();
    view.dom.querySelector<HTMLButtonElement>(".cm-lens-line-comment-mark")!.click();
    expect(onLineRangeComment).toHaveBeenCalledWith({ start: 2, end: 3 }, ["TH-1"]);

    view.dispatch({ effects: setLineComments.of({ threads: [thread({})], blocked: null }) });
    view.dom.querySelector<HTMLButtonElement>(".cm-lens-line-comment-add")!.click();
    expect(onLineRangeComment).toHaveBeenLastCalledWith({ start: 5, end: 5 });

    // The menu's route is refused the same way (it still chooses the lines).
    view.dispatch({ effects: setLineComments.of({ threads: [], blocked: "Save the file to comment on its lines" }) });
    const calls = onLineRangeComment.mock.calls.length;
    expect(commentOnSelectedLines(view)).toBe(false);
    expect(onLineRangeComment).toHaveBeenCalledTimes(calls);
  });
});

describe("keyboard and assistive technology", () => {
  it("read-only code is a tab stop, gutter buttons are not, and Ctrl+Alt+C focuses the control outside the hidden gutter", () => {
    const { view, onLineRangeComment } = mount();
    view.dispatch({ effects: setLineThreads.of([thread({ start: 3, end: 3 })]) });
    expect(view.contentDOM.getAttribute("tabindex")).toBe("0");
    view.contentDOM.focus();
    expect(document.activeElement).toBe(view.contentDOM);
    const { doc } = view.state;
    view.dispatch({ selection: { anchor: doc.line(3).from, head: doc.line(4).from + 1 } });
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "c", code: "KeyC", keyCode: 67, ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    expect(chosenLines(view.state)).toEqual({ start: 3, end: 4 });
    // Lines with a discussion: focus lands on opening it; creating a new one is the next control.
    const open = document.activeElement as HTMLButtonElement;
    expect(open.classList.contains("cm-lens-line-comment-open")).toBe(true);
    expect(open.closest("[aria-hidden=true]")).toBeNull();
    expect(open.getAttribute("aria-label")).toBe("Open comments on lines 3 to 4, 1 comment thread");
    const add = view.dom.querySelector<HTMLButtonElement>(".cm-lens-line-comment-add")!;
    expect(add.closest("[aria-hidden=true]")).toBeNull();
    expect(add.getAttribute("aria-label")).toBe("Comment on lines 3 to 4");
    // Nothing focusable is left inside the gutters, which CodeMirror hides.
    for (const hidden of view.dom.querySelectorAll("[aria-hidden=true]")) {
      for (const button of hidden.querySelectorAll<HTMLElement>("button, [tabindex]")) expect(button.tabIndex).toBe(-1);
    }
    open.click();
    expect(onLineRangeComment).toHaveBeenLastCalledWith({ start: 3, end: 4 }, ["TH-1"]);
    add.click();
    // With the selected text the lines were chosen from.
    expect(onLineRangeComment).toHaveBeenLastCalledWith({ start: 3, end: 4 }, undefined, "line 3\nl");
    add.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(chosenLines(view.state)).toBeNull();
    expect(document.activeElement).toBe(view.contentDOM);
  });

  it("while new comments are off, the lines' discussion still opens, by pointer and keyboard", () => {
    const { view, onLineRangeComment } = mount();
    view.dispatch({ effects: setLineComments.of({ threads: [thread({ start: 5, end: 5 })], blocked: "Save the file to comment on its lines" }) });
    const { doc } = view.state;
    view.dispatch({ selection: { anchor: doc.line(5).from } });
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "c", code: "KeyC", keyCode: 67, ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    const open = document.activeElement as HTMLButtonElement;
    expect(open.classList.contains("cm-lens-line-comment-open")).toBe(true);
    expect(open.hasAttribute("aria-disabled")).toBe(false);
    const add = view.dom.querySelector<HTMLButtonElement>(".cm-lens-line-comment-add")!;
    expect(add.getAttribute("aria-disabled")).toBe("true");
    open.click();
    expect(onLineRangeComment).toHaveBeenCalledWith({ start: 5, end: 5 }, ["TH-1"]);
    // The gutter mark itself is not covered: the control's row leaves its slot to it.
    const tip = add.closest<HTMLElement>(".cm-lens-line-comment-tip")!;
    expect(getComputedStyle(tip).pointerEvents).toBe("none");
  });

  it("Open comments on a range opens every thread it names, by identity", () => {
    const { view, onLineRangeComment } = mount();
    view.dispatch({
      effects: [
        setLineThreads.of([thread({ start: 1, end: 1, alias: "TH-1" }), thread({ start: 3, end: 3, alias: "TH-3" })]),
        setLineChoice.of({ anchor: 1, head: 3 }),
      ],
    });
    const open = view.dom.querySelector<HTMLButtonElement>(".cm-lens-line-comment-open")!;
    expect(open.getAttribute("aria-label")).toBe("Open comments on lines 1 to 3, 2 comment threads");
    open.click();
    expect(onLineRangeComment).toHaveBeenCalledWith({ start: 1, end: 3 }, ["TH-1", "TH-3"]);
  });

  it("the control sits at the choice's head (its visible end), also for a backward selection", () => {
    const { view } = mount();
    const { doc } = view.state;
    // A backward selection from line 9 up to line 2: the head (and the view) is at line 2.
    view.dispatch({ selection: { anchor: doc.line(9).from + 2, head: doc.line(2).from + 1 } });
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "c", code: "KeyC", keyCode: 67, ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    expect(chosenLines(view.state)).toEqual({ start: 2, end: 9 });
    const tip = () => view.dom.querySelector<HTMLElement>(".cm-lens-line-comment-tip")!;
    expect(tip().dataset.line).toBe("2");
    // A click on 7 then shift-click on 3: the head is 3.
    view.dispatch({ effects: setLineChoice.of({ anchor: 7, head: 3 }) });
    expect(tip().dataset.line).toBe("3");
  });
});

describe("inert hosts", () => {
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
