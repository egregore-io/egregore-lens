// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { readMessageSelection } from "./messageSelection";

afterEach(() => {
  document.body.innerHTML = "";
  window.getSelection()?.removeAllRanges();
});

function transcript() {
  document.body.innerHTML = `
    <section id="scope">
      <div data-chat-row-id="a"><p id="a">first message words</p></div>
      <div id="tools">tool output</div>
      <div data-chat-row-id="b"><p id="b">second message words</p></div>
    </section>
    <textarea id="composer">draft</textarea>`;
  return document.getElementById("scope")!;
}

function select(start: Node, startOffset: number, end: Node, endOffset: number) {
  const range = document.createRange();
  range.setStart(start, startOffset);
  range.setEnd(end, endOffset);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

const text = (id: string) => document.getElementById(id)!.firstChild!;

describe("which message a selection belongs to", () => {
  it("names the one message the words are in", () => {
    const scope = transcript();
    expect(readMessageSelection(scope, select(text("a"), 6, text("a"), 13))).toEqual({
      kind: "one",
      rowId: "a",
      text: "message",
    });
  });

  it("refuses words from two messages", () => {
    const scope = transcript();
    expect(readMessageSelection(scope, select(text("a"), 6, text("b"), 6)).kind).toBe("spans");
  });

  it("ignores an edge that reaches into the next message without any of its words", () => {
    const scope = transcript();
    // A triple-click on the first paragraph ends at the start of the next row.
    const result = readMessageSelection(scope, select(text("a"), 0, text("b"), 0));
    expect(result).toEqual({ kind: "one", rowId: "a", text: "first message words" });
    // The user's own selection is left as it was.
    expect(window.getSelection()!.getRangeAt(0).endContainer).toBe(text("b"));
  });

  it("has nothing to say about a collapsed caret or words outside the transcript", () => {
    const scope = transcript();
    expect(readMessageSelection(scope, select(text("a"), 3, text("a"), 3)).kind).toBe("none");
    expect(readMessageSelection(scope, select(text("tools"), 0, text("tools"), 4)).kind).toBe("none");
  });
});
