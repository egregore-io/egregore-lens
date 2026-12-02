// @vitest-environment jsdom
// The rail's Ctrl/Cmd-B against a Lens editor (contract §6c R4): a key the
// editor owns the chord anywhere inside its scope. Real editor and Vim;
// only the layout and rail stores are stubbed
// so a rail step can be counted.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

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

import { Vim, getCM } from "@replit/codemirror-vim";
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
  Vim.resetVimGlobalState_();
});

const prefs = (editorPreview: boolean, editorVim: boolean) =>
  window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorPreview, editorVim }));
function Rail() {
  useRailShellHotkey();
  return null;
}
async function mount(editable = true) {
  const { container } = render(
    <>
      <Rail />
      <button type="button">Outside</button>
      <CodeMirrorViewer contents={Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n")} editable={editable} onChange={() => {}} path="/w/a.md" />
    </>,
  );
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  return EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
}
const ctrlB = (target: Element) => {
  let notPrevented = true;
  act(() => {
    notPrevented = fireEvent.keyDown(target, { key: "b", code: "KeyB", ctrlKey: true });
  });
  return notPrevented;
};
// Stands for any editor binding that consumes a key without stopping it (as
// CodeMirror keymaps do).
const consumeCtrlB = (element: Element) =>
  element.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).ctrlKey && (event as KeyboardEvent).key === "b") event.preventDefault();
  });

describe("rail Ctrl-B and a Lens editor", () => {
  it("measured: real vim in Normal mode takes Ctrl-B (page back) and stops it, so the rail never sees it", async () => {
    prefs(true, true);
    const view = await mount();
    expect(getCM(view)).not.toBeNull();
    expect(ctrlB(view.contentDOM)).toBe(false);
    expect(rail.steps).toEqual([]);
  });

  it("preview on: an editor-consumed Ctrl-B inside the scope does not also step the rail", async () => {
    prefs(true, false);
    const view = await mount();
    consumeCtrlB(view.contentDOM);
    expect(ctrlB(view.contentDOM)).toBe(false);
    expect(rail.steps).toEqual([]);
  });

  it.each([true, false])("keeps Ctrl-B out of the rail with Vim off (editable=%s)", async (editable) => {
    prefs(false, false);
    const view = await mount(editable);
    act(() => view.focus());
    expect(document.activeElement).toBe(view.contentDOM);
    ctrlB(view.contentDOM);
    expect(rail.steps).toEqual([]);
    expect(document.activeElement).toBe(view.contentDOM);
  });

  it("preview off: editor scope is always on, so an editor-consumed Ctrl-B does not step the rail", async () => {
    prefs(false, false);
    const view = await mount();
    expect(view.contentDOM.closest("[data-lens-editor-scope]")).not.toBeNull();
    consumeCtrlB(view.contentDOM);
    expect(ctrlB(view.contentDOM)).toBe(false);
    expect(rail.steps).toEqual([]);
  });

  it("a non-editor target: unchanged, even consumed", async () => {
    prefs(true, true);
    await mount();
    const outside = screen.getByRole("button", { name: "Outside" });
    consumeCtrlB(outside);
    ctrlB(outside);
    expect(rail.steps).toEqual(["spine"]);
  });
});
