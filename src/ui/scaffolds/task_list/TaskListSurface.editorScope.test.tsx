// @vitest-environment jsdom
// The task list's Add-task window Escape against a Lens editor (contract §6c
// R4): an Escape the editor consumed inside its preview scope does not also
// close the dialog; everything else is unchanged. Real task card and editor;
// only the scaffold store is stubbed.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

const scaffold = vi.hoisted(() => ({
  port: {
    getScaffold: () => ({ status: "ready", state: { tasks: [] } }),
    invoke: () => Promise.resolve(),
    scaffolds: [],
  },
}));
vi.mock("@/stores/ai/scaffolds", () => ({ useScaffoldPortForSurface: () => scaffold.port }));

import { Vim, getCM } from "@replit/codemirror-vim";
import CodeMirrorViewer from "@/ui/features/editor/CodeMirrorViewer";
import { TaskListCard } from "./TaskListSurface";

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () =>
    ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  Vim.resetVimGlobalState_();
});

async function mount(editorPreview: boolean, editorVim: boolean) {
  window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorPreview, editorVim }));
  const { container } = render(
    <>
      <TaskListCard />
      <button type="button">Outside</button>
      <CodeMirrorViewer contents="cat dog" editable onChange={() => {}} path="/w/a.md" />
    </>,
  );
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  act(() => {
    fireEvent.click(screen.getByText("Add task"));
  });
  expect(dialogOpen()).toBe(true);
  return EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
}
const dialogOpen = () => screen.queryByText("Task details") !== null;
const escape = (target: Element) =>
  act(() => {
    fireEvent.keyDown(target, { key: "Escape", code: "Escape" });
  });

describe("task list Escape and a Lens editor", () => {
  it("measured: real vim leaving Insert mode takes Escape and stops it; the dialog stays", async () => {
    const view = await mount(true, true);
    expect(getCM(view)).not.toBeNull();
    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: "i" });
    });
    escape(view.contentDOM);
    expect(dialogOpen()).toBe(true);
  });

  it("preview on: an Escape CodeMirror consumes (collapsing a selection) does not also close the dialog", async () => {
    const view = await mount(true, false);
    act(() => view.dispatch({ selection: { anchor: 0, head: 3 } }));
    escape(view.contentDOM);
    expect(view.state.selection.main.empty).toBe(true);
    expect(dialogOpen()).toBe(true);
  });

  it("preview on: an unconsumed Escape in the editor closes the dialog, as before", async () => {
    const view = await mount(true, false);
    escape(view.contentDOM);
    expect(dialogOpen()).toBe(false);
  });

  it("preview off: editor scope is always on, so a consumed Escape does not close the dialog", async () => {
    const view = await mount(false, false);
    expect(view.contentDOM.closest("[data-lens-editor-scope]")).not.toBeNull();
    act(() => view.dispatch({ selection: { anchor: 0, head: 3 } }));
    escape(view.contentDOM);
    expect(view.state.selection.main.empty).toBe(true);
    expect(dialogOpen()).toBe(true);
  });

  it("a non-editor target: unchanged, even consumed", async () => {
    await mount(true, false);
    const outside = screen.getByRole("button", { name: "Outside" });
    outside.addEventListener("keydown", (event) => event.preventDefault());
    escape(outside);
    expect(dialogOpen()).toBe(false);
  });
});
