// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import CodeMirrorViewer from "./CodeMirrorViewer";

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () =>
    ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
});
afterEach(() => cleanup());

const PATH = "/w/notes.md";
const viewOf = (container: HTMLElement) =>
  EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
const content = (container: HTMLElement) => container.querySelector(".cm-content")!;
const typeAtEnd = (container: HTMLElement, text: string) => {
  const view = viewOf(container);
  act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: text }, userEvent: "input.type" }));
};
const cursorToEnd = (container: HTMLElement) => {
  const view = viewOf(container);
  act(() => view.dispatch({ selection: { anchor: view.state.doc.length } }));
};
const pressEnter = (container: HTMLElement) =>
  act(() => {
    fireEvent.keyDown(content(container), { key: "Enter", code: "Enter" });
  });
const pressSave = (container: HTMLElement) =>
  act(() => {
    fireEvent.keyDown(content(container), { key: "s", code: "KeyS", ctrlKey: true });
  });
const paste = (container: HTMLElement, text: string) =>
  act(() => {
    fireEvent.paste(content(container), { clipboardData: { getData: () => text, types: ["text/plain"] } });
  });

describe("CodeMirrorViewer keeps a file's line endings", () => {
  it("opening a CRLF file shows exactly its lines, and the first edit and Undo are exact", () => {
    const onChange = vi.fn();
    const { container } = render(
      <CodeMirrorViewer contents={"a\r\nb"} editable onChange={onChange} path={PATH} />,
    );
    const view = viewOf(container);
    expect(view.state.doc.lines).toBe(2);
    expect(view.state.doc.toString()).toBe("a\nb");
    expect(onChange).not.toHaveBeenCalled();

    typeAtEnd(container, "c");
    expect(onChange).toHaveBeenLastCalledWith("a\r\nbc");
    act(() => {
      fireEvent.keyDown(content(container), { key: "z", code: "KeyZ", ctrlKey: true });
    });
    expect(view.state.doc.lines).toBe(2);
    expect(onChange).toHaveBeenLastCalledWith("a\r\nb");
  });

  for (const [kind, separator] of [["CRLF", "\r\n"], ["CR", "\r"]] as const) {
    it(`Shift+Alt+Down (copy lines down) in a ${kind} file keeps every line separate, saves ${kind}, and undoes`, () => {
      const original = ["a", "b", "c"].join(separator);
      const onChange = vi.fn();
      const onSave = vi.fn();
      const { container } = render(
        <CodeMirrorViewer contents={original} editable onChange={onChange} onSave={onSave} path={PATH} />,
      );
      const view = viewOf(container);
      act(() => view.dispatch({ selection: { anchor: 0, head: 3 } }));
      act(() => {
        fireEvent.keyDown(content(container), { key: "ArrowDown", code: "ArrowDown", shiftKey: true, altKey: true });
      });
      const copied = ["a", "b", "a", "b", "c"].join(separator);
      expect(view.state.doc.lines).toBe(5);
      expect(view.state.doc.toString()).toBe("a\nb\na\nb\nc");
      expect(onChange).toHaveBeenLastCalledWith(copied);
      pressSave(container);
      expect(onSave).toHaveBeenLastCalledWith(copied);

      act(() => {
        fireEvent.keyDown(content(container), { key: "z", code: "KeyZ", ctrlKey: true });
      });
      expect(view.state.doc.lines).toBe(3);
      expect(onChange).toHaveBeenLastCalledWith(original);
    });
  }

  it("a CRLF file that a refresh briefly turns into one line keeps CRLF for the next break", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents={"a\r\nb"} editable onChange={onChange} path={PATH} />,
    );
    rerender(<CodeMirrorViewer contents={"ab"} editable onChange={onChange} path={PATH} />);
    const view = viewOf(container);
    act(() => view.dispatch({ selection: { anchor: 1 } }));
    pressEnter(container);
    expect(onChange).toHaveBeenLastCalledWith("a\r\nb");
  });

  it("a different one-line file starts with LF even if its text equals the previous CRLF file's last draft", () => {
    const onChange = vi.fn();
    const onSave = vi.fn();
    const editor = (path: string, contents: string) => (
      <CodeMirrorViewer contents={contents} editable onChange={onChange} onSave={onSave} path={path} />
    );
    const { container, rerender } = render(editor(PATH, "a\r\nb"));
    rerender(editor(PATH, "ab"));
    rerender(editor("/w/other.md", "ab"));
    expect(onChange).not.toHaveBeenCalled();
    const view = viewOf(container);
    act(() => view.dispatch({ selection: { anchor: 1 } }));
    pressEnter(container);
    expect(onChange).toHaveBeenLastCalledWith("a\nb");
    pressSave(container);
    expect(onSave).toHaveBeenLastCalledWith("a\nb");
  });

  it("a same-path CRLF refresh shows exactly the new lines and sends nothing", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents={"a\r\nb"} editable onChange={onChange} path={PATH} />,
    );
    rerender(<CodeMirrorViewer contents={"a\r\nB\r\nc"} editable onChange={onChange} path={PATH} />);
    const view = viewOf(container);
    expect(view.state.doc.lines).toBe(3);
    expect(view.state.doc.toString()).toBe("a\nB\nc");
    expect(onChange).not.toHaveBeenCalled();
    typeAtEnd(container, "!");
    expect(onChange).toHaveBeenLastCalledWith("a\r\nB\r\nc!");
  });

  it("opening a mixed-ending file adds no lines (its endings are still normalised on edit, as before)", () => {
    const { container } = render(
      <CodeMirrorViewer contents={"a\r\nb\nc"} editable onChange={() => {}} path={PATH} />,
    );
    expect(viewOf(container).state.doc.lines).toBe(3);
  });

  it("a Windows (CRLF) file stays CRLF when you type in it", () => {
    const onChange = vi.fn();
    const { container } = render(
      <CodeMirrorViewer contents={"one\r\ntwo\r\n"} editable onChange={onChange} path={PATH} />,
    );
    typeAtEnd(container, "three");
    expect(onChange).toHaveBeenLastCalledWith("one\r\ntwo\r\nthree");
  });

  it("Enter in a CRLF file inserts CRLF", () => {
    const onChange = vi.fn();
    const { container } = render(
      <CodeMirrorViewer contents={"one\r\ntwo"} editable onChange={onChange} path={PATH} />,
    );
    cursorToEnd(container);
    pressEnter(container);
    typeAtEnd(container, "three");
    expect(onChange).toHaveBeenLastCalledWith("one\r\ntwo\r\nthree");
  });

  it("Ctrl+S on an edited CRLF file saves CRLF", () => {
    const onSave = vi.fn();
    const { container } = render(
      <CodeMirrorViewer contents={"one\r\ntwo"} editable onChange={() => {}} onSave={onSave} path={PATH} />,
    );
    typeAtEnd(container, "!");
    pressSave(container);
    expect(onSave).toHaveBeenCalledWith("one\r\ntwo!");
  });

  it("pasting LF text into a CRLF file stores it as CRLF lines", () => {
    const onChange = vi.fn();
    const { container } = render(
      <CodeMirrorViewer contents={"one\r\n"} editable onChange={onChange} path={PATH} />,
    );
    cursorToEnd(container);
    paste(container, "two\nthree");
    expect(onChange).toHaveBeenLastCalledWith("one\r\ntwo\r\nthree");
    expect(viewOf(container).state.doc.lines).toBe(3);
  });

  it("an old-Mac (CR) file stays CR", () => {
    const onChange = vi.fn();
    const { container } = render(
      <CodeMirrorViewer contents={"one\rtwo"} editable onChange={onChange} path={PATH} />,
    );
    typeAtEnd(container, "!");
    expect(onChange).toHaveBeenLastCalledWith("one\rtwo!");
  });

  it("a Unix (LF) file stays LF", () => {
    const onChange = vi.fn();
    const { container } = render(
      <CodeMirrorViewer contents={"one\ntwo"} editable onChange={onChange} path={PATH} />,
    );
    cursorToEnd(container);
    pressEnter(container);
    typeAtEnd(container, "three");
    expect(onChange).toHaveBeenLastCalledWith("one\ntwo\nthree");
  });

  it("re-sending the same CRLF text changes nothing and is not undoable", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents={"one\r\ntwo"} editable onChange={onChange} path={PATH} />,
    );
    const before = viewOf(container).state;
    rerender(<CodeMirrorViewer contents={"one\r\ntwo"} editable onChange={onChange} path={PATH} />);
    rerender(<CodeMirrorViewer contents={"one\r\ntwo "} editable onChange={onChange} path={PATH} />);
    rerender(<CodeMirrorViewer contents={"one\r\ntwo"} editable onChange={onChange} path={PATH} />);
    expect(viewOf(container).state.doc.lines).toBe(2);
    expect(onChange).not.toHaveBeenCalled();
    expect(before.doc.lines).toBe(2);
    typeAtEnd(container, "!");
    expect(onChange).toHaveBeenLastCalledWith("one\r\ntwo!");
  });

  it("a CRLF refresh of another line keeps the user's edit undoable, in CRLF", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents={"left\r\nright"} editable onChange={onChange} path={PATH} />,
    );
    const view = viewOf(container);
    act(() => view.dispatch({ changes: { from: 4, insert: "!" }, userEvent: "input.type" }));
    expect(onChange).toHaveBeenLastCalledWith("left!\r\nright");
    onChange.mockClear();

    rerender(<CodeMirrorViewer contents={"left!\r\nRIGHT"} editable onChange={onChange} path={PATH} />);
    expect(onChange).not.toHaveBeenCalled();
    act(() => {
      fireEvent.keyDown(content(container), { key: "z", code: "KeyZ", ctrlKey: true });
    });
    expect(onChange).toHaveBeenLastCalledWith("left\r\nRIGHT");
  });

  it("a refresh that switches the file from LF to CRLF is then edited as CRLF", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents={"one\ntwo"} editable onChange={onChange} path={PATH} />,
    );
    rerender(<CodeMirrorViewer contents={"one\r\ntwo"} editable onChange={onChange} path={PATH} />);
    expect(viewOf(container).state.doc.lines).toBe(2);
    typeAtEnd(container, "!");
    expect(onChange).toHaveBeenLastCalledWith("one\r\ntwo!");
  });

  it("a refresh that switches the file from CRLF to LF is then edited as LF, with no stray breaks", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents={"one\r\ntwo"} editable onChange={onChange} path={PATH} />,
    );
    rerender(<CodeMirrorViewer contents={"one\ntwo\nthree"} editable onChange={onChange} path={PATH} />);
    expect(viewOf(container).state.doc.lines).toBe(3);
    typeAtEnd(container, "!");
    expect(onChange).toHaveBeenLastCalledWith("one\ntwo\nthree!");
  });
});
