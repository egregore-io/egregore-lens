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

  it("turning vim off and on keeps the same view, text and history", async () => {
    const props = { editable: true, onChange: () => {}, path: "/w/a.md" } as const;
    const { container, rerender } = render(<CodeMirrorViewer contents="abc" {...props} />);
    await settle();
    const view = viewOf(container);
    keys(view, "x");
    const depth = undoDepth(view.state);
    prefs.editorVim = false;
    rerender(<CodeMirrorViewer contents="bc" {...props} />);
    await settle();
    expect(getCM(viewOf(container))).toBeNull();
    prefs.editorVim = true;
    rerender(<CodeMirrorViewer contents="bc" {...props} />);
    await settle();
    expect(viewOf(container)).toBe(view);
    expect(getCM(view)).not.toBeNull();
    expect(view.state.doc.toString()).toBe("bc");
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

  it("a failed load leaves ordinary editing usable, shows the reason here, and retries on request", async () => {
    loader.fail = new Error("chunk refused");
    const onChange = vi.fn();
    const { container } = render(<CodeMirrorViewer contents="abc" editable onChange={onChange} path="/w/a.md" />);
    await settle();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("chunk refused");
    const view = viewOf(container);
    expect(getCM(view)).toBeNull();
    act(() => view.dispatch({ changes: { from: 3, insert: "d" }, userEvent: "input.type" }));
    expect(onChange).toHaveBeenLastCalledWith("abcd");
    loader.fail = null;
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(getCM(view)).not.toBeNull();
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

  it("read-only means motions only", async () => {
    const { container } = render(<CodeMirrorViewer contents={"one\ntwo"} path="/w/a.md" />);
    await settle();
    const view = viewOf(container);
    keys(view, "l", "l");
    expect(view.state.selection.main.head).toBe(2);
    keys(view, "x", "d", "d", "p", "i");
    expect(view.state.doc.toString()).toBe("one\ntwo");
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

  it("no shortcut fires during IME composition", async () => {
    const onSave = vi.fn();
    const { container } = render(<CodeMirrorViewer contents="one" editable onChange={() => {}} onSave={onSave} path="/w/a.md" />);
    await settle();
    const view = viewOf(container);
    fireEvent.keyDown(container.querySelector(".cm-content")!, { key: "s", ctrlKey: true, isComposing: true });
    fireEvent.keyDown(container.querySelector(".cm-content")!, { key: "x", isComposing: true });
    expect(onSave).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("one");
  });
});
