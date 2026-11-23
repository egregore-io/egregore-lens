// src/ui/features/editor/CodeMirrorViewer.compat.test.tsx
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import CodeMirrorViewer from "./CodeMirrorViewer";

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () =>
    ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
});
afterEach(() => cleanup());
const viewOf = (container: HTMLElement) =>
  EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
const typeAtEnd = (view: EditorView, text: string) =>
  view.dispatch({ changes: { from: view.state.doc.length, insert: text }, userEvent: "input.type" });

describe("CodeMirrorViewer compatibility (behaviour pinned at b380931a)", () => {
  it("reports a 1-based line and a 1-based UTF-16 column, which is NOT the C39 convention", () => {
    const onCursorChange = vi.fn();
    const { container } = render(
      <CodeMirrorViewer contents={"ab\ncdef"} onCursorChange={onCursorChange} path="/w/a.ts" />,
    );
    act(() => viewOf(container).dispatch({ selection: EditorSelection.cursor(5) }));
    expect(onCursorChange).toHaveBeenLastCalledWith({ line: 2, column: 3 });
  });

  it("emits the whole text on every user change in editable mode", () => {
    const onChange = vi.fn();
    const { container } = render(
      <CodeMirrorViewer contents="abc" editable onChange={onChange} path="/w/a.ts" />,
    );
    act(() => typeAtEnd(viewOf(container), "d"));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith("abcd");
  });

  it("never emits for an external text change and shows the new text", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents="one" editable onChange={onChange} path="/w/a.ts" />,
    );
    rerender(<CodeMirrorViewer contents="two" editable onChange={onChange} path="/w/a.ts" />);
    expect(viewOf(container).state.doc.toString()).toBe("two");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("calls onSave with the current text on Mod-s anywhere inside the host", () => {
    const onSave = vi.fn();
    const { container } = render(
      <CodeMirrorViewer contents="abc" editable onSave={onSave} path="/w/a.ts" />,
    );
    act(() => typeAtEnd(viewOf(container), "!"));
    fireEvent.keyDown(container.querySelector(".cm-content")!, { key: "s", ctrlKey: true });
    expect(onSave).toHaveBeenCalledWith("abc!");
  });

  it("is read-only and labelled 'View' by default, 'Edit' when editable, without rebuilding the view", () => {
    const { container, rerender } = render(<CodeMirrorViewer contents="x" path="/w/a.ts" />);
    const first = viewOf(container);
    expect(first.state.readOnly).toBe(true);
    expect(container.querySelector(".cm-content")?.getAttribute("aria-label")).toBe("View /w/a.ts");
    rerender(<CodeMirrorViewer contents="x" editable path="/w/a.ts" />);
    expect(viewOf(container)).toBe(first);
    expect(viewOf(container).state.readOnly).toBe(false);
    expect(container.querySelector(".cm-content")?.getAttribute("aria-label")).toBe("Edit /w/a.ts");
  });

  it("starts a fresh history when the path changes (EXP-1: undo never crosses files)", () => {
    const { container, rerender } = render(
      <CodeMirrorViewer contents="aaa" editable onChange={() => {}} path="/w/a.ts" />,
    );
    const first = viewOf(container);
    act(() => typeAtEnd(first, "1"));
    rerender(<CodeMirrorViewer contents="bbb" editable onChange={() => {}} path="/w/b.ts" />);
    const second = viewOf(container);
    expect(second).not.toBe(first);
    expect(undo(second)).toBe(false);
    expect(second.state.doc.toString()).toBe("bbb");
  });
});
