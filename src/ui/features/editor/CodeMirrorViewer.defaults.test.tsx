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

describe("CodeMirrorViewer product defaults: the menu and Find are on", () => {
  it("a right-click opens Lens's editor menu, including Find", () => {
    const { container } = render(<CodeMirrorViewer contents="cat dog" editable onChange={() => {}} path="/w/a.md" />);
    act(() => {
      fireEvent.contextMenu(container.querySelector(".cm-content")!, { clientX: 5, clientY: 5, button: 2 });
    });
    expect(screen.getByRole("menuitem", { name: "Copy" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Select all" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Find" })).toBeTruthy();
  });

  it("Ctrl+F opens the Find panel with replace controls when editable and without them when read-only", () => {
    const { container, rerender } = render(
      <CodeMirrorViewer contents="cat dog" editable onChange={() => {}} path="/w/a.md" />,
    );
    act(() => {
      fireEvent.keyDown(container.querySelector(".cm-content")!, { key: "f", code: "KeyF", ctrlKey: true });
    });
    expect(container.querySelector(".cm-search")).not.toBeNull();
    expect(container.querySelector('.cm-search input[name="replace"]')).not.toBeNull();

    rerender(<CodeMirrorViewer contents="cat dog" path="/w/a.md" />);
    expect(container.querySelector(".cm-search")).not.toBeNull();
    expect(container.querySelector('.cm-search input[name="replace"]')).toBeNull();

    act(() => {
      fireEvent.keyDown(container.querySelector('.cm-search input[name="search"]')!, { key: "Escape" });
    });
    expect(container.querySelector(".cm-search")).toBeNull();
    expect(EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)).toBeTruthy();
  });
});
