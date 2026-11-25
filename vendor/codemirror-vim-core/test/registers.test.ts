// @vitest-environment jsdom
// The installed Lens-patched vim core: every route that names "+ or "* is refused before
// any effect, and ordinary vim behaviour is unchanged. Not wired into the editor.
import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { Vim } from "@replit/codemirror-vim";
import { clip, editor, expectInstalledArtifact, keys, message, reg, setup, text, undo } from "./helpers";

setup();
const DATA_REGISTERS = ['"', "0", "1", "-", "a", "/", "."];

type Ed = ReturnType<typeof editor>;
// Insert-mode typing is ordinary editor input (CodeMirror inserts it; vim only sees commands).
function typeText(view: EditorView, value: string) {
  const at = view.state.selection.main.head;
  view.dispatch({ changes: { from: at, insert: value }, selection: { anchor: at + value.length }, userEvent: "input.type" });
}
function snapshot({ view }: Ed, withCommandLine = true) {
  const names = withCommandLine ? [...DATA_REGISTERS, ":"] : DATA_REGISTERS;
  return { text: text(view), head: view.state.selection.main.head, undo: undo(view), regs: names.map(reg), names };
}
// No text, register, clipboard, undo, cursor or repeat effect; a visible refusal; the next ordinary command works.
// Insert-mode text through the adapter's own operation, which vim records for dot-repeat.
function seed(ed: Ed, value: string) {
  const cm = ed.cm as unknown as { operation(f: () => void): void; replaceSelection(t: string): void };
  cm.operation(() => cm.replaceSelection(value));
}
// Closes vim's message (it times out), so a later message is fresh evidence.
function clearMessage(view: EditorView) {
  vi.advanceTimersByTime(20000);
  expect(message(view)).not.toContain("is not available");
}
function visualState(cm: unknown) {
  const v = (cm as { state: { vim: { visualMode: boolean; visualLine: boolean; visualBlock: boolean } } }).state.vim;
  return { visualMode: v.visualMode, visualLine: v.visualLine, visualBlock: v.visualBlock };
}
function ranges(view: EditorView) {
  return view.state.selection.ranges.map((r) => [r.anchor, r.head]);
}
function expectRefused(ed: Ed, before: ReturnType<typeof snapshot>, name: string) {
  const { view, cm } = ed;
  expect(text(view)).toBe(before.text);
  expect(view.state.selection.main.head).toBe(before.head);
  expect(undo(view)).toBe(before.undo);
  expect(before.names.map(reg)).toEqual(before.regs);
  expect(clip.writeText).not.toHaveBeenCalled();
  expect(clip.readText).not.toHaveBeenCalled();
  expect(message(view)).toContain(`Register "${name} is not available`);
  keys(cm, "<Esc>", "0", "x");
  expect(text(view)).toBe(before.text.replace(/^./, ""));
}

describe("patched vim-core: system registers are refused on every route", () => {
  it("is the installed, built, patched artifact", () => expectInstalledArtifact());

  for (const name of ["+", "*"]) {
    describe(`"${name}`, () => {
      const normal: Array<[string, string[]]> = [
        ["yy", ['"', name, "y", "y"]],
        ["dd", ['"', name, "d", "d"]],
        ["count before: 2\"Nyy", ["2", '"', name, "y", "y"]],
        ["count after: \"N2dd", ['"', name, "2", "d", "d"]],
        ["motion dw", ['"', name, "d", "w"]],
        ["text object yiw", ['"', name, "y", "i", "w"]],
        ["p", ['"', name, "p"]],
        ["P", ['"', name, "P"]],
        ["x", ['"', name, "x"]],
        ["D", ['"', name, "D"]],
        ["C (no insert mode either)", ['"', name, "C"]],
        ["Y", ['"', name, "Y"]],
        ["search * (no search state change)", ['"', name, "*"]],
      ];
      for (const [label, sequence] of normal) {
        it(`normal ${label}`, () => {
          const ed = editor("one two\nthree");
          const before = snapshot(ed);
          keys(ed.cm, ...sequence);
          expectRefused(ed, before, name);
        });
      }

      for (const [label, enter, command] of [
        ["v l then \"N y", ["v", "l"], ["y"]],
        ["v l then \"N d", ["v", "l"], ["d"]],
        ["v l then \"N X (Visual kind kept)", ["v", "l"], ["X"]],
        ["V then \"N p", ["V"], ["p"]],
        ["<C-v> j l then \"N y (block)", ["<C-v>", "j", "l"], ["y"]],
        ["<C-v> j l then \"N d (block)", ["<C-v>", "j", "l"], ["d"]],
      ] as Array<[string, string[], string[]]>) {
        it(`visual ${label}: mode, every range, text and registers unchanged at once`, () => {
          const ed = editor("abc def\nxyz uvw");
          keys(ed.cm, ...enter);
          const before = snapshot(ed);
          const mode = visualState(ed.cm);
          const selected = ranges(ed.view);
          keys(ed.cm, '"', name, ...command);
          expect(visualState(ed.cm)).toEqual(mode);
          expect(ranges(ed.view)).toEqual(selected);
          expect(text(ed.view)).toBe(before.text);
          expect(undo(ed.view)).toBe(before.undo);
          expect(before.names.map(reg)).toEqual(before.regs);
          expect(clip.writeText).not.toHaveBeenCalled();
          expect(message(ed.view)).toContain(`Register "${name} is not available`);
          keys(ed.cm, "<Esc>", "g", "g", "0", "x");
          expect(text(ed.view)).toBe(before.text.replace(/^./, ""));
        });
      }

      it(`"${name}* from inside a word keeps the cursor and the search state`, () => {
        const ed = editor("hello world hello");
        keys(ed.cm, "l", "l");
        const before = snapshot(ed);
        keys(ed.cm, '"', name, "*");
        expect(ed.view.state.selection.main.head).toBe(2);
        expectRefused(ed, before, name);
      });

      it(`the "${name}/ prompt publishes no incremental query and refuses on Enter`, () => {
        const ed = editor("hello world hello");
        const before = snapshot(ed);
        keys(ed.cm, '"', name, "/");
        const input = ed.view.dom.querySelector("input")!;
        expect(input).not.toBeNull();
        input.value = "world";
        input.dispatchEvent(new KeyboardEvent("keyup", { key: "d", bubbles: true }));
        expect(reg("/")).toBe(before.regs[before.names.indexOf("/")]);
        expect(ed.view.state.selection.main.head).toBe(before.head);
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true }));
        expectRefused(ed, before, name);
      });

      it(`a keyToEx mapping after "${name} is refused`, () => {
        const ed = editor("one two\nthree");
        Vim._mapCommand({ keys: "Q", type: "keyToEx", context: "normal", exArgs: { input: "d" } } as never);
        const before = snapshot(ed);
        keys(ed.cm, '"', name, "Q");
        expectRefused(ed, before, name);
      });

      it("a mapping (origin 'mapping')", () => {
        const ed = editor("one two\nthree");
        Vim.map("Q", `"${name}dd`, "normal");
        const before = snapshot(ed);
        keys(ed.cm, "Q");
        expectRefused(ed, before, name);
      });

      it("a macro containing the register: replay refuses again (fresh message) while its ordinary key runs", () => {
        const ed = editor("one two\nthree");
        keys(ed.cm, "q", "a", '"', name, "d", "d", "x", "q");
        expect(text(ed.view)).toBe("ne two\nthree");
        clearMessage(ed.view);
        const lines = ed.view.state.doc.lines;
        keys(ed.cm, "0", "@", "a");
        expect(text(ed.view)).toBe("e two\nthree");
        expect(ed.view.state.doc.lines).toBe(lines);
        expect(message(ed.view)).toContain(`Register "${name} is not available`);
        expect(clip.writeText).not.toHaveBeenCalled();
        expect(clip.readText).not.toHaveBeenCalled();
      });

      it(`recording into "${name} (q${name}) and replaying it (@${name})`, () => {
        const ed = editor("one two\nthree");
        const before = snapshot(ed);
        keys(ed.cm, "q", name);
        expectRefused(ed, before, name);
        const again = snapshot(ed);
        keys(ed.cm, "@", name);
        expectRefused(ed, again, name);
      });

      it("dot-repeat repeats the previous ordinary edit, not the refused one", () => {
        const ed = editor("abcdef");
        keys(ed.cm, "x");
        expect(text(ed.view)).toBe("bcdef");
        keys(ed.cm, '"', name, "d", "d");
        expect(text(ed.view)).toBe("bcdef");
        expect(message(ed.view)).toContain(`Register "${name} is not available`);
        keys(ed.cm, ".");
        expect(text(ed.view)).toBe("cdef");
        expect(clip.writeText).not.toHaveBeenCalled();
      });

      it(':normal "Ndd', () => {
        const ed = editor("one two\nthree");
        const before = snapshot(ed, false);
        Vim.handleEx(ed.cm as never, `normal "${name}dd`);
        expectRefused(ed, before, name);
      });

      // Ex records every entered line in ":", valid or not (upstream rule), so ":" is not compared here.
      for (const command of ["y N", "yank N", "1,2y N", "pu N", "put N", "put! N", "2pu N", "d N", "delete N", "2d N", "1,2d N"]) {
        it(`Ex :${command} (cursor not moved, nothing deleted or stored)`, () => {
          const ed = editor("one two\nthree\nfour");
          const before = snapshot(ed, false);
          Vim.handleEx(ed.cm as never, command.replace("N", name));
          expectRefused(ed, before, name);
        });
      }

      it(`the "${name}: prompt is inert while typing a substitute: no preview, '/' and highlights unchanged; Enter refuses`, () => {
        const ed = editor("one two");
        const before = snapshot(ed);
        const highlights = ed.view.dom.querySelectorAll("[class*=searchMatch]").length;
        keys(ed.cm, '"', name, ":");
        const input = ed.view.dom.querySelector("input")!;
        input.value = "s/one/new/";
        input.dispatchEvent(new KeyboardEvent("keyup", { key: "/", bubbles: true }));
        expect(reg("/")).toBe(before.regs[before.names.indexOf("/")]);
        expect(ed.view.dom.querySelectorAll("[class*=searchMatch]").length).toBe(highlights);
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true }));
        expectRefused(ed, before, name);
      });

      it(`Escape cancels the "${name}: prompt with nothing kept; history recall still finds the earlier ordinary line`, () => {
        const ed = editor("one two\nthree");
        keys(ed.cm, ":");
        let input = ed.view.dom.querySelector("input")!;
        input.value = "y";
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true }));
        clearMessage(ed.view);
        const before = snapshot(ed);
        keys(ed.cm, '"', name, ":");
        input = ed.view.dom.querySelector("input")!;
        input.value = "s/one/new/";
        input.dispatchEvent(new KeyboardEvent("keyup", { key: "/", bubbles: true }));
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 27, bubbles: true }));
        expect(ed.view.dom.querySelector("input")).toBeNull();
        expect(text(ed.view)).toBe(before.text);
        expect(before.names.map(reg)).toEqual(before.regs);
        keys(ed.cm, ":");
        input = ed.view.dom.querySelector("input")!;
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", keyCode: 38, bubbles: true }));
        expect(input.value).toBe("y");
      });

      it('the Ex prompt after a register prefix ("N: then a submitted line)', () => {
        const ed = editor("one two\nthree");
        const before = snapshot(ed);
        keys(ed.cm, '"', name, ":");
        const input = ed.view.dom.querySelector("input")!;
        expect(input).not.toBeNull();
        input.value = "d";
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true }));
        expectRefused(ed, before, name);
      });

      it(`replaying a refused Ex line (@:) is harmless`, () => {
        const ed = editor("one two\nthree");
        Vim.handleEx(ed.cm as never, `y ${name}`);
        clearMessage(ed.view);
        const before = snapshot(ed, false);
        keys(ed.cm, "@", ":");
        expectRefused(ed, before, name);
      });

      it("insert-mode Ctrl-R: the refusal is not part of dot-repeat (controls: typing alone, and <C-r>a)", () => {
        const typed = editor("X");
        keys(typed.cm, "i");
        seed(typed, "ab");
        keys(typed.cm, "<Esc>", "0", ".");
        expect(text(typed.view)).toBe("ababX");

        const named = editor("X");
        Vim.getRegisterController().pushText("a", "yank", "Z", false, false);
        keys(named.cm, "i");
        seed(named, "ab");
        keys(named.cm, "<C-r>", "a", "<Esc>", "0", ".");
        expect(text(named.view).split("Z").length - 1).toBeGreaterThan(1);

        const ed = editor("X");
        keys(ed.cm, "i");
        seed(ed, "ab");
        keys(ed.cm, "<C-r>", name);
        expect(message(ed.view)).toContain(`Register "${name} is not available`);
        keys(ed.cm, "<Esc>");
        clearMessage(ed.view);
        keys(ed.cm, "0", ".");
        expect(text(ed.view)).toBe("ababX");
        expect(message(ed.view)).not.toContain("is not available");
        expect(clip.readText).not.toHaveBeenCalled();
      });

      it("insert-mode Ctrl-R, then ordinary typing", () => {
        const ed = editor("one");
        keys(ed.cm, "i");
        const before = snapshot(ed);
        keys(ed.cm, "<C-r>", name);
        expect(text(ed.view)).toBe("one");
        expect(clip.readText).not.toHaveBeenCalled();
        expect(message(ed.view)).toContain(`Register "${name} is not available`);
        expect(before.names.map(reg)).toEqual(before.regs);
        typeText(ed.view, "z");
        expect(text(ed.view)).toBe("zone");
      });

      it("the register API itself stores nothing and never touches the clipboard", () => {
        const ed = editor("one");
        Vim.getRegisterController().pushText(name, "yank", "SECRET", false, false);
        expect(clip.writeText).not.toHaveBeenCalled();
        expect(reg('"')).not.toContain("SECRET");
        expect(text(ed.view)).toBe("one");
      });
    });
  }
});

describe("ordinary behaviour with the installed artifact", () => {
  it('named and unnamed registers: "ayy "ap, then yy p', () => {
    const ed = editor("one\ntwo");
    keys(ed.cm, '"', "a", "y", "y", '"', "a", "p");
    expect(text(ed.view)).toBe("one\none\ntwo");
    expect(reg("a")).toBe("one\n");
    keys(ed.cm, "g", "g", "y", "y", "p");
    expect(text(ed.view)).toBe("one\none\none\ntwo");
    expect(reg('"')).toBe("one\n");
  });

  it("literal + and * in insert mode", () => {
    const ed = editor("x");
    keys(ed.cm, "i");
    typeText(ed.view, "+*");
    keys(ed.cm, "<Esc>");
    expect(text(ed.view)).toBe("+*x");
    expect(message(ed.view)).not.toContain("is not available");
    expect(clip.writeText).not.toHaveBeenCalled();
  });

  it("+ alone is still a motion and * alone still searches the word under the cursor", () => {
    const moved = editor("one\n  two");
    keys(moved.cm, "+");
    expect(moved.view.state.selection.main.head).toBeGreaterThan(0);
    expect(message(moved.view)).not.toContain("is not available");
    const searched = editor("foo bar foo");
    keys(searched.cm, "*");
    expect(searched.view.state.selection.main.head).toBe(8);
    expect(message(searched.view)).not.toContain("is not available");
  });

  it("an ordinary :s/one/new/ still previews (sets '/') and substitutes", () => {
    const ed = editor("one two");
    keys(ed.cm, ":");
    const input = ed.view.dom.querySelector("input")!;
    input.value = "s/one/new/";
    input.dispatchEvent(new KeyboardEvent("keyup", { key: "/", bubbles: true }));
    const during = reg("/");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true }));
    expect(text(ed.view)).toBe("new two");
    expect(during).not.toBe("");
  });

  it("an unprefixed keyToEx mapping to :d still deletes the line", () => {
    const ed = editor("one\ntwo");
    Vim._mapCommand({ keys: "Q", type: "keyToEx", context: "normal", exArgs: { input: "d" } } as never);
    keys(ed.cm, "Q");
    expect(text(ed.view)).toBe("two");
  });

  it('the black-hole register "_dd still deletes without storing', () => {
    const ed = editor("one\ntwo");
    keys(ed.cm, "y", "y", '"', "_", "d", "d");
    expect(text(ed.view)).toBe("two");
    expect(reg('"')).toBe("one\n");
  });

  it("an editor without vim still pastes from the paste event, and the clipboard object is untouched", () => {
    const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: "ab" }) });
    try {
      view.dispatch({ selection: { anchor: 1 } });
      const event = new Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
      Object.defineProperty(event, "clipboardData", { value: { getData: () => "Z", types: ["text/plain"] } });
      view.contentDOM.dispatchEvent(event);
      expect(view.state.doc.toString()).toBe("aZb");
      expect(navigator.clipboard).toBe(clip);
      expect(clip.readText).not.toHaveBeenCalled();
    } finally {
      view.destroy();
    }
  });
});
