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
const textOf = (container: HTMLElement) => viewOf(container).state.doc.toString();
const typeAtEnd = (container: HTMLElement, text: string) => {
  const view = viewOf(container);
  act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: text }, userEvent: "input.type" }));
};
// The real key path: Mod-z from the history keymap (Mod is Ctrl outside macOS).
const pressUndo = (container: HTMLElement) =>
  act(() => {
    fireEvent.keyDown(container.querySelector(".cm-content")!, { key: "z", code: "KeyZ", ctrlKey: true });
  });

describe("CodeMirrorViewer: an external refresh of the same file is not an undoable edit", () => {
  it("Undo after a refresh does not bring the old text back or send it out", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents="version A" editable onChange={onChange} path={PATH} />,
    );
    rerender(<CodeMirrorViewer contents="version B" editable onChange={onChange} path={PATH} />);
    expect(textOf(container)).toBe("version B");
    expect(onChange).not.toHaveBeenCalled(); // the refresh itself does not mark the draft changed

    pressUndo(container);
    expect(textOf(container)).toBe("version B");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("typing after a refresh is undoable back to the refreshed text, and no further", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents="version A" editable onChange={onChange} path={PATH} />,
    );
    rerender(<CodeMirrorViewer contents="version B" editable onChange={onChange} path={PATH} />);

    typeAtEnd(container, "!");
    expect(textOf(container)).toBe("version B!");
    expect(onChange).toHaveBeenLastCalledWith("version B!");

    pressUndo(container);
    expect(textOf(container)).toBe("version B");
    expect(onChange).toHaveBeenLastCalledWith("version B");

    pressUndo(container);
    expect(textOf(container)).toBe("version B");
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalledWith("version A");
  });

  it("edits made before a refresh cannot be undone into the refreshed text", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents="version A" editable onChange={onChange} path={PATH} />,
    );
    typeAtEnd(container, " edited");
    expect(textOf(container)).toBe("version A edited");
    onChange.mockClear();

    rerender(<CodeMirrorViewer contents="version B" editable onChange={onChange} path={PATH} />);
    pressUndo(container);
    expect(textOf(container)).toBe("version B");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("a refresh while read-only, then Edit, then Undo keeps the refreshed text (the Files path)", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(<CodeMirrorViewer contents="version A" path={PATH} />);
    rerender(<CodeMirrorViewer contents="version B" path={PATH} />);
    rerender(<CodeMirrorViewer contents="version B" editable onChange={onChange} path={PATH} />);

    pressUndo(container);
    expect(textOf(container)).toBe("version B");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("a refresh that changes only another line keeps the user's own edit undoable", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents={"left\nright"} editable onChange={onChange} path={PATH} />,
    );
    const view = viewOf(container);
    act(() => view.dispatch({ changes: { from: 4, insert: "!" }, userEvent: "input.type" }));
    expect(onChange).toHaveBeenLastCalledWith("left!\nright");
    onChange.mockClear();

    rerender(<CodeMirrorViewer contents={"left!\nRIGHT"} editable onChange={onChange} path={PATH} />);
    expect(textOf(container)).toBe("left!\nRIGHT");
    expect(onChange).not.toHaveBeenCalled();

    pressUndo(container);
    expect(textOf(container)).toBe("left\nRIGHT");
    expect(onChange).toHaveBeenLastCalledWith("left\nRIGHT");
  });

  it("a refresh that changes one emoji to another keeps the text exact", () => {
    const { container, rerender } = render(
      <CodeMirrorViewer contents={"mood: \u{1F600} ok"} editable onChange={() => {}} path={PATH} />,
    );
    rerender(<CodeMirrorViewer contents={"mood: \u{1F601} ok"} editable onChange={() => {}} path={PATH} />);
    expect(textOf(container)).toBe("mood: \u{1F601} ok");
    rerender(<CodeMirrorViewer contents={"mood: \u{1F601}\u{1F602} ok"} editable onChange={() => {}} path={PATH} />);
    expect(textOf(container)).toBe("mood: \u{1F601}\u{1F602} ok");
  });

  it("keeps the same editor view across a refresh (no remount)", () => {
    const { container, rerender } = render(
      <CodeMirrorViewer contents="version A" editable onChange={() => {}} path={PATH} />,
    );
    const before = viewOf(container);
    rerender(<CodeMirrorViewer contents="version B" editable onChange={() => {}} path={PATH} />);
    expect(viewOf(container)).toBe(before);
  });

  it("ordinary undo still works when there is no refresh", () => {
    const onChange = vi.fn();
    const { container } = render(
      <CodeMirrorViewer contents="version A" editable onChange={onChange} path={PATH} />,
    );
    typeAtEnd(container, "?");
    pressUndo(container);
    expect(textOf(container)).toBe("version A");
    expect(onChange).toHaveBeenLastCalledWith("version A");
  });
});
