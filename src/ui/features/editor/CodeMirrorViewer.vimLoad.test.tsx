// @vitest-environment jsdom
// A refused vim, through the editor's own loader and the dev guard's real
// refusal module:
// - in a tree with vim, the loader is pointed at __fixtures__/vimRefused.js,
//   byte-for-byte what the guard serves (vite/vimCoreGuard.ts refusalModule;
//   vendor/codemirror-vim-core/test/viteServe.test.ts checks they match),
//   which really runs and throws;
// - in a tree WITHOUT vim, nothing is pointed anywhere: vim.ts's own import
//   resolves to the refusal module (vitest.config.ts vimUnavailableFallback).
import { createRequire } from "node:module";
import path from "node:path";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

const installed = (() => {
  try {
    createRequire(path.join(process.cwd(), "package.json")).resolve("@replit/codemirror-vim");
    return true;
  } catch {
    return false;
  }
})();
const refused = vi.hoisted(() => ({ on: false }));
vi.mock("./vim", async (importOriginal) => {
  const original = await importOriginal<typeof import("./vim")>();
  return {
    ...original,
    loadVimModule: () => (refused.on ? import("./__fixtures__/vimRefused.js") : original.loadVimModule()),
  };
});
import CodeMirrorViewer from "./CodeMirrorViewer";

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () =>
    ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
});
beforeEach(() => {
  window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorPreview: true, editorVim: true }));
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  refused.on = false;
});

const viewOf = (root: HTMLElement) => EditorView.findFromDOM(root.querySelector(".cm-editor") as HTMLElement)!;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

async function refusedEditor(expected: RegExp) {
  const onChange = vi.fn();
  const { container } = render(<CodeMirrorViewer contents="draft" editable onChange={onChange} path="/w/a.md" />);
  await settle();
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(expected);
  // Save comes first; a shared install is never the user's to reinstall.
  expect(alert.textContent).toMatch(/Save your draft before anything else\..*restart the dev server.*reload Lens/);
  expect(alert.textContent).toMatch(/never reinstall an install other sessions share/);
  expect(alert.querySelector("button")).toBeNull();
  const view = viewOf(container);
  act(() => view.dispatch({ changes: { from: 5, insert: "!" }, userEvent: "input.type" }));
  expect(onChange).toHaveBeenLastCalledWith("draft!");
  expect(viewOf(container)).toBe(view);
}

describe("the live opt-out reaches a mounted editor", () => {
  it.runIf(installed)("turning Vim off takes effect in an open editor even when saving the preference fails", async () => {
    const { getCM } = await import("@replit/codemirror-vim");
    const { writeExperimentalSettings, DEFAULT_EXPERIMENTAL_SETTINGS } = await import(
      "@/stores/workbench/appChrome/experimentalSettings"
    );
    const { container } = render(<CodeMirrorViewer contents="abc" editable onChange={() => {}} path="/w/a.md" />);
    await vi.waitFor(() => expect(getCM(viewOf(container))).not.toBeNull());
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      act(() => writeExperimentalSettings({ ...DEFAULT_EXPERIMENTAL_SETTINGS, editorPreview: true, editorVim: false }));
      await settle();
      expect(getCM(viewOf(container))).toBeNull();
    } finally {
      setItem.mockRestore();
      writeExperimentalSettings(DEFAULT_EXPERIMENTAL_SETTINGS);
    }
  });
});

describe("a refused vim leaves the editor working and says how to recover", () => {
  it.runIf(installed)("the dev guard's refusal module, really run: reason, restart instructions, no Retry, draft kept", async () => {
    refused.on = true;
    await refusedEditor(/Vim keys are unavailable: vim core: node_modules has \.pnpm: not an npm install/);
  });

  it.runIf(!installed)("a tree without vim: vim.ts's own import gets the refusal module; the editor keeps working", async () => {
    await refusedEditor(/Vim keys are unavailable: @replit\/codemirror-vim is not installed in this tree/);
  });
});
