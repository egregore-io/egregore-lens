// @vitest-environment jsdom
// The vim parity checklist (contract v6 §8), through the real Lens editor and
// the real vim library, for every item jsdom can run. Items that need layout
// (H M L, scrolling), a desktop (IME), or a host change are recorded as open
// in .superpowers/sdd/2026-11-21-editor-step1-plan/a3-wiring-evidence-2.md.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, Transaction, type SelectionRange } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { openSearchPanel, searchPanelOpen } from "@codemirror/search";
import { Vim, getCM } from "@replit/codemirror-vim";
import CodeMirrorViewer from "./CodeMirrorViewer";

vi.mock("./features/defaults", () => ({ editorMenuEnabled: true, editorFindEnabled: true }));

type CM = NonNullable<ReturnType<typeof getCM>>;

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
  Vim.resetVimGlobalState_();
});

const viewOf = (root: HTMLElement) => EditorView.findFromDOM(root.querySelector(".cm-editor") as HTMLElement)!;
async function editor(doc: string, line = 0, ch = 0) {
  const onSave = vi.fn();
  const { container } = render(<CodeMirrorViewer contents={doc} editable onChange={() => {}} onSave={onSave} path="/w/p.md" />);
  await vi.waitFor(() => expect(getCM(viewOf(container))).not.toBeNull());
  const view = viewOf(container);
  // jsdom has no layout, and vim's j and k ask CodeMirror to move by visual
  // line. Stand-in: move one logical line, keeping the column. Wrapped lines
  // are a running-app check.
  vi.spyOn(view, "moveVertically").mockImplementation((range: SelectionRange, forward: boolean) => {
    const { doc } = view.state;
    const from = doc.lineAt(range.head);
    const number = Math.min(doc.lines, Math.max(1, from.number + (forward ? 1 : -1)));
    const to = doc.line(number);
    return EditorSelection.cursor(Math.min(to.to, to.from + (range.head - from.from)));
  });
  const cm = getCM(view)!;
  act(() => cm.setCursor(line, ch));
  return { view, cm, onSave };
}
// "d2w<Esc>" -> ["d", "2", "w", "<Esc>"]
const press = (cm: CM, keys: string) =>
  act(() => {
    for (const key of keys.match(/<[^>]+>|./g) ?? []) Vim.handleKey(cm as never, key, "user");
  });
// Typing in Insert mode arrives as editor input, not as vim keys.
const type = (view: EditorView, text: string) =>
  act(() => view.dispatch({ ...view.state.replaceSelection(text), userEvent: "input.type" }));
const at = (cm: CM) => {
  const { line, ch } = cm.getCursor();
  return [line, ch];
};
const text = (view: EditorView) => view.state.doc.toString();
const mode = (cm: CM) => (cm as never as { state: { vim: { insertMode: boolean; visualMode: boolean } } }).state.vim;

const LINE0 = "one two.three four";
const DOC = [LINE0, "five six", "", "seven (eight nine) ten", 'last "quoted text" end'].join("\n");

describe("read-only w b e land where editable vim does, on ASCII text", () => {
  const DOCS = ["one   ", "a\n", "one two.three  four\n\nfive", "  x y\n  z", "a.b c"];
  const walk = (press: (key: string) => void, head: () => number, key: string, times: number) => {
    const seen: number[] = [];
    for (let i = 0; i < times; i += 1) {
      press(key);
      seen.push(head());
    }
    return seen;
  };
  for (const doc of DOCS) {
    for (const [key, startAtEnd] of [["w", false], ["e", false], ["b", true]] as const) {
      it(`${key} through ${JSON.stringify(doc)}`, async () => {
        const vimView = await editor(doc);
        if (startAtEnd) press(vimView.cm, "G$");
        const expected = walk((k) => press(vimView.cm, k), () => vimView.view.state.selection.main.head, key, 6);
        cleanup();
        Vim.resetVimGlobalState_();
        window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorPreview: true, editorVim: true }));
        const { container } = render(<CodeMirrorViewer contents={doc} path="/w/p.md" />);
        const view = viewOf(container);
        const domPress = (k: string) =>
          act(() => {
            fireEvent.keyDown(view.contentDOM, { key: k });
          });
        if (startAtEnd) {
          domPress("G");
          domPress("$");
        }
        expect(walk(domPress, () => view.state.selection.main.head, key, 6)).toEqual(expected);
      });
    }
  }
});

describe("modes", () => {
  it("normal -> insert -> normal; replace one char (r) and Replace mode (R)", async () => {
    const { view, cm } = await editor("abc");
    press(cm, "i");
    expect(mode(cm).insertMode).toBe(true);
    press(cm, "<Esc>");
    expect(mode(cm).insertMode).toBe(false);
    press(cm, "rX");
    expect(text(view)).toBe("Xbc");
    press(cm, "R");
    expect(mode(cm).insertMode).toBe(true);
    expect((cm as never as { state: { overwrite: boolean } }).state.overwrite).toBe(true);
    press(cm, "<Esc>");
    expect(mode(cm).insertMode).toBe(false);
  });

  it("visual char, line and block (Ctrl-V)", async () => {
    const { view, cm } = await editor("abc\ndef\nghi");
    press(cm, "vly");
    expect(Vim.getRegisterController().getRegister('"').toString()).toBe("ab");
    press(cm, "Vjd");
    expect(text(view)).toBe("ghi");
    const block = await editor("abc\ndef");

    press(block.cm, "<C-v>jld");
    expect(text(block.view)).toBe("c\nf");
  });
});

describe("counts and motions", () => {
  const cases: Array<[string, string, [number, number], [number, number]]> = [
    ["l h", "l", [0, 0], [0, 1]],
    ["h", "h", [0, 2], [0, 1]],
    ["j", "j", [0, 0], [1, 0]],
    ["k", "k", [1, 0], [0, 0]],
    ["w", "w", [0, 0], [0, 4]],
    ["w onto punctuation", "ww", [0, 0], [0, 7]],
    ["b", "b", [0, 8], [0, 7]],
    ["e", "e", [0, 0], [0, 2]],
    ["W", "W", [0, 4], [0, 14]],
    ["B", "B", [0, 14], [0, 4]],
    ["E", "E", [0, 4], [0, 12]],
    ["0", "0", [0, 5], [0, 0]],
    ["$", "$", [0, 0], [0, 17]],
    ["gg", "gg", [3, 2], [0, 0]],
    ["G", "G", [0, 0], [4, 0]],
    ["f", "fo", [0, 0], [0, 6]],
    ["f then ;", "fo;", [0, 0], [0, 15]],
    ["f ; then ,", "fo;,", [0, 0], [0, 6]],
    ["t", "tw", [0, 0], [0, 4]],
    ["F", "Ft", [0, 15], [0, 8]],
    ["T", "Tt", [0, 15], [0, 9]],
    ["%", "%", [3, 6], [3, 17]],
    ["}", "}", [0, 0], [2, 0]],
    ["{", "{", [3, 0], [2, 0]],
    ["count 3l", "3l", [0, 0], [0, 3]],
    ["count 2w", "2w", [0, 0], [0, 7]],
  ];
  for (const [name, keys, from, to] of cases) {
    it(`${name}: ${keys}`, async () => {
      const { cm } = await editor(DOC, ...from);
      press(cm, keys);
      expect(at(cm)).toEqual(to);
    });
  }

  it("^ goes to the first non-blank", async () => {
    const { cm } = await editor("   indented", 0, 8);
    press(cm, "^");
    expect(at(cm)).toEqual([0, 3]);
  });

  it("a count on an operator: 2dd", async () => {
    const { view, cm } = await editor("a\nb\nc");
    press(cm, "2dd");
    expect(text(view)).toBe("c");
  });
});

describe("operators", () => {
  it("d, c, y", async () => {
    const d = await editor("one two");
    press(d.cm, "dw");
    expect(text(d.view)).toBe("two");
    cleanup();
    const c = await editor("one two");
    press(c.cm, "cw");
    type(c.view, "1");
    press(c.cm, "<Esc>");
    expect(text(c.view)).toBe("1 two");
    cleanup();
    const y = await editor("one two");
    press(y.cm, "ywP");
    expect(text(y.view)).toBe("one one two");
  });

  it("> and <", async () => {
    const { view, cm } = await editor("x");
    press(cm, ">>");
    expect(text(view)).toMatch(/^\s+x$/);
    const indented = text(view).length;
    press(cm, ">>");
    press(cm, "<<");
    expect(text(view).length).toBe(indented);
  });

  it("gu, gU, ~", async () => {
    const { view, cm } = await editor("ONE two");
    press(cm, "guiw");
    expect(text(view)).toBe("one two");
    press(cm, "gUiw");
    expect(text(view)).toBe("ONE two");
    press(cm, "w~");
    expect(text(view)).toBe("ONE Two");
  });
});

describe("text objects", () => {
  const cases: Array<[string, string, number, number, string]> = [
    ["iw", "one two", 0, 0, " two"],
    ["aw", "one two", 0, 0, "two"],
    ['i"', 'last "quoted text" end', 0, 7, 'last "" end'],
    ["i(", "seven (eight nine) ten", 0, 8, "seven () ten"],
    ["a(", "seven (eight nine) ten", 0, 8, "seven  ten"],
    ["ip", "a\nb\n\nc", 0, 0, "\nc"],
    ["ap", "a\nb\n\nc", 0, 0, "c"],
  ];
  for (const [object, doc, line, ch, after] of cases) {
    it(`d${object}`, async () => {
      const { view, cm } = await editor(doc, line, ch);
      press(cm, `d${object}`);
      expect(text(view)).toBe(after);
    });
  }
});

describe("quote text objects (around-quote whitespace parity)", () => {
  it('da" also removes the space after the quote', async () => {
    const { view, cm } = await editor('last "quoted text" end', 0, 7);
    press(cm, 'da"');
    expect(text(view)).toBe("last end");
  });

  it('da" removes leading space when there is no trailing space', async () => {
    const { view, cm } = await editor('last "quoted text"', 0, 7);
    press(cm, 'da"');
    expect(text(view)).toBe("last");
  });

  it("da' also removes trailing space after single quotes", async () => {
    const { view, cm } = await editor("last 'quoted text' end", 0, 7);
    press(cm, "da'");
    expect(text(view)).toBe("last end");
  });
});

describe("registers", () => {
  it("uses singular yank wording for one line, preserving the register and plural counts", async () => {
    const { view, cm } = await editor("one\ntwo\nthree");
    const message = () => view.dom.querySelector(".cm-vim-message")?.textContent;
    press(cm, "yy");
    expect(message()).toBe("1 line yanked");
    act(() => Vim.handleEx(cm as never, "yank a"));
    expect(message()).toBe('1 line yanked into "a');
    press(cm, "2yy");
    expect(message()).toBe("2 lines yanked");
  });

  it('"" (unnamed): yy p', async () => {
    const { view, cm } = await editor("one");
    press(cm, "yyp");
    expect(text(view)).toBe("one\none");
  });

  it('"0 keeps the last yank after a delete', async () => {
    const { view, cm } = await editor("one\ntwo");
    press(cm, 'yyjdd"0p');
    expect(text(view)).toBe("one\none");
  });

  it('"1-"9 shift on each line delete', async () => {
    const { view, cm } = await editor("a\nb\nc");
    press(cm, 'dddd"2p');
    expect(text(view)).toBe("c\na");
  });

  it('"a-"z, and "A appends', async () => {
    const { view, cm } = await editor("one\ntwo");
    press(cm, '"ayyj"Ayy"ap');
    expect(text(view)).toBe("one\ntwo\none\ntwo");
  });

  it('"_ (black hole) leaves the unnamed register alone', async () => {
    const { view, cm } = await editor("one\ntwo");
    press(cm, 'yyj"_ddp');
    expect(text(view)).toBe("one\none");
  });
});

describe("undo, repeat, macros", () => {
  it.each([
    ['ci"', '!"old" end', 1, '"new" end'],
    ["cw", "!old end", 0, "new end"],
    ["o", "!old", 0, "old\nnew"],
  ] as const)("%s and its inserted text form one undo step", async (keys, original, column, edited) => {
    const { view, cm } = await editor(original);
    press(cm, "x");
    act(() => cm.setCursor(0, column));
    press(cm, keys);
    // Real users can pause past CodeMirror's default history grouping delay.
    act(() => view.dispatch({
      ...view.state.replaceSelection("new"),
      userEvent: "input.type",
      annotations: Transaction.time.of(Date.now() + 2000),
    }));
    press(cm, "<Esc>");
    expect(text(view)).toBe(edited);
    press(cm, "u");
    expect(text(view)).toBe(original.slice(1));
    press(cm, "u");
    expect(text(view)).toBe(original);
    press(cm, "<C-r><C-r>");
    expect(text(view)).toBe(edited);
  });

  it("undo restores a word replaced with pasted text by cw", async () => {
    const { view, cm } = await editor("old word");
    press(cm, "cw");
    act(() => view.dispatch({ ...view.state.replaceSelection("new"), userEvent: "input.paste" }));
    press(cm, "<Esc>");
    expect(text(view)).toBe("new word");
    press(cm, "u");
    expect(text(view)).toBe("old word");
  });

  it("u and Ctrl-R; one Insert session is one undo step", async () => {
    const { view, cm } = await editor("abc");
    press(cm, "A");
    type(view, "d");
    type(view, "e");
    press(cm, "<Esc>");
    expect(text(view)).toBe("abcde");
    press(cm, "u");
    expect(text(view)).toBe("abc");
    press(cm, "<C-r>");
    expect(text(view)).toBe("abcde");
  });

  it(". repeats; q records, @ plays, @@ plays again", async () => {
    const dot = await editor("aaaa");
    press(dot.cm, "x.");
    expect(text(dot.view)).toBe("aa");
    cleanup();
    const macro = await editor("abcdef");
    press(macro.cm, "qaxq");
    expect(text(macro.view)).toBe("bcdef");
    press(macro.cm, "@a");
    expect(text(macro.view)).toBe("cdef");
    press(macro.cm, "@@");
    expect(text(macro.view)).toBe("def");
  });
});

describe("search and marks", () => {
  it("* n N #", async () => {
    const { cm } = await editor("foo bar foo baz foo");
    press(cm, "*");
    expect(at(cm)).toEqual([0, 8]);
    press(cm, "n");
    expect(at(cm)).toEqual([0, 16]);
    press(cm, "N");
    expect(at(cm)).toEqual([0, 8]);
    press(cm, "#");
    expect(at(cm)).toEqual([0, 0]);
  });

  it("/ and ? through vim's own prompt", async () => {
    const { view, cm } = await editor("foo bar foo baz foo");
    const prompt = (key: "/" | "?", query: string) => {
      press(cm, key);
      const input = view.dom.querySelector("input") as HTMLInputElement;
      expect(input).not.toBeNull();
      act(() => {
        input.value = query;
        fireEvent.input(input);
        fireEvent.keyDown(input, { key: "Enter", code: "Enter", keyCode: 13 });
      });
    };
    prompt("/", "baz");
    expect(at(cm)).toEqual([0, 12]);
    prompt("?", "bar");
    expect(at(cm)).toEqual([0, 4]);
  });

  it("m, ` and '", async () => {
    const { cm } = await editor("  one\ntwo\nthree", 0, 3);
    press(cm, "maG`a");
    expect(at(cm)).toEqual([0, 3]);
    press(cm, "G'a");
    expect(at(cm)).toEqual([0, 2]);
  });
});

describe("ex commands", () => {
  it(":s, :%s, :noh, :<n>", async () => {
    const { view, cm } = await editor("one one\noo\nxo");
    act(() => Vim.handleEx(cm as never, "s/one/1/"));
    expect(text(view)).toBe("1 one\noo\nxo");
    act(() => Vim.handleEx(cm as never, "%s/o/0/g"));
    expect(text(view)).toBe("1 0ne\n00\nx0");
    expect(() => act(() => Vim.handleEx(cm as never, "noh"))).not.toThrow();
    act(() => Vim.handleEx(cm as never, "3"));
    expect(at(cm)[0]).toBe(2);
  });
});

describe("leaving Insert mode", () => {
  for (const key of ["<Esc>", "<C-[>", "<C-c>"]) {
    it(key, async () => {
      const { cm } = await editor("abc");
      press(cm, "i");
      press(cm, key);
      expect(mode(cm).insertMode).toBe(false);
    });
  }
});

describe("Ctrl keys in Lens", () => {
  it("Ctrl-D, Ctrl-U, Ctrl-F, Ctrl-B in Normal mode are vim's (consumed; Find does not open)", async () => {
    const { view } = await editor(Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n"));
    for (const key of ["d", "u", "f", "b"]) {
      let notPrevented = true;
      act(() => {
        notPrevented = fireEvent.keyDown(view.contentDOM, { key, code: `Key${key.toUpperCase()}`, ctrlKey: true });
      });
      expect(notPrevented).toBe(false);
    }
    expect(searchPanelOpen(view.state)).toBe(false);
  });

  it("Insert-mode Ctrl-W deletes the word before the caret, Ctrl-U back to the line start", async () => {
    const { view, cm } = await editor("one two three");
    press(cm, "A<C-w>");
    expect(text(view)).toBe("one two ");
    press(cm, "<C-u>");
    expect(text(view)).toBe("");
  });
});

describe("vim with the Find panel open", () => {
  it("vim keys in the editor still work, and the panel stays", async () => {
    const { view, cm } = await editor("abc");
    act(() => {
      openSearchPanel(view);
    });
    expect(searchPanelOpen(view.state)).toBe(true);
    press(cm, "x");
    expect(text(view)).toBe("bc");
    expect(searchPanelOpen(view.state)).toBe(true);
  });

  it("Escape ordering: Insert -> Normal first while Find stays open, then Escape closes Find", async () => {
    const { view, cm } = await editor("alpha beta");
    act(() => {
      openSearchPanel(view);
    });
    expect(searchPanelOpen(view.state)).toBe(true);
    press(cm, "i");
    expect(mode(cm).insertMode).toBe(true);
    // First Escape in the editor exits Insert mode; Find stays open.
    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: "Escape", code: "Escape" });
    });
    expect(mode(cm).insertMode).toBe(false);
    expect(searchPanelOpen(view.state)).toBe(true);
    // Next Escape in Normal mode closes Find.
    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: "Escape", code: "Escape" });
    });
    expect(searchPanelOpen(view.state)).toBe(false);
  });
});

describe("Visual mode with EditorContextMenu", () => {
  it("right-clicking a Visual-mode selection enables Copy/Cut and acts on the selected text", async () => {
    let copied = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async (t: string) => { copied = t; }),
        readText: vi.fn(async () => copied),
      },
    });
    const { view, cm } = await editor("hello world");
    // Visual select "hello" (indices 0..5)
    press(cm, "vllll");
    expect(mode(cm).visualMode).toBe(true);
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe("hello");

    vi.spyOn(view, "posAtCoords").mockImplementation(() => view.state.selection.main.from);
    act(() => {
      fireEvent.contextMenu(view.contentDOM, { clientX: 5, clientY: 5, button: 2 });
    });
    const copyItem = screen.getByRole("menuitem", { name: "Copy" });
    expect(copyItem.hasAttribute("data-disabled")).toBe(false);
    await act(async () => {
      fireEvent.click(copyItem);
    });
    expect(copied).toBe("hello");
  });
});
