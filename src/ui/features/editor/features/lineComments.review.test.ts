// @vitest-environment jsdom
// Review probes on the first line-comments slice (13db2fe0), kept as tests:
// the clicked thread is in its panel, the comment control is not hidden from
// assistive technology, blank lines get no invented anchor, and host data
// re-sent unchanged leaves marks where the user's edits moved them.
import { afterEach, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { lineCommentsFeature, lineThreadsNow, setLineChoice, setLineThreads, type LineThread } from "./lineComments";
import { codeLineFocus, codeLineThreads } from "../../comments/codeLineComments";
import { threadInBlock } from "../../comments/fileComments";
import type { FileCommentMark } from "../../comments/useFileComments";

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.innerHTML = "";
});

function mount(doc = "one\ntarget\nthree", withLineNumbers = false) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        ...(withLineNumbers ? [lineNumbers()] : []),
        lineCommentsFeature({ enabled: () => true, onLineRangeComment: () => {} }),
      ],
    }),
  });
  views.push(view);
  return view;
}

it("a mark moved by an unsaved edit opens a panel that includes the thread clicked", () => {
  const view = mount();
  const mark = {
    thread: { alias: "TH-1", state: "open", location: { startLine: 2, endLine: 2, state: "placed" } },
    latest: null,
  } as unknown as FileCommentMark;
  view.dispatch({ effects: setLineThreads.of(codeLineThreads([mark])) });
  view.dispatch({ changes: { from: 0, insert: "new\n" } });
  const [thread] = lineThreadsNow(view.state);
  expect(thread!.start).toBe(3);
  const focus = codeLineFocus({
    path: "/x.ts", contents: view.state.doc.toString(), range: thread!, threadAlias: thread!.alias, marks: [mark],
  });
  expect(threadInBlock(mark.thread, focus.block, focus.blocks)).toBe(true);
});

it("the Comment on line control takes focus outside any aria-hidden subtree", () => {
  const view = mount();
  view.dispatch({ effects: setLineChoice.of({ anchor: 2, head: 2 }) });
  const control = view.dom.querySelector<HTMLButtonElement>(".cm-lens-line-comment-add")!;
  control.focus();
  expect(document.activeElement).toBe(control);
  expect(control.closest("[aria-hidden=true]")).toBeNull();
});

it("a blank line is not given invented source text as its anchor", () => {
  const focus = codeLineFocus({ path: "/x.ts", contents: "one\n\nthree", range: { start: 2, end: 2 }, marks: [] });
  expect(focus.placement.anchor).not.toBe("(code)");
});

it("an unsaved edit moves a mark; the host re-sending the same thread data leaves it there", () => {
  const doc = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n");
  const view = mount(doc, true);
  const hostThread: LineThread = { start: 5, end: 5, alias: "t1", state: "open", label: "t1 on line 5" };
  view.dispatch({ effects: setLineThreads.of([hostThread]) });
  view.dispatch({ changes: { from: 0, insert: "new a\nnew b\n" } });
  expect(lineThreadsNow(view.state)[0]!.start).toBe(7);
  view.dispatch({ effects: setLineThreads.of([{ ...hostThread }]) });
  expect(lineThreadsNow(view.state)[0]!.start).toBe(7);
  expect(view.state.doc.line(7).text).toBe("line 5");
});
