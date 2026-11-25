// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import CodeMirrorViewer from "./CodeMirrorViewer";

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () =>
    ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
});

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

const viewOf = (container: HTMLElement) =>
  EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;

const contentOf = (container: HTMLElement) => container.querySelector(".cm-content")!;

const typeAtEnd = (view: EditorView, text: string) =>
  view.dispatch({ changes: { from: view.state.doc.length, insert: text }, userEvent: "input.type" });

function makeLines(count: number, sep: "\n" | "\r\n" = "\n"): string {
  return Array.from({ length: count }, (_, i) => `line ${i + 1}`).join(sep);
}

// `@codemirror/state` defines `sliceString` on its concrete `TextLeaf` and `TextNode`
// subclasses rather than on `Text.prototype`. Spy on both concrete prototypes.
function spyDocSliceString() {
  const leafProto = Object.getPrototypeOf(Text.of(["a"])) as Text;
  const nodeProto = Object.getPrototypeOf(Text.of(Array.from({ length: 200 }, () => "x"))) as Text;
  const protos = leafProto === nodeProto ? [leafProto] : [leafProto, nodeProto];
  const spies = protos.map((proto) => vi.spyOn(proto, "sliceString"));
  return {
    fullDocCalls(): number {
      return spies.reduce(
        (sum, spy) =>
          sum +
          spy.mock.calls.filter((args, idx) => {
            const target = spy.mock.contexts[idx] as Text | undefined;
            const from = args[0] ?? 0;
            const to = args[1] ?? target?.length;
            return target !== undefined && from === 0 && to === target.length;
          }).length,
        0,
      );
    },
  };
}

describe("CodeMirrorViewer keystroke echo fast path (T-72)", () => {
  it("serializes at most once per keystroke and skips re-scan/dispatch when parent echoes contents", () => {
    function Parent() {
      const [text, setText] = useState("hello\nworld");
      return <CodeMirrorViewer contents={text} editable onChange={setText} path="/w/p.md" />;
    }

    const { container } = render(<Parent />);
    const view = viewOf(container);

    const sliceSpy = spyDocSliceString();
    const toStringSpy = vi.spyOn(Text.prototype, "toString");
    const dispatchSpy = vi.spyOn(view, "dispatch");

    act(() => typeAtEnd(view, "!"));

    expect(sliceSpy.fullDocCalls()).toBe(1);
    expect(toStringSpy).toHaveBeenCalledTimes(0);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect(view.state.doc.sliceString(0)).toBe("hello\nworld!");
  });

  it("does at most 1 serialization per keystroke and 0 full-text regex scans in a 5,000-line LF document", () => {
    const initial = makeLines(5_000, "\n");
    function Parent() {
      const [text, setText] = useState(initial);
      return <CodeMirrorViewer contents={text} editable onChange={setText} path="/w/large.txt" />;
    }

    const { container } = render(<Parent />);
    const view = viewOf(container);

    const sliceSpy = spyDocSliceString();
    const toStringSpy = vi.spyOn(Text.prototype, "toString");
    const regexTestSpy = vi.spyOn(RegExp.prototype, "test");

    const chars = ["a", "b", "c", "d", "e"];
    for (const ch of chars) {
      act(() => typeAtEnd(view, ch));
    }

    expect(sliceSpy.fullDocCalls()).toBe(chars.length);
    expect(toStringSpy).toHaveBeenCalledTimes(0);
    const fullDocRegexScans = regexTestSpy.mock.calls.filter(
      ([arg]) => typeof arg === "string" && arg.length >= initial.length,
    );
    expect(fullDocRegexScans).toHaveLength(0);
    expect(view.state.doc.line(5_000).text).toBe("line 5000abcde");
  });

  it("does at most 1 serialization per keystroke and 0 full-text regex scans in a 5,000-line CRLF document", () => {
    const initial = makeLines(5_000, "\r\n");
    let latest = initial;
    function Parent() {
      const [text, setText] = useState(initial);
      return (
        <CodeMirrorViewer
          contents={text}
          editable
          onChange={(next) => {
            latest = next;
            setText(next);
          }}
          path="/w/large-crlf.txt"
        />
      );
    }

    const { container } = render(<Parent />);
    const view = viewOf(container);

    const sliceSpy = spyDocSliceString();
    const toStringSpy = vi.spyOn(Text.prototype, "toString");
    const regexTestSpy = vi.spyOn(RegExp.prototype, "test");

    act(() => typeAtEnd(view, "!"));
    act(() => typeAtEnd(view, "?"));

    expect(sliceSpy.fullDocCalls()).toBe(2);
    expect(toStringSpy).toHaveBeenCalledTimes(0);
    const fullDocRegexScans = regexTestSpy.mock.calls.filter(
      ([arg]) => typeof arg === "string" && arg.length >= initial.length,
    );
    expect(fullDocRegexScans).toHaveLength(0);
    expect(latest.endsWith("\r\nline 5000!?")).toBe(true);
  });

  it("still applies genuine external refreshes (diff outside undo, line-ending switches, single-line CRLF)", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents={"left\nright"} editable onChange={onChange} path="/w/ext.md" />,
    );
    const view = viewOf(container);

    // User edit on line 1
    act(() => view.dispatch({ changes: { from: 4, insert: "!" }, userEvent: "input.type" }));
    expect(onChange).toHaveBeenLastCalledWith("left!\nright");
    onChange.mockClear();

    // External refresh changes line 2 only -> minimal diff outside undo history
    rerender(<CodeMirrorViewer contents={"left!\nRIGHT"} editable onChange={onChange} path="/w/ext.md" />);
    expect(onChange).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("left!\nRIGHT");

    // Undo reverts user edit while keeping external refresh
    act(() => {
      fireEvent.keyDown(contentOf(container), { key: "z", code: "KeyZ", ctrlKey: true });
    });
    expect(onChange).toHaveBeenLastCalledWith("left\nRIGHT");
    onChange.mockClear();

    // Same-text, different line-ending refresh (LF -> CRLF)
    rerender(<CodeMirrorViewer contents={"left\r\nRIGHT"} editable onChange={onChange} path="/w/ext.md" />);
    expect(onChange).not.toHaveBeenCalled();
    act(() => typeAtEnd(view, "?"));
    expect(onChange).toHaveBeenLastCalledWith("left\r\nRIGHT?");
    onChange.mockClear();

    // Single-line refresh of a CRLF file preserves CRLF
    rerender(<CodeMirrorViewer contents={"single"} editable onChange={onChange} path="/w/ext.md" />);
    expect(onChange).not.toHaveBeenCalled();
    act(() => view.dispatch({ selection: { anchor: 6 } }));
    act(() => {
      fireEvent.keyDown(contentOf(container), { key: "Enter", code: "Enter" });
    });
    expect(onChange).toHaveBeenLastCalledWith("single\r\n");
  });

  it("resets fileLineBreak cleanly when opening a different path with the same contents", () => {
    const onChange = vi.fn();
    const onSave = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents={"a\r\nb"} editable onChange={onChange} onSave={onSave} path="/w/a.md" />,
    );
    // Reduce to single line (still CRLF for /w/a.md)
    rerender(
      <CodeMirrorViewer contents={"ab"} editable onChange={onChange} onSave={onSave} path="/w/a.md" />,
    );
    // Open a different path with the exact same single-line contents -> must reset to LF
    rerender(
      <CodeMirrorViewer contents={"ab"} editable onChange={onChange} onSave={onSave} path="/w/b.md" />,
    );
    expect(onChange).not.toHaveBeenCalled();
    const view = viewOf(container);
    act(() => view.dispatch({ selection: { anchor: 1 } }));
    act(() => {
      fireEvent.keyDown(contentOf(container), { key: "Enter", code: "Enter" });
    });
    expect(onChange).toHaveBeenLastCalledWith("a\nb");
    act(() => {
      fireEvent.keyDown(contentOf(container), { key: "s", code: "KeyS", ctrlKey: true });
    });
    expect(onSave).toHaveBeenLastCalledWith("a\nb");
  });
});
