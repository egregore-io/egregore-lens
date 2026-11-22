// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { undoDepth } from "@codemirror/commands";

// Preferences: a controllable stand-in for the settings provider.
const prefs = vi.hoisted(() => ({ editorPreview: true, editorVim: true }));
vi.mock("@/stores/workbench/appChrome/experimentalSettings", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/stores/workbench/appChrome/experimentalSettings")>();
  return {
    ...original,
    readExperimentalSettings: () => ({ ...original.DEFAULT_EXPERIMENTAL_SETTINGS, ...prefs }),
  };
});
// Find on, so its chord can be compared with vim's.
vi.mock("./features/defaults", () => ({ editorMenuEnabled: true, editorFindEnabled: true }));
// The real loader, wrapped so a test can hold or fail a load.
const loader = vi.hoisted(() => ({ gate: null as null | Promise<void>, fail: null as null | Error, calls: 0 }));
vi.mock("./vim", async (importOriginal) => {
  const original = await importOriginal<typeof import("./vim")>();
  return {
    ...original,
    loadVimModule: async () => {
      loader.calls += 1;
      if (loader.gate) await loader.gate;
      if (loader.fail) throw loader.fail;
      return original.loadVimModule();
    },
  };
});
// The palette's real always-mounted hotkey (a window bubble listener).
const overlays = vi.hoisted(() => ({ opened: 0 }));
vi.mock("@/stores/workbench/overlays/overlayStore", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/stores/workbench/overlays/overlayStore")>();
  return { ...original, isOverlayKindOpen: () => false, openOverlay: () => { overlays.opened += 1; } };
});

import { Vim, getCM } from "@replit/codemirror-vim";
import CodeMirrorViewer from "./CodeMirrorViewer";
import { useCommandPaletteHotkey } from "@/ui/workbench/chrome/useCommandPaletteHotkey";

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () =>
    ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
});
beforeEach(() => {
  prefs.editorPreview = true;
  prefs.editorVim = true;
  loader.gate = null;
  loader.fail = null;
  loader.calls = 0;
  overlays.opened = 0;
});
afterEach(() => {
  cleanup();
  Vim.resetVimGlobalState_();
});

const viewOf = (root: HTMLElement) => EditorView.findFromDOM(root.querySelector(".cm-editor") as HTMLElement)!;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const keys = (view: EditorView, ...sequence: string[]) =>
  act(() => { for (const key of sequence) Vim.handleKey(getCM(view)! as never, key, "user"); });
const deferred = () => { let open = () => {}; loader.gate = new Promise<void>((r) => { open = r; }); return () => act(async () => { open(); await new Promise((r) => setTimeout(r, 0)); }); };
function Palette() { useCommandPaletteHotkey(); return null; }

describe("vim in the Lens editor: opt-in and lazy", () => {
  it("off by default: nothing is loaded, and ordinary editing and save work", async () => {
    prefs.editorPreview = false;
    prefs.editorVim = false;
    const onChange = vi.fn();
    const onSave = vi.fn();
    const { container } = render(<CodeMirrorViewer contents="one" editable onChange={onChange} onSave={onSave} path="/w/a.md" />);
    await settle();
    expect(loader.calls).toBe(0);
    const view = viewOf(container);
    expect(getCM(view)).toBeNull();
    act(() => view.dispatch({ changes: { from: 3, insert: "!" }, userEvent: "input.type" }));
    fireEvent.keyDown(container.querySelector(".cm-content")!, { key: "s", ctrlKey: true });
    expect(onSave).toHaveBeenCalledWith("one!");
  });

  it("opt-in loads vim once; vim edits reach onChange in the file's line endings, and u undoes", async () => {
    const onChange = vi.fn();
    const { container } = render(<CodeMirrorViewer contents={"a\r\nb\r\nc"} editable onChange={onChange} path="/w/a.md" />);
    await settle();
    expect(loader.calls).toBe(1);
    const view = viewOf(container);
    expect(getCM(view)).not.toBeNull();
    keys(view, "d", "d");
    expect(onChange).toHaveBeenLastCalledWith("b\r\nc");
    keys(view, "u");
    expect(onChange).toHaveBeenLastCalledWith("a\r\nb\r\nc");
  });

  it("turning vim off and on keeps the same view, text, selection and history", async () => {
    const props = { editable: true, onChange: () => {}, path: "/w/a.md" } as const;
    const { container, rerender } = render(<CodeMirrorViewer contents="abc" {...props} />);
    await settle();
    const view = viewOf(container);
    keys(view, "x", "l");
    const depth = undoDepth(view.state);
    expect(view.state.selection.main.head).toBe(1);
    prefs.editorVim = false;
    rerender(<CodeMirrorViewer contents="bc" {...props} />);
    await settle();
    expect(getCM(viewOf(container))).toBeNull();
    expect(view.state.selection.main.head).toBe(1);
    prefs.editorVim = true;
    rerender(<CodeMirrorViewer contents="bc" {...props} />);
    await settle();
    expect(viewOf(container)).toBe(view);
    expect(getCM(view)).not.toBeNull();
    expect(view.state.doc.toString()).toBe("bc");
    expect(view.state.selection.main.head).toBe(1);
    expect(undoDepth(view.state)).toBe(depth);
  });
});

describe("vim loading is fenced to the live editor and the latest request", () => {
  it("on then off before the load finishes: vim is not applied", async () => {
    const open = deferred();
    const props = { editable: true, onChange: () => {}, path: "/w/a.md" } as const;
    const { container, rerender } = render(<CodeMirrorViewer contents="abc" {...props} />);
    prefs.editorVim = false;
    rerender(<CodeMirrorViewer contents="abc" {...props} />);
    await open();
    expect(getCM(viewOf(container))).toBeNull();
  });

  it("on, off, on: only the latest request applies, once", async () => {
    const open = deferred();
    const props = { editable: true, onChange: () => {}, path: "/w/a.md" } as const;
    const { container, rerender } = render(<CodeMirrorViewer contents="abc" {...props} />);
    prefs.editorVim = false;
    rerender(<CodeMirrorViewer contents="abc" {...props} />);
    prefs.editorVim = true;
    rerender(<CodeMirrorViewer contents="abc" {...props} />);
    await open();
    expect(getCM(viewOf(container))).not.toBeNull();
    expect(loader.calls).toBe(2);
  });

  it("unmounting during a load leaves nothing behind", async () => {
    const open = deferred();
    const { unmount } = render(<CodeMirrorViewer contents="abc" editable onChange={() => {}} path="/w/a.md" />);
    unmount();
    await open();
    expect(document.querySelector(".cm-editor")).toBeNull();
  });

  it("a view replaced during a load (another language) gets vim from its own load only", async () => {
    const open = deferred();
    const { container, rerender } = render(<CodeMirrorViewer contents="abc" editable onChange={() => {}} path="/w/a.md" />);
    const first = viewOf(container);
    rerender(<CodeMirrorViewer contents="abc" editable onChange={() => {}} path="/w/a.py" />);
    const second = viewOf(container);
    expect(second).not.toBe(first);
    await open();
    expect(getCM(second)).not.toBeNull();
  });

  it("a failed load leaves ordinary editing usable and says here how to recover; no Retry, nothing reloads", async () => {
    loader.fail = new TypeError("Failed to fetch dynamically imported module: x.js");
    const onChange = vi.fn();
    const { container } = render(<CodeMirrorViewer contents="abc" editable onChange={onChange} path="/w/a.md" />);
    await settle();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Failed to fetch dynamically imported module: x.js");
    expect(alert.textContent).toMatch(/save your work, then reload Lens/);
    expect(alert.querySelector("button")).toBeNull();
    const view = viewOf(container);
    expect(getCM(view)).toBeNull();
    act(() => view.dispatch({ changes: { from: 3, insert: "d" }, userEvent: "input.type" }));
    expect(onChange).toHaveBeenLastCalledWith("abcd");
    // The same editor and draft: nothing reloaded or replaced it.
    expect(viewOf(container)).toBe(view);
  });

  it("a failure that arrives after vim was turned off is not shown", async () => {
    const open = deferred();
    loader.fail = new Error("late failure");
    const props = { editable: true, onChange: () => {}, path: "/w/a.md" } as const;
    const { rerender } = render(<CodeMirrorViewer contents="abc" {...props} />);
    prefs.editorVim = false;
    rerender(<CodeMirrorViewer contents="abc" {...props} />);
    await open();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("vim behaviour inside Lens", () => {
  it("two editors have their own modes and share registers", async () => {
    const a = render(<CodeMirrorViewer contents="alpha" editable onChange={() => {}} path="/w/a.md" />);
    const b = render(<CodeMirrorViewer contents="beta" editable onChange={() => {}} path="/w/b.md" />);
    await settle();
    const va = viewOf(a.container);
    const vb = viewOf(b.container);
    keys(va, "i");
    expect((getCM(va) as never as { state: { vim: { insertMode: boolean } } }).state.vim.insertMode).toBe(true);
    expect((getCM(vb) as never as { state: { vim: { insertMode: boolean } } }).state.vim.insertMode).toBe(false);
    keys(va, "<Esc>", "y", "y", '"', "a", "y", "y");
    keys(vb, "p");
    expect(vb.state.doc.toString()).toBe("beta\nalpha");
    keys(vb, "g", "g", '"', "a", "P");
    expect(vb.state.doc.toString()).toBe("alpha\nbeta\nalpha");
  });

  it(":w saves the requesting editor once through its own save path, and no other", async () => {
    const saveA = vi.fn();
    const saveB = vi.fn();
    const a = render(<CodeMirrorViewer contents="alpha" editable onChange={() => {}} onSave={saveA} path="/w/a.md" />);
    const b = render(<CodeMirrorViewer contents="beta" editable onChange={() => {}} onSave={saveB} path="/w/b.md" />);
    await settle();
    const vb = viewOf(b.container);
    keys(vb, "x");
    act(() => Vim.handleEx(getCM(vb)! as never, "w"));
    expect(saveB).toHaveBeenCalledTimes(1);
    expect(saveB).toHaveBeenCalledWith("eta");
    expect(saveA).not.toHaveBeenCalled();
    void a;
  });

  it("the system clipboard registers stay refused", async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText, readText: vi.fn() } });
    const { container } = render(<CodeMirrorViewer contents="one" editable onChange={() => {}} path="/w/a.md" />);
    await settle();
    keys(viewOf(container), '"', "+", "y", "y");
    expect(writeText).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Register "+ is not available');
  });
});

describe("read-only: motions only, with no vim command machinery", () => {
  const dom = (container: HTMLElement, ...sequence: Array<string | KeyboardEventInit>) => {
    const content = container.querySelector(".cm-content") as HTMLElement;
    for (const key of sequence) fireEvent.keyDown(content, typeof key === "string" ? { key } : key);
  };

  it("a read-only pane is keyboard-reachable and moves with vim motions; nothing edits, yanks, records or saves", async () => {
    const onSave = vi.fn();
    const { container } = render(<CodeMirrorViewer contents={"one two\nthree"} onSave={onSave} path="/w/a.md" />);
    await settle();
    const view = viewOf(container);
    expect(getCM(view)).toBeNull();
    const content = container.querySelector(".cm-content") as HTMLElement;
    expect(content.getAttribute("tabindex")).toBe("0");
    act(() => content.focus());
    expect(document.activeElement).toBe(content);
    dom(container, "l", "l");
    expect(view.state.selection.main.head).toBe(2);
    dom(container, "j");
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(2);
    Vim.getRegisterController().pushText("a", "yank", "ordinary", false, false);
    dom(container, "x", "d", "d", "p", '"', "a", "y", "y", "q", "a", "i", ":", "w", "Enter");
    expect(view.state.doc.toString()).toBe("one two\nthree");
    expect(Vim.getRegisterController().getRegister("a").toString()).toBe("ordinary");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("a read-only pane leaves an editable pane's registers alone", async () => {
    const editable = render(<CodeMirrorViewer contents="kept" editable onChange={() => {}} path="/w/b.md" />);
    const viewer = render(<CodeMirrorViewer contents="viewed" path="/w/a.md" />);
    await settle();
    keys(viewOf(editable.container), '"', "a", "y", "y");
    expect(Vim.getRegisterController().getRegister("a").toString()).toBe("kept\n");
    dom(viewer.container, '"', "a", "y", "y");
    expect(Vim.getRegisterController().getRegister("a").toString()).toBe("kept\n");
  });

  it("switching editable -> read-only -> editable swaps vim for motions and back", async () => {
    const props = { onChange: () => {}, path: "/w/a.md" } as const;
    const { container, rerender } = render(<CodeMirrorViewer contents="abc def" editable {...props} />);
    await settle();
    const view = viewOf(container);
    expect(getCM(view)).not.toBeNull();
    rerender(<CodeMirrorViewer contents="abc def" {...props} />);
    await settle();
    expect(getCM(view)).toBeNull();
    dom(container, "w");
    expect(view.state.selection.main.head).toBeGreaterThan(0);
    dom(container, "x");
    expect(view.state.doc.toString()).toBe("abc def");
    rerender(<CodeMirrorViewer contents="abc def" editable {...props} />);
    await settle();
    expect(getCM(view)).not.toBeNull();
  });

  it("external refreshes still reach a read-only pane", async () => {
    const { container, rerender } = render(<CodeMirrorViewer contents="old" path="/w/a.md" />);
    await settle();
    rerender(<CodeMirrorViewer contents="new text" path="/w/a.md" />);
    expect(viewOf(container).state.doc.toString()).toBe("new text");
  });
});

describe("vim and Lens's keys (real propagation)", () => {
  it("Ctrl+K opens the palette exactly once in Normal and Insert mode; Ctrl+S saves exactly once", async () => {
    const onSave = vi.fn();
    const { container } = render(<><Palette /><CodeMirrorViewer contents="one" editable onChange={() => {}} onSave={onSave} path="/w/a.md" /></>);
    await settle();
    const content = container.querySelector(".cm-content")!;
    fireEvent.keyDown(content, { key: "k", ctrlKey: true });
    expect(overlays.opened).toBe(1);
    keys(viewOf(container), "i");
    fireEvent.keyDown(content, { key: "k", ctrlKey: true });
    expect(overlays.opened).toBe(2);
    fireEvent.keyDown(content, { key: "s", ctrlKey: true });
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("Escape that vim uses (leaving Insert) is consumed; an unused Escape (Normal) reaches the host", async () => {
    const host = vi.fn();
    const onWindow = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) host(); };
    window.addEventListener("keydown", onWindow);
    try {
      const { container } = render(<CodeMirrorViewer contents="one" editable onChange={() => {}} path="/w/a.md" />);
      await settle();
      const content = container.querySelector(".cm-content")!;
      keys(viewOf(container), "i");
      fireEvent.keyDown(content, { key: "Escape" });
      expect(host).not.toHaveBeenCalled();
      fireEvent.keyDown(content, { key: "Escape" });
      expect(host).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", onWindow);
    }
  });

  it("vim comes before Find: Ctrl+F is vim page-forward in Normal mode; in Insert mode Find opens", async () => {
    const { container } = render(<CodeMirrorViewer contents={Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n")} editable onChange={() => {}} path="/w/a.md" />);
    await settle();
    const content = container.querySelector(".cm-content")!;
    fireEvent.keyDown(content, { key: "f", ctrlKey: true });
    expect(container.querySelector(".cm-search")).toBeNull();
    keys(viewOf(container), "i");
    fireEvent.keyDown(content, { key: "f", ctrlKey: true });
    expect(container.querySelector(".cm-search")).not.toBeNull();
  });

  it("IME: composing keys reach neither vim nor Lens's shortcuts, and are NOT canceled", async () => {
    const onSave = vi.fn();
    const onChange = vi.fn();
    const { container } = render(<><Palette /><CodeMirrorViewer contents="one" editable onChange={onChange} onSave={onSave} path="/w/a.md" /></>);
    await settle();
    const view = viewOf(container);
    const content = view.contentDOM;
    const press = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      act(() => { content.dispatchEvent(event); });
      return event;
    };
    expect(press({ key: "x", isComposing: true }).defaultPrevented).toBe(false);
    expect(view.state.doc.toString()).toBe("one");
    expect(press({ key: "s", ctrlKey: true, isComposing: true }).defaultPrevented).toBe(false);
    expect(onSave).not.toHaveBeenCalled();
    expect(press({ key: "k", ctrlKey: true, isComposing: true }).defaultPrevented).toBe(false);
    expect(overlays.opened).toBe(0);
    // Ordinary composed text arrives as editor input and is kept as text.
    act(() => view.dispatch({ changes: { from: 0, insert: "あ" }, userEvent: "input.type.compose" }));
    expect(onChange).toHaveBeenLastCalledWith("あone");
    // Positive controls, not composing: vim acts, save and palette fire once.
    press({ key: "x" });
    expect(view.state.doc.toString()).toBe("one");
    press({ key: "s", ctrlKey: true });
    expect(onSave).toHaveBeenCalledTimes(1);
    press({ key: "k", ctrlKey: true });
    expect(overlays.opened).toBe(1);
  });

});
