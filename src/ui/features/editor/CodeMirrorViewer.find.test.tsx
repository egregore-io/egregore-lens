// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import CodeMirrorViewer from "./CodeMirrorViewer";

// Find is off by default until its default is decided; these tests cover it on.
vi.mock("./features/defaults", () => ({ editorMenuEnabled: true, editorFindEnabled: true }));

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () =>
    ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
});
afterEach(() => cleanup());

const PATH = "/w/notes.md";
const viewOf = (container: HTMLElement) =>
  EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
const editorContent = (container: HTMLElement) => container.querySelector(".cm-content")!;
const panel = (container: HTMLElement) => container.querySelector(".cm-search");
const field = (container: HTMLElement, name: string) =>
  container.querySelector<HTMLInputElement>(`.cm-search input[name=${name}]`);
const key = (target: Element, init: KeyboardEventInit) => {
  let notPrevented = true;
  act(() => {
    notPrevented = fireEvent.keyDown(target, init);
  });
  return notPrevented;
};
const openFind = (container: HTMLElement) => key(editorContent(container), { key: "f", code: "KeyF", ctrlKey: true });
const typeQuery = (input: HTMLInputElement, value: string) =>
  act(() => {
    input.value = value;
    fireEvent.keyUp(input, { key: "x" });
    fireEvent.change(input);
  });
const selected = (container: HTMLElement) => {
  const { from, to } = viewOf(container).state.selection.main;
  return [from, to];
};

describe("CodeMirrorViewer Find and Replace", () => {
  it("Ctrl+F opens Find; Enter, F3 and Ctrl+G step through the matches, Shift steps back", () => {
    const { container } = render(
      <CodeMirrorViewer contents={"cat dog cat dog cat"} editable onChange={() => {}} path={PATH} />,
    );
    expect(panel(container)).toBeNull();
    openFind(container);
    expect(panel(container)).not.toBeNull();

    const search = field(container, "search")!;
    typeQuery(search, "cat");
    key(search, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(selected(container)).toEqual([0, 3]);
    key(search, { key: "F3", code: "F3" });
    expect(selected(container)).toEqual([8, 11]);
    key(search, { key: "g", code: "KeyG", ctrlKey: true });
    expect(selected(container)).toEqual([16, 19]);
    key(search, { key: "F3", code: "F3", shiftKey: true });
    expect(selected(container)).toEqual([8, 11]);
  });

  it("Replace all changes every match, sends the file's own text once, and one Undo restores it", () => {
    const onChange = vi.fn();
    const original = "one cat\r\ntwo cat\r\n";
    const { container } = render(
      <CodeMirrorViewer contents={original} editable onChange={onChange} path={PATH} />,
    );
    openFind(container);
    typeQuery(field(container, "search")!, "cat");
    typeQuery(field(container, "replace")!, "dog");
    act(() => {
      fireEvent.click(container.querySelector(".cm-search button[name=replaceAll]")!);
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith("one dog\r\ntwo dog\r\n");

    key(editorContent(container), { key: "z", code: "KeyZ", ctrlKey: true });
    expect(onChange).toHaveBeenLastCalledWith(original);
  });

  it("in a read-only file, Find opens without replace controls and changes nothing", () => {
    const { container } = render(<CodeMirrorViewer contents={"cat dog cat"} path={PATH} />);
    openFind(container);
    expect(panel(container)).not.toBeNull();
    expect(field(container, "replace")).toBeNull();
    expect(container.querySelector(".cm-search button[name=replaceAll]")).toBeNull();
    typeQuery(field(container, "search")!, "cat");
    key(field(container, "search")!, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(selected(container)).toEqual([0, 3]);
    expect(viewOf(container).state.doc.toString()).toBe("cat dog cat");
  });

  it("toggling Edit while Find is open updates Replace at once, both ways, keeping Find and its query", () => {
    const onChange = vi.fn();
    const original = "cat dog cat";
    const { container, rerender } = render(
      <CodeMirrorViewer contents={original} editable onChange={onChange} path={PATH} />,
    );
    const view = viewOf(container);
    openFind(container);
    typeQuery(field(container, "search")!, "cat");
    const staleReplaceAll = container.querySelector<HTMLButtonElement>(".cm-search button[name=replaceAll]")!;
    expect(staleReplaceAll).not.toBeNull();

    rerender(<CodeMirrorViewer contents={original} path={PATH} />);
    expect(panel(container)).not.toBeNull();
    expect(field(container, "search")!.value).toBe("cat");
    expect(field(container, "replace")).toBeNull();
    expect(container.querySelector(".cm-search button[name=replaceAll]")).toBeNull();
    // The execution-time guard still holds for a control kept from before.
    act(() => {
      staleReplaceAll.click();
    });
    expect(view.state.doc.toString()).toBe(original);

    rerender(<CodeMirrorViewer contents={original} editable onChange={onChange} path={PATH} />);
    expect(viewOf(container)).toBe(view);
    expect(field(container, "search")!.value).toBe("cat");
    expect(field(container, "replace")).not.toBeNull();
    typeQuery(field(container, "replace")!, "cow");
    act(() => {
      fireEvent.click(container.querySelector(".cm-search button[name=replaceAll]")!);
    });
    expect(onChange).toHaveBeenLastCalledWith("cow dog cow");
    key(editorContent(container), { key: "z", code: "KeyZ", ctrlKey: true });
    expect(onChange).toHaveBeenLastCalledWith(original);
  });

  for (const [how, fire] of [
    ["pasted (an input event only)", (input: HTMLInputElement) => fireEvent.input(input)],
    ["set with no event at all", () => {}],
  ] as const) {
    it(`a replacement ${how} is what Enter in Replace uses, with one Undo`, () => {
      const onChange = vi.fn();
      const { container } = render(
        <CodeMirrorViewer contents={"cat"} editable onChange={onChange} path={PATH} />,
      );
      act(() => viewOf(container).dispatch({ selection: { anchor: 0, head: 3 } }));
      openFind(container);
      typeQuery(field(container, "search")!, "cat");
      const replace = field(container, "replace")!;
      act(() => {
        replace.value = "dog";
        fire(replace);
      });
      key(replace, { key: "Enter", code: "Enter", keyCode: 13 });
      expect(viewOf(container).state.doc.toString()).toBe("dog");
      expect(onChange).toHaveBeenLastCalledWith("dog");
      key(editorContent(container), { key: "z", code: "KeyZ", ctrlKey: true });
      expect(onChange).toHaveBeenLastCalledWith("cat");
    });
  }

  it("when Edit turns off while Replace has focus, focus moves to the Find field, and Escape then closes Find", () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      const { container, rerender } = render(
        <CodeMirrorViewer contents={"cat"} editable onChange={() => {}} path={PATH} />,
      );
      openFind(container);
      act(() => field(container, "replace")!.focus());
      rerender(<CodeMirrorViewer contents={"cat"} path={PATH} />);
      const search = field(container, "search")!;
      expect(document.activeElement).toBe(search);
      key(search, { key: "Escape", code: "Escape" });
      expect(panel(container)).toBeNull();
    } finally {
      hasFocus.mockRestore();
    }
  });

  it("turning Edit off never takes focus from elsewhere, or while the window is inactive", () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const outside = document.createElement("button");
    document.body.append(outside);
    try {
      const { container, rerender } = render(
        <CodeMirrorViewer contents={"cat"} editable onChange={() => {}} path={PATH} />,
      );
      openFind(container);
      act(() => outside.focus());
      rerender(<CodeMirrorViewer contents={"cat"} path={PATH} />);
      expect(document.activeElement).toBe(outside);

      rerender(<CodeMirrorViewer contents={"cat"} editable onChange={() => {}} path={PATH} />);
      act(() => field(container, "replace")!.focus());
      hasFocus.mockReturnValue(false);
      rerender(<CodeMirrorViewer contents={"cat"} path={PATH} />);
      expect(document.activeElement).not.toBe(field(container, "search"));
    } finally {
      hasFocus.mockRestore();
      outside.remove();
    }
  });

  it("Escape closes Find and is consumed; with Find closed, Escape is left to the host", () => {
    const { container } = render(
      <CodeMirrorViewer contents={"cat dog"} editable onChange={() => {}} path={PATH} />,
    );
    openFind(container);
    const notPrevented = key(field(container, "search")!, { key: "Escape", code: "Escape" });
    expect(panel(container)).toBeNull();
    expect(notPrevented).toBe(false);

    expect(key(editorContent(container), { key: "Escape", code: "Escape" })).toBe(true);
  });

  it("binds only the Find keys: Ctrl+D does not select the next occurrence", () => {
    const { container } = render(
      <CodeMirrorViewer contents={"cat dog cat"} editable onChange={() => {}} path={PATH} />,
    );
    const view = viewOf(container);
    act(() => view.dispatch({ selection: { anchor: 0, head: 3 } }));
    key(editorContent(container), { key: "d", code: "KeyD", ctrlKey: true });
    expect(view.state.selection.ranges).toHaveLength(1);
    expect(selected(container)).toEqual([0, 3]);
  });

  it("an external refresh while Find is open keeps the panel and the same view", () => {
    const { container, rerender } = render(
      <CodeMirrorViewer contents={"cat dog"} editable onChange={() => {}} path={PATH} />,
    );
    const view = viewOf(container);
    openFind(container);
    rerender(<CodeMirrorViewer contents={"cat dog cat"} editable onChange={() => {}} path={PATH} />);
    expect(viewOf(container)).toBe(view);
    expect(panel(container)).not.toBeNull();
  });
});
