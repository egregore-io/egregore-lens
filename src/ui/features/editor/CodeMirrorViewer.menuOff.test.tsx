// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import CodeMirrorViewer from "./CodeMirrorViewer";

// The menu turned off (not the default): the native menu must stay untouched.
vi.mock("./features/defaults", () => ({ editorMenuEnabled: false, editorFindEnabled: false }));

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () =>
    ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
});
afterEach(() => cleanup());

describe("CodeMirrorViewer right-click with the editor menu turned off", () => {
  it("keeps the native menu: no editor menu, nothing prevented, no caret moved", () => {
    const onChange = vi.fn();
    const { container } = render(<CodeMirrorViewer contents="cat dog" editable onChange={onChange} path="/w/a.md" />);
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    const posAtCoords = vi.spyOn(view, "posAtCoords").mockReturnValue(5);
    act(() => view.dispatch({ selection: { anchor: 0, head: 3 } }));
    const dispatch = vi.spyOn(view, "dispatch");
    let notPrevented = false;
    act(() => {
      notPrevented = fireEvent.contextMenu(container.querySelector(".cm-content")!, { clientX: 5, clientY: 5, button: 2 });
    });
    expect(notPrevented).toBe(true);
    expect(screen.queryByRole("menuitem")).toBeNull();
    expect(posAtCoords).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect([view.state.selection.main.from, view.state.selection.main.to]).toEqual([0, 3]);
  });
});
