import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undoDepth } from "@codemirror/commands";
import { Vim, getCM, vim } from "@replit/codemirror-vim";

const VENDOR = process.cwd() + "/vendor/codemirror-vim-core/";

// The installed core must be the built, patched artifact (provenance.json).
export function expectInstalledArtifact() {
  const provenance = JSON.parse(readFileSync(VENDOR + "provenance.json", "utf8"));
  const installed = createHash("sha256").update(readFileSync(process.cwd() + "/node_modules/@replit/codemirror-vim-core/vim.js")).digest("hex");
  expect(installed).toBe(provenance.output.vimJsSha256);
  expect(installed).not.toBe(provenance.upstream.vimJsSha256);
}

// Test-only clipboard spies; nothing global outside the tests is replaced.
export const clip = {
  writeText: vi.fn(async (_text: string) => {}),
  readText: vi.fn(async () => "CLIP"),
};

const views: EditorView[] = [];
export function editor(doc: string) {
  const view = new EditorView({ parent: document.body, state: EditorState.create({ doc, extensions: [vim(), history()] }) });
  views.push(view);
  return { view, cm: getCM(view)! };
}
export function keys(cm: unknown, ...sequence: string[]) {
  for (const key of sequence) Vim.handleKey(cm as never, key, "user");
}
export const text = (view: EditorView) => view.state.doc.toString();
export const reg = (name: string) => Vim.getRegisterController().getRegister(name)?.toString() ?? "";
export const undo = (view: EditorView) => undoDepth(view.state);
export const message = (view: EditorView) => view.dom.textContent ?? "";

export function setup() {
  beforeAll(() => {
    const rect = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () => rect;
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clip });
  });
  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    document.body.innerHTML = "";
    vi.clearAllTimers();
    vi.useRealTimers();
    Vim.mapclear();
    Vim.resetVimGlobalState_();
    clip.writeText.mockClear();
    clip.readText.mockClear();
    Reflect.deleteProperty(navigator, "clipboard");
  });
}
