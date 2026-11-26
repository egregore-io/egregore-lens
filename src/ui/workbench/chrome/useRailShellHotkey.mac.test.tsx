// @vitest-environment jsdom
// On macOS, CodeMirror's default keymap binds Ctrl-B (emacs-style) to move the
// cursor left: it consumes the key without stopping it, so the rail's
// Ctrl/Cmd-B listener saw it too. Measured here with the platform set to Mac
// before CodeMirror loads. The rail ignores editor-consumed keys in both
// preview states.
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.defineProperty(window.navigator, "platform", { value: "MacIntel", configurable: true });
});
const rail = vi.hoisted(() => ({
  steps: [] as string[],
  port: { state: { regions: { left: { mode: "open" } } }, restoreRegion() {}, closeRegion() {} },
  max: { setSlotOpen() {} },
}));
vi.mock("@/stores/workbench/layout", () => ({ useLayoutPort: () => rail.port, useLayoutMax: () => rail.max }));
vi.mock("@/stores/workbench/railShell", () => ({
  getRailShellState: () => ({ mode: "expanded" }),
  setRailShellMode: (mode: string) => {
    rail.steps.push(mode);
  },
}));

import { EditorView } from "@codemirror/view";
import CodeMirrorViewer from "@/ui/features/editor/CodeMirrorViewer";
import { useRailShellHotkey } from "./useRailShellHotkey";

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () =>
    ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
});
beforeEach(() => {
  rail.steps = [];
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

function Rail() {
  useRailShellHotkey();
  return null;
}
async function ctrlBAtTwo(editorPreview: boolean) {
  window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorPreview, editorVim: false }));
  const { container } = render(
    <>
      <Rail />
      <CodeMirrorViewer contents="abcd" editable onChange={() => {}} path="/w/a.md" />
    </>,
  );
  const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
  act(() => view.dispatch({ selection: { anchor: 2 } }));
  let notPrevented = true;
  act(() => {
    notPrevented = fireEvent.keyDown(view.contentDOM, { key: "b", code: "KeyB", ctrlKey: true });
  });
  return { view, notPrevented };
}

describe("macOS Ctrl-B: CodeMirror's cursor-left and the rail", () => {
  it("preview on: the editor moves the cursor; the rail does not also step", async () => {
    const { view, notPrevented } = await ctrlBAtTwo(true);
    expect(notPrevented).toBe(false);
    expect(view.state.selection.main.head).toBe(1);
    expect(rail.steps).toEqual([]);
  });

  it("preview off: the editor also owns its cursor-left shortcut", async () => {
    const { view, notPrevented } = await ctrlBAtTwo(false);
    expect(notPrevented).toBe(false);
    expect(view.state.selection.main.head).toBe(1);
    expect(rail.steps).toEqual([]);
  });
});
