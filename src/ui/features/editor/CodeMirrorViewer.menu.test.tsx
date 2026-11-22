// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import CodeMirrorViewer from "./CodeMirrorViewer";

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/stores/toasts", () => ({ toast: toastMock }));
// The menu is on by default; Find is off until its default is decided, so
// these tests turn Find on to cover the menu's Find item.
vi.mock("./features/defaults", () => ({ editorMenuEnabled: true, editorFindEnabled: true }));

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () =>
    ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
});

let clipboardText = "";
const writeText = vi.fn(async (text: string) => {
  clipboardText = text;
});
const readText = vi.fn(async () => clipboardText);
beforeEach(() => {
  clipboardText = "";
  writeText.mockClear();
  readText.mockClear();
  toastMock.mockClear();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText, readText } });
});
afterEach(() => cleanup());

const PATH = "/w/notes.md";
const viewOf = (container: HTMLElement) =>
  EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
const textOf = (container: HTMLElement) => viewOf(container).state.doc.toString();
const select = (container: HTMLElement, anchor: number, head: number) =>
  act(() => viewOf(container).dispatch({ selection: { anchor, head } }));
// A pointer right-click (button 2) unless said otherwise. jsdom has no layout,
// so what posAtCoords returns there depends on the CodeMirror build (it throws
// in one, returns 0 in another). Unless a test sets it, the click lands on the
// selection's start, as a user right-clicking the selected text would.
const openMenu = (container: HTMLElement, init: MouseEventInit = {}) => {
  const view = viewOf(container);
  if (!vi.isMockFunction(view.posAtCoords)) {
    vi.spyOn(view, "posAtCoords").mockImplementation(() => view.state.selection.main.from);
  }
  act(() => {
    fireEvent.contextMenu(container.querySelector(".cm-content")!, { clientX: 5, clientY: 5, button: 2, ...init });
  });
};
const item = (name: string) => screen.getByRole("menuitem", { name });
const isDisabled = (element: HTMLElement) => element.hasAttribute("data-disabled");
const choose = async (name: string) => {
  await act(async () => {
    fireEvent.click(item(name));
  });
};
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
const pending = () => {
  let release: (value: string) => void = () => {};
  readText.mockImplementationOnce(() => new Promise<string>((resolve) => { release = resolve; }));
  return (value: string) => act(async () => release(value));
};

describe("CodeMirrorViewer right-click menu: currency", () => {
  it("a menu opened on A cannot paste into B after the viewer switches files", async () => {
    clipboardText = "!";
    const { container, rerender } = render(<CodeMirrorViewer contents="Alpha" path="/A" editable />);
    openMenu(container);
    rerender(<CodeMirrorViewer contents="Bravo" path="/B" editable />);
    if (screen.queryByRole("menuitem", { name: "Paste" })) await choose("Paste");
    expect(textOf(container)).toBe("Bravo");
  });

  it("a paste refuses a selection moved away and back while the clipboard was read", async () => {
    const release = pending();
    const { container } = render(<CodeMirrorViewer contents="cat" path={PATH} editable />);
    select(container, 0, 3);
    openMenu(container);
    await choose("Paste");
    select(container, 2, 2);
    select(container, 0, 3);
    await release("dog");
    expect(textOf(container)).toBe("cat");
  });

  it("a paste refuses if the text changed while the clipboard was read", async () => {
    const release = pending();
    const onChange = vi.fn();
    const { container } = render(<CodeMirrorViewer contents="cat" editable onChange={onChange} path={PATH} />);
    select(container, 3, 3);
    openMenu(container);
    await choose("Paste");
    act(() => viewOf(container).dispatch({ changes: { from: 0, insert: "a " }, userEvent: "input.type" }));
    await release("!");
    expect(textOf(container)).toBe("a cat");
  });

  it("a paste that is still current after the editor merely lost focus goes in, and focus is not taken back", async () => {
    const release = pending();
    const outside = document.createElement("button");
    document.body.append(outside);
    try {
      const onChange = vi.fn();
      const { container } = render(<CodeMirrorViewer contents="cat" editable onChange={onChange} path={PATH} />);
      select(container, 0, 3);
      openMenu(container);
      await choose("Paste");
      await settle();
      act(() => outside.focus());
      await release("dog");
      expect(onChange).toHaveBeenLastCalledWith("dog");
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it("nothing reaches an unmounted editor", async () => {
    const release = pending();
    const onChange = vi.fn();
    const { container, unmount } = render(<CodeMirrorViewer contents="cat" editable onChange={onChange} path={PATH} />);
    select(container, 0, 3);
    openMenu(container);
    await choose("Paste");
    unmount();
    await release("dog");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("an empty clipboard pastes nothing and keeps the selected text", async () => {
    const onChange = vi.fn();
    const { container } = render(<CodeMirrorViewer contents="cat" editable onChange={onChange} path={PATH} />);
    select(container, 0, 3);
    openMenu(container);
    await choose("Paste");
    expect(textOf(container)).toBe("cat");
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("CodeMirrorViewer right-click menu: scope and focus", () => {
  it("Find from the menu leaves focus in the Find query after the menu closes", async () => {
    const { container } = render(<CodeMirrorViewer contents="cat" path={PATH} editable />);
    openMenu(container);
    await choose("Find");
    await settle();
    expect(container.querySelector(".cm-search")).not.toBeNull();
    expect(document.activeElement).toBe(container.querySelector('input[name="search"]'));
  });

  it("right-clicking inside the Find panel keeps the native menu: no editor menu, nothing prevented", async () => {
    clipboardText = "dog";
    const { container } = render(<CodeMirrorViewer contents="cat" path={PATH} editable />);
    select(container, 0, 3);
    openMenu(container);
    await choose("Find");
    await settle();
    const input = container.querySelector('input[name="search"]')!;
    let notPrevented = true;
    act(() => {
      notPrevented = fireEvent.contextMenu(input, { clientX: 5, clientY: 5, button: 2 });
    });
    expect(notPrevented).toBe(true);
    expect(screen.queryByRole("menuitem", { name: "Paste" })).toBeNull();
    expect(textOf(container)).toBe("cat");
  });

  it("a pointer right-click outside the selection moves the caret to the pointer; inside keeps the selection", () => {
    const { container } = render(<CodeMirrorViewer contents="cat dog cat" editable onChange={() => {}} path={PATH} />);
    const view = viewOf(container);
    const posAtCoords = vi.spyOn(view, "posAtCoords");
    select(container, 0, 3);
    posAtCoords.mockReturnValue(2);
    openMenu(container);
    expect([view.state.selection.main.from, view.state.selection.main.to]).toEqual([0, 3]);
    act(() => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    });
    posAtCoords.mockReturnValue(9);
    openMenu(container);
    expect([view.state.selection.main.from, view.state.selection.main.to]).toEqual([9, 9]);
  });

  it("a keyboard-opened menu (no pointer button) keeps the caret and never reads coordinates", () => {
    const { container } = render(<CodeMirrorViewer contents="cat dog" editable onChange={() => {}} path={PATH} />);
    const view = viewOf(container);
    const posAtCoords = vi.spyOn(view, "posAtCoords").mockReturnValue(6);
    select(container, 0, 3);
    openMenu(container, { button: 0, clientX: 0, clientY: 0 });
    expect(posAtCoords).not.toHaveBeenCalled();
    expect([view.state.selection.main.from, view.state.selection.main.to]).toEqual([0, 3]);
    expect(isDisabled(item("Copy"))).toBe(false);
  });
});

describe("CodeMirrorViewer right-click menu: commands", () => {
  it("right-click in the editor opens Lens's menu with the editing commands", () => {
    const { container } = render(<CodeMirrorViewer contents={"cat dog"} editable onChange={() => {}} path={PATH} />);
    select(container, 0, 3);
    openMenu(container);
    for (const name of ["Cut", "Copy", "Paste", "Select all", "Find"]) {
      expect(isDisabled(item(name))).toBe(false);
    }
  });

  it("Copy puts the selection on the clipboard and changes nothing", async () => {
    const onChange = vi.fn();
    const { container } = render(<CodeMirrorViewer contents={"cat dog"} editable onChange={onChange} path={PATH} />);
    select(container, 4, 7);
    openMenu(container);
    await choose("Copy");
    expect(writeText).toHaveBeenCalledWith("dog");
    expect(onChange).not.toHaveBeenCalled();
  });

  for (const [kind, separator] of [["CRLF", "\r\n"], ["CR", "\r"]] as const) {
    it(`Copy and Cut of several ${kind} lines use the file's own line break`, async () => {
      const onChange = vi.fn();
      const original = ["a", "b", "c"].join(separator);
      const { container } = render(<CodeMirrorViewer contents={original} editable onChange={onChange} path={PATH} />);
      select(container, 0, 3);
      openMenu(container);
      await choose("Copy");
      expect(writeText).toHaveBeenLastCalledWith(["a", "b"].join(separator));
      await settle();
      openMenu(container);
      await choose("Cut");
      expect(writeText).toHaveBeenLastCalledWith(["a", "b"].join(separator));
      expect(onChange).toHaveBeenLastCalledWith(separator + "c");
    });
  }

  it("Cut copies, then removes the selection as one undoable change", async () => {
    const onChange = vi.fn();
    const { container } = render(<CodeMirrorViewer contents={"cat dog"} editable onChange={onChange} path={PATH} />);
    select(container, 3, 7);
    openMenu(container);
    await choose("Cut");
    expect(writeText).toHaveBeenCalledWith(" dog");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith("cat");
    act(() => {
      fireEvent.keyDown(container.querySelector(".cm-content")!, { key: "z", code: "KeyZ", ctrlKey: true });
    });
    expect(onChange).toHaveBeenLastCalledWith("cat dog");
  });

  it("a refused clipboard leaves the text alone and says which action failed", async () => {
    const onChange = vi.fn();
    const { container } = render(<CodeMirrorViewer contents={"cat dog"} editable onChange={onChange} path={PATH} />);
    select(container, 0, 3);
    writeText.mockRejectedValueOnce(new Error("denied"));
    openMenu(container);
    await choose("Cut");
    expect(onChange).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "error", message: expect.stringMatching(/^Couldn't cut/) }));
    await settle();
    writeText.mockRejectedValueOnce(new Error("denied"));
    openMenu(container);
    await choose("Copy");
    expect(toastMock).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "error", message: expect.stringMatching(/^Couldn't copy/) }));
    await settle();
    readText.mockRejectedValueOnce(new Error("denied"));
    openMenu(container);
    await choose("Paste");
    expect(toastMock).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "error", message: expect.stringMatching(/^Couldn't paste/) }));
    expect(textOf(container)).toBe("cat dog");
  });

  it("Paste inserts the clipboard at the selection, in the file's own line endings", async () => {
    clipboardText = "two\nthree";
    const onChange = vi.fn();
    const { container } = render(<CodeMirrorViewer contents={"one\r\nX"} editable onChange={onChange} path={PATH} />);
    select(container, 4, 5);
    openMenu(container);
    await choose("Paste");
    expect(readText).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith("one\r\ntwo\r\nthree");
  });

  it("in a read-only file, Cut and Paste are disabled; Copy and Select all still work", async () => {
    const { container } = render(<CodeMirrorViewer contents={"cat dog"} path={PATH} />);
    select(container, 0, 3);
    openMenu(container);
    expect(isDisabled(item("Cut"))).toBe(true);
    expect(isDisabled(item("Paste"))).toBe(true);
    expect(isDisabled(item("Copy"))).toBe(false);
    await choose("Select all");
    const { from, to } = viewOf(container).state.selection.main;
    expect([from, to]).toEqual([0, 7]);
    expect(textOf(container)).toBe("cat dog");
  });

  it("with nothing selected, Cut and Copy are disabled", () => {
    const { container } = render(<CodeMirrorViewer contents={"cat dog"} editable onChange={() => {}} path={PATH} />);
    select(container, 2, 2);
    openMenu(container);
    expect(isDisabled(item("Cut"))).toBe(true);
    expect(isDisabled(item("Copy"))).toBe(true);
    expect(isDisabled(item("Paste"))).toBe(false);
  });
});

describe("CodeMirrorViewer right-click menu: owner and live state", () => {
  for (const action of ["Cut", "Paste"]) {
    it(`no clipboard access after Edit turns off with the menu open: ${action}`, async () => {
      const view = render(<CodeMirrorViewer contents="cat" editable path={PATH} />);
      select(view.container, 0, 3);
      openMenu(view.container);
      view.rerender(<CodeMirrorViewer contents="cat" path={PATH} />);
      expect(isDisabled(item(action))).toBe(true);
      await choose(action);
      expect(action === "Cut" ? writeText.mock.calls.length : readText.mock.calls.length).toBe(0);
      expect(textOf(view.container)).toBe("cat");
    });
  }

  it("Select all keeps keyboard focus on the editor after the menu closes", async () => {
    const { container } = render(<CodeMirrorViewer contents="cat" editable path={PATH} />);
    viewOf(container).focus();
    openMenu(container);
    await choose("Select all");
    await settle();
    expect(viewOf(container).state.selection.main.to).toBe(3);
    expect(document.activeElement).toBe(viewOf(container).contentDOM);
  });

  it("Select all leaves focus alone when the user focused the Find query before the menu finished closing", async () => {
    const { container } = render(<CodeMirrorViewer contents="cat" editable path={PATH} />);
    act(() => {
      fireEvent.keyDown(container.querySelector(".cm-content")!, { key: "f", code: "KeyF", ctrlKey: true });
    });
    const query = container.querySelector<HTMLInputElement>('input[name="search"]')!;
    expect(query).not.toBeNull();
    openMenu(container);
    // The click closes the menu; its focus handoff runs on a later timer.
    // Focus the query before that timer, as a user would.
    act(() => {
      fireEvent.click(item("Select all"));
    });
    act(() => query.focus());
    await settle();
    expect(viewOf(container).state.selection.main.to).toBe(3);
    expect(document.activeElement).toBe(query);
  });

  it("a touch long-press on the Find field cannot open the editor menu or paste into the document", async () => {
    clipboardText = "dog";
    const { container } = render(<CodeMirrorViewer contents="cat" editable path={PATH} />);
    select(container, 0, 3);
    openMenu(container);
    await choose("Find");
    await settle();
    const findField = container.querySelector('input[name="search"]')!;
    act(() => {
      const down = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, clientX: 1, clientY: 1 });
      Object.defineProperty(down, "pointerType", { value: "touch" });
      findField.dispatchEvent(down);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 760));
    });
    expect(screen.queryByRole("menuitem", { name: "Paste" })).toBeNull();
    expect(textOf(container)).toBe("cat");
    expect(readText).not.toHaveBeenCalled();
  });

  it("a clipboard refusal that arrives after the editor closed shows nothing", async () => {
    let reject: (error: Error) => void = () => {};
    readText.mockImplementationOnce(() => new Promise<string>((_, no) => { reject = no; }));
    const view = render(<CodeMirrorViewer contents="cat" editable path={PATH} />);
    openMenu(view.container);
    await choose("Paste");
    view.unmount();
    await act(async () => reject(new Error("denied")));
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("a current refusal is still reported after the text changed (the owner is live)", async () => {
    let reject: (error: Error) => void = () => {};
    readText.mockImplementationOnce(() => new Promise<string>((_, no) => { reject = no; }));
    const { container } = render(<CodeMirrorViewer contents="cat" editable onChange={() => {}} path={PATH} />);
    openMenu(container);
    await choose("Paste");
    act(() => viewOf(container).dispatch({ changes: { from: 0, insert: "a " }, userEvent: "input.type" }));
    await act(async () => reject(new Error("denied")));
    expect(toastMock).toHaveBeenCalledTimes(1);
  });
});
