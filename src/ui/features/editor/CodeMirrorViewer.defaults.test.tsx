// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { EditorView } from "@codemirror/view";
import CodeMirrorViewer from "./CodeMirrorViewer";

// No mocks: the real product defaults.
beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () =>
    ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
});
afterEach(() => cleanup());

describe("CodeMirrorViewer product defaults: the menu is on, Find is off", () => {
  it("a right-click opens Lens's editor menu, without a Find item", () => {
    const { container } = render(<CodeMirrorViewer contents="cat dog" editable onChange={() => {}} path="/w/a.md" />);
    act(() => {
      fireEvent.contextMenu(container.querySelector(".cm-content")!, { clientX: 5, clientY: 5, button: 2 });
    });
    expect(screen.getByRole("menuitem", { name: "Copy" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Select all" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Find" })).toBeNull();
  });

  it("Find's keys are not intercepted: Ctrl+F opens nothing and is not prevented", () => {
    const { container } = render(<CodeMirrorViewer contents="cat dog" editable onChange={() => {}} path="/w/a.md" />);
    let notPrevented = false;
    act(() => {
      notPrevented = fireEvent.keyDown(container.querySelector(".cm-content")!, { key: "f", code: "KeyF", ctrlKey: true });
    });
    expect(notPrevented).toBe(true);
    expect(container.querySelector(".cm-search")).toBeNull();
    expect(EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)).toBeTruthy();
  });
});
