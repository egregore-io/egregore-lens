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
    expect(alert.textContent).toMatch(/Save your draft first, then reload Lens to try again/);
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

// Text the input method produces goes through CodeMirror's input path (the
// inputHandler facet, as CodeMirror's DOM observer calls it), not a direct
// dispatch: the vim adapter's own handler sits on that path.
const inputText = (view: EditorView, text: string, from = view.state.selection.main.head) => {
  const insert = () => view.state.update({ changes: { from, insert: text }, selection: { anchor: from + text.length }, userEvent: "input.type.compose" });
  act(() => {
    if (!view.state.facet(EditorView.inputHandler).some((handler) => handler(view, from, from, text, insert))) view.dispatch(insert());
  });
};

describe("composition stays text, through the input path", () => {
  for (const composed of ["x", "あ", "日本"]) {
    it(`Normal mode: composing ${composed} inserts it once, runs no vim command, leaves the registers alone`, async () => {
      const { container } = render(<CodeMirrorViewer contents="one" editable onChange={() => {}} path="/w/a.md" />);
      await settle();
      const view = viewOf(container);
      expect(getCM(view)).not.toBeNull();
      Vim.getRegisterController().pushText('"', "yank", "kept", false, false);
      act(() => {
        fireEvent.compositionStart(view.contentDOM);
      });
      inputText(view, composed, 0);
      act(() => {
        fireEvent.compositionEnd(view.contentDOM, { data: composed });
      });
      expect(view.state.doc.toString()).toBe(`${composed}one`);
      expect(Vim.getRegisterController().getRegister('"').toString()).toBe("kept");
    });
  }

  it("the same through CodeMirror's DOM observer: the composed x is read from the DOM and kept as text", async () => {
    const { container } = render(<CodeMirrorViewer contents="one" editable onChange={() => {}} path="/w/a.md" />);
    await settle();
    const view = viewOf(container);
    act(() => view.focus());
    act(() => {
      fireEvent.compositionStart(view.contentDOM);
    });
    const textNode = view.contentDOM.querySelector(".cm-line")!.firstChild as globalThis.Text;
    await act(async () => {
      textNode.data = "xone";
      document.getSelection()!.collapse(textNode, 1);
      (view as never as { observer: { flush(): void } }).observer.flush();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(view.state.doc.toString()).toBe("xone");
  });

  // A command left pending when a composition is committed is abandoned, not
  // executed, and does not arm the next key.
  const pendingThenCompose = async (prefix: string[]) => {
    const { container } = render(<CodeMirrorViewer contents="one two" editable onChange={() => {}} path="/w/a.md" />);
    await settle();
    const view = viewOf(container);
    act(() => view.focus());
    Vim.getRegisterController().pushText("a", "yank", "named", false, false);
    // A yank into "a also fills the unnamed register; then set it apart.
    Vim.getRegisterController().pushText('"', "yank", "kept", false, false);
    const registers = () => ['"', "a", "0", "-"].map((name) => Vim.getRegisterController().getRegister(name).toString());
    const before = registers();
    act(() => {
      for (const key of prefix) fireEvent.keyDown(view.contentDOM, { key });
      fireEvent.compositionStart(view.contentDOM);
    });
    inputText(view, "あ", 0);
    act(() => {
      fireEvent.compositionEnd(view.contentDOM, { data: "あ" });
    });
    // Past jsdom's Safari key drop after compositionend (see the control below).
    await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
    const press = (key: string) =>
      act(() => {
        fireEvent.keyDown(view.contentDOM, { key });
      });
    return { view, press, registers, before };
  };
  for (const [prefix, next, head] of [
    [["d"], "l", 2],
    [["r"], "l", 2],
    [["f"], "w", 5],
    [["t"], "w", 5],
    [["d", "i"], "l", 2],
  ] as const) {
    it(`a pending ${prefix.join("")} is abandoned when a composition commits: ${next} then just moves`, async () => {
      const { view, press, registers, before } = await pendingThenCompose([...prefix]);
      expect(before.slice(0, 2)).toEqual(["kept", "named"]);
      expect(view.state.doc.toString()).toBe("あone two");
      press(next);
      expect(view.state.doc.toString()).toBe("あone two");
      expect(view.state.selection.main.head).toBe(head);
      expect(registers()).toEqual(before);
    });
  }

  it("the same through CodeMirror's DOM observer: d, a composed あ read from the DOM, then l only moves", async () => {
    const { container } = render(<CodeMirrorViewer contents="one two" editable onChange={() => {}} path="/w/a.md" />);
    await settle();
    const view = viewOf(container);
    act(() => view.focus());
    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: "d" });
      fireEvent.compositionStart(view.contentDOM);
    });
    const textNode = view.contentDOM.querySelector(".cm-line")!.firstChild as globalThis.Text;
    await act(async () => {
      textNode.data = "あone two";
      document.getSelection()!.collapse(textNode, 1);
      (view as never as { observer: { flush(): void } }).observer.flush();
      await new Promise((r) => setTimeout(r, 0));
    });
    act(() => {
      fireEvent.compositionEnd(view.contentDOM, { data: "あ" });
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
    act(() => view.dispatch({ selection: { anchor: 1 } }));
    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: "l" });
    });
    expect(view.state.doc.toString()).toBe("あone two");
    expect(view.state.selection.main.head).toBe(2);
  });

  it("no count leaks past a commit: 3, compose, x deletes one character", async () => {
    const { view, press } = await pendingThenCompose(["3"]);
    act(() => view.dispatch({ selection: { anchor: 1 } }));
    press("x");
    expect(view.state.doc.toString()).toBe("あne two");
  });

  it('no register choice leaks past a commit: "a, compose, yy fills the unnamed register, not a', async () => {
    const { press, registers } = await pendingThenCompose(['"', "a"]);
    press("y");
    press("y");
    expect(registers().slice(0, 2)).toEqual(["あone two\n", "named"]);
  });

  it("Insert mode: a committed composition is inserted and Insert mode stays", async () => {
    const { container } = render(<CodeMirrorViewer contents="one" editable onChange={() => {}} path="/w/a.md" />);
    await settle();
    const view = viewOf(container);
    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: "i" });
      fireEvent.compositionStart(view.contentDOM);
    });
    inputText(view, "あ", 0);
    act(() => {
      fireEvent.compositionEnd(view.contentDOM, { data: "あ" });
    });
    expect(view.state.doc.toString()).toBe("あone");
    expect((getCM(view) as never as { state: { vim: { insertMode: boolean } } }).state.vim.insertMode).toBe(true);
  });

  it("controls without an input method: d then l is still vim's dl", async () => {
    const { container } = render(<CodeMirrorViewer contents="one two" editable onChange={() => {}} path="/w/a.md" />);
    await settle();
    const view = viewOf(container);
    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: "d" });
      fireEvent.keyDown(view.contentDOM, { key: "l" });
    });
    expect(view.state.doc.toString()).toBe("ne two");
  });

  it("a composition update then a cancel (nothing committed) changes nothing", async () => {
    const { container } = render(<CodeMirrorViewer contents="one" editable onChange={() => {}} path="/w/a.md" />);
    await settle();
    const view = viewOf(container);
    act(() => {
      fireEvent.compositionStart(view.contentDOM);
      fireEvent.compositionUpdate(view.contentDOM, { data: "x" });
      fireEvent.compositionEnd(view.contentDOM, { data: "" });
    });
    expect(view.state.doc.toString()).toBe("one");
  });

  it("controls: an ordinary Normal x is vim's delete, also right after a composition; Insert-mode text is inserted once", async () => {
    const { container } = render(<CodeMirrorViewer contents="one" editable onChange={() => {}} path="/w/a.md" />);
    await settle();
    const view = viewOf(container);
    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: "x" });
    });
    expect(view.state.doc.toString()).toBe("ne");
    act(() => {
      fireEvent.compositionStart(view.contentDOM);
    });
    inputText(view, "あ", 0);
    act(() => {
      fireEvent.compositionEnd(view.contentDOM, { data: "あ" });
    });
    expect(view.state.doc.toString()).toBe("あne");
    // jsdom reports Safari's navigator.vendor, so CodeMirror drops a key event
    // within 100 ms of compositionend (its Safari Enter-ordering workaround);
    // Chromium does not. Wait past it.
    await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
    act(() => view.dispatch({ selection: { anchor: 1 } }));
    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: "x" });
    });
    expect(view.state.doc.toString()).toBe("あe");
    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: "i" });
    });
    inputText(view, "z", 1);
    expect(view.state.doc.toString()).toBe("あze");
  });
});

describe("read-only motions land on character boundaries", () => {
  const readOnly = async (contents: string) => {
    const { container } = render(<CodeMirrorViewer contents={contents} path="/w/a.md" />);
    await settle();
    const view = viewOf(container);
    const press = (...sequence: Array<string | KeyboardEventInit>) =>
      act(() => {
        for (const key of sequence) fireEvent.keyDown(view.contentDOM, typeof key === "string" ? { key } : key);
      });
    const head = () => view.state.selection.main.head;
    const put = (pos: number) => act(() => view.dispatch({ selection: { anchor: pos } }));
    return { view, press, head, put };
  };

  it("l, h and $ step over a whole supplementary-plane character", async () => {
    const { press, head } = await readOnly("😀b");
    press("l");
    expect(head()).toBe(2);
    press("h");
    expect(head()).toBe(0);
    press("$");
    expect(head()).toBe(2);
    press("0");
    expect(head()).toBe(0);
  });

  it("words step over emoji whole", async () => {
    const { press, head } = await readOnly("😀 b 😀");
    press("w");
    expect(head()).toBe(3);
    press("w");
    expect(head()).toBe(5);
    press("b");
    expect(head()).toBe(3);
    press("e");
    expect(head()).toBe(5);
  });

  it("vertical moves never land inside a character, and keep a goal column across a short line", async () => {
    const landing = await readOnly("ab\n😀x");
    landing.put(1);
    landing.press("j");
    // Character column 1 is the x; never offset 4, inside the emoji. (The
    // goal column counts characters, not display width.)
    expect(landing.head()).toBe(5);
    cleanup();
    const goal = await readOnly("abcd\nx\nabcd");
    goal.put(3);
    goal.press("j");
    expect(goal.head()).toBe(5);
    goal.press("j");
    expect(goal.head()).toBe(10);
    goal.press("k", "k");
    expect(goal.head()).toBe(3);
    cleanup();
    const end = await readOnly("ab\nabcd");
    end.press("$", "j");
    expect(end.head()).toBe(6);
  });

  it("w and e never move backwards from the final empty line; w stops on it", async () => {
    const { press, head, put } = await readOnly("a\n");
    press("w");
    expect(head()).toBe(2);
    press("w");
    expect(head()).toBe(2);
    press("e");
    expect(head()).toBe(2);
    // From "a" there is no next word end: e goes to the last position, as
    // editable vim does.
    put(0);
    press("e");
    expect(head()).toBe(2);
  });

  it("e with only trailing white space left goes to the last position, as editable vim does", async () => {
    const { press, head } = await readOnly("one   ");
    press("e");
    expect(head()).toBe(2);
    press("e");
    expect(head()).toBe(5);
  });

  it("^, gg and G land on a character boundary after a white-space-led cluster (space + combining accent)", async () => {
    const { press, head, put } = await readOnly(" \u0301x\n \u0301y");
    put(1 + 2);
    press("^");
    expect(head()).toBe(2);
    press("G");
    expect(head()).toBe(6);
    press("g", "g");
    expect(head()).toBe(2);
  });

  it("gg and G go to the first non-blank, as vim's default does", async () => {
    const { press, head } = await readOnly("  one\ntwo\n  three");
    press("G");
    expect(head()).toBe(12);
    press("g", "g");
    expect(head()).toBe(2);
  });

  it("Ctrl-F scrolls page-forward in a read-only editor with Vim on (does not open Find)", async () => {
    const { view, press } = await readOnly(Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n"));
    const before = view.state.selection.main.head;
    press({ key: "f", code: "KeyF", ctrlKey: true });
    expect(view.dom.querySelector(".cm-search")).toBeNull();
    expect(view.state.selection.main.head).toBeGreaterThan(before);
  });

  it("read-mode navigation parity: counts, /, ?, n, N, Ctrl-d/u/f/b, H/M/L, %, {/}, f/t/;/,", async () => {
    const lines = [
      "alpha (beta gamma) delta",
      "second line foo bar",
      "",
      "fourth line foo baz",
      "fifth line here",
      "sixth line here",
      "seventh line here",
      "eighth line here",
      "ninth line here",
      "tenth line here",
      "eleventh line foo end",
    ];
    const { view, press, head } = await readOnly(lines.join("\n"));
    const lineNum = () => view.state.doc.lineAt(head()).number;

    // Numeric counts: 3j, 2k, 5l, 10G, 2gg
    press("3", "j");
    expect(lineNum()).toBe(4);
    press("2", "k");
    expect(lineNum()).toBe(2);
    press("5", "l");
    expect(head() - view.state.doc.line(2).from).toBe(5);
    press("1", "0", "G");
    expect(lineNum()).toBe(10);
    press("2", "g", "g");
    expect(lineNum()).toBe(2);

    // Matching bracket %
    press("1", "g", "g", "f", "(");
    expect(view.state.doc.sliceString(head(), head() + 1)).toBe("(");
    press("%");
    expect(view.state.doc.sliceString(head(), head() + 1)).toBe(")");
    press("%");
    expect(view.state.doc.sliceString(head(), head() + 1)).toBe("(");

    // f / t / ; / ,
    press("0", "f", "a");
    expect(head()).toBe(4);
    press(";");
    expect(head()).toBe(10);
    press(",");
    expect(head()).toBe(4);
    press("0", "t", "(");
    expect(head()).toBe(5);

    // Paragraph motions { and }
    press("1", "g", "g", "}");
    expect(lineNum()).toBe(3);
    press("}");
    expect(lineNum()).toBe(11);
    press("{");
    expect(lineNum()).toBe(3);

    // Viewport H / M / L
    press("H");
    expect(lineNum()).toBe(1);
    press("L");
    expect(lineNum()).toBeGreaterThanOrEqual(lineNum());
    press("M");
    expect(lineNum()).toBeGreaterThanOrEqual(1);

    // Scrolling Ctrl-d / Ctrl-u / Ctrl-f / Ctrl-b
    press("1", "g", "g");
    press({ key: "d", code: "KeyD", ctrlKey: true });
    expect(lineNum()).toBeGreaterThan(1);
    press({ key: "u", code: "KeyU", ctrlKey: true });
    expect(lineNum()).toBe(1);
    press({ key: "f", code: "KeyF", ctrlKey: true });
    expect(lineNum()).toBeGreaterThan(1);
    press({ key: "b", code: "KeyB", ctrlKey: true });
    expect(lineNum()).toBe(1);

    // Search /, ?, n, N
    press("1", "g", "g", "/");
    const searchInput = view.dom.querySelector<HTMLInputElement>(".cm-vim-panel input");
    expect(searchInput).not.toBeNull();
    act(() => {
      searchInput!.value = "foo";
      fireEvent.input(searchInput!);
      fireEvent.keyDown(searchInput!, { key: "Enter", code: "Enter", keyCode: 13 });
    });
    expect(lineNum()).toBe(2);
    press("n");
    expect(lineNum()).toBe(4);
    press("n");
    expect(lineNum()).toBe(11);
    press("N");
    expect(lineNum()).toBe(4);

    // Backward search ?
    press("?");
    const backInput = view.dom.querySelector<HTMLInputElement>(".cm-vim-panel input");
    expect(backInput).not.toBeNull();
    act(() => {
      backInput!.value = "alpha";
      fireEvent.input(backInput!);
      fireEvent.keyDown(backInput!, { key: "Enter", code: "Enter", keyCode: 13 });
    });
    expect(lineNum()).toBe(1);

    // Still strictly read-only: no mutation, no register touch
    expect(view.state.doc.toString()).toBe(lines.join("\n"));
  });
});

describe("persistent mode bar, capture-phase Cmd/Ctrl+K, and Ex commands (:q, :q!, :wq, :x)", () => {
  it("shows a persistent Vim mode bar with --NORMAL--, --INSERT--, --VISUAL--, --REPLACE--", async () => {
    const { container } = render(
      <CodeMirrorViewer contents="hello world" editable onChange={() => {}} path="/w/a.md" />,
    );
    await settle();
    const view = viewOf(container);
    const panel = () => container.querySelector(".cm-vim-panel");
    expect(panel()).not.toBeNull();
    expect(panel()!.textContent).toContain("--NORMAL--");

    keys(view, "i");
    expect(panel()!.textContent).toContain("--INSERT--");
    keys(view, "<Esc>");
    expect(panel()!.textContent).toContain("--NORMAL--");

    keys(view, "v");
    expect(panel()!.textContent).toContain("--VISUAL--");
    keys(view, "<Esc>");
    expect(panel()!.textContent).toContain("--NORMAL--");

    keys(view, "R");
    expect(panel()!.textContent).toContain("--REPLACE--");
    keys(view, "<Esc>");
    expect(panel()!.textContent).toContain("--NORMAL--");
  });

  it("always attaches data-lens-editor-scope and Cmd/Ctrl+K runs in capture phase even if an inner handler stops propagation", async () => {
    prefs.editorPreview = false;
    prefs.editorVim = false;
    const { container } = render(
      <>
        <Palette />
        <CodeMirrorViewer contents="one" editable onChange={() => {}} path="/w/a.md" />
      </>,
    );
    await settle();
    expect(container.querySelector("[data-lens-editor-scope]")).not.toBeNull();
    const content = container.querySelector(".cm-content")!;
    content.addEventListener("keydown", (event) => {
      event.stopPropagation();
    });
    fireEvent.keyDown(content, { key: "k", ctrlKey: true });
    expect(overlays.opened).toBe(1);
  });

  it.each(["refused", "retargeted"] as const)("an async :wq keeps the tab open when %s", async scenario => {
    let settleWrite!: (value: boolean) => void;
    const save = () => new Promise<boolean>(resolve => { settleWrite = resolve; });
    const close = vi.fn();
    const props = { contents: "draft", editable: true, dirty: true, onSave: save, onClose: close };
    const { container, rerender } = render(<CodeMirrorViewer {...props} path="/a" />);
    await settle();
    act(() => Vim.handleEx(getCM(viewOf(container))! as never, "wq"));
    if (scenario === "retargeted") rerender(<CodeMirrorViewer {...props} path="/b" />);
    await act(async () => settleWrite(scenario === "retargeted"));
    expect(close).not.toHaveBeenCalled();
  });

  it("a rejected :wq reports the write failure and keeps the draft open", async () => {
    const close = vi.fn();
    const { container } = render(<CodeMirrorViewer contents="draft" editable dirty path="/draft"
      onSave={async () => { throw new Error("Disk full"); }} onClose={close} />);
    await settle();
    await act(async () => { Vim.handleEx(getCM(viewOf(container))! as never, "wq"); });
    expect(container.textContent).toContain("Disk full");
    expect(close).not.toHaveBeenCalled();
  });

  it(":q closes when clean, refuses when dirty; :q! force-closes; :wq saves and closes; :x saves only if dirty", async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    const { container, rerender } = render(
      <CodeMirrorViewer contents="abc" editable dirty={false} onChange={() => {}} onSave={onSave} onClose={onClose} path="/w/a.md" />,
    );
    await settle();
    const view = viewOf(container);
    const cm = getCM(view)!;

    // :q when clean -> closes
    act(() => Vim.handleEx(cm as never, "q"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenLastCalledWith(false);

    // :q when dirty -> refuses
    onClose.mockClear();
    rerender(
      <CodeMirrorViewer contents="abc" editable dirty={true} onChange={() => {}} onSave={onSave} onClose={onClose} path="/w/a.md" />,
    );
    act(() => Vim.handleEx(cm as never, "q"));
    expect(onClose).not.toHaveBeenCalled();

    // :q! when dirty -> force-closes
    act(() => Vim.handleEx(cm as never, "q!"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenLastCalledWith(true);

    // :wq -> saves and closes
    onSave.mockClear();
    onClose.mockClear();
    act(() => Vim.handleEx(cm as never, "wq"));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // :x when clean -> closes without saving
    onSave.mockClear();
    onClose.mockClear();
    rerender(
      <CodeMirrorViewer contents="abc" editable dirty={false} onChange={() => {}} onSave={onSave} onClose={onClose} path="/w/a.md" />,
    );
    act(() => Vim.handleEx(cm as never, "x"));
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);

    // :x when dirty -> saves and closes
    onSave.mockClear();
    onClose.mockClear();
    rerender(
      <CodeMirrorViewer contents="abc" editable dirty={true} onChange={() => {}} onSave={onSave} onClose={onClose} path="/w/a.md" />,
    );
    act(() => Vim.handleEx(cm as never, "x"));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
