// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdownLook, markdownText, type MarkdownDoors } from ".";
import { tableField } from "./tableField";

const doors: MarkdownDoors = {
  picture: vi.fn((source: string) => (source.startsWith("https://") ? source : null)),
  follow: vi.fn(),
  widths: { read: () => null, write: vi.fn() },
};
let view: EditorView;
function show(doc: string) {
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc, extensions: [history(), markdownText, markdownLook(true, doors)] }),
  });
  return view;
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
const put = async (at: number) => {
  view.focus();
  view.dispatch({ selection: { anchor: at }, userEvent: "select" });
  await settled();
};
const lines = () => [...view.contentDOM.querySelectorAll(":scope > .cm-line")].map((line) => line.textContent);
const tables = () => view.state.field(tableField).drawn.length;
const TABLE = "| a | b |\n|---|---|\n| c | d |";

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});
afterEach(() => {
  view.destroy();
  vi.clearAllMocks();
});

describe("Markdown shown finished", () => {
  it("shows the marks of what the cursor touches, and hides them when it leaves the text", async () => {
    show("# Head\n**a** and *b* `c` ~~d~~ ==e==\n> q\n\\* [f](g)");
    expect(lines()).toEqual(["Head", "a and b c d e", "q", "* f"]);
    await put(9);
    expect(lines()[1]).toBe("**a** and b c d e");
    await put(2);
    expect(lines().slice(0, 2)).toEqual(["# Head", "a and b c d e"]);
    await put(view.state.doc.length);
    expect(lines()[3]).toBe("* [f](g)");
    view.contentDOM.blur();
    await settled();
    expect(lines()[3]).toBe("* f");
  });

  it("keeps the marks inside code as they are, and names its language", () => {
    show("```ts\n## **x**\n```\n");
    expect(lines().slice(0, 3)).toEqual(["ts", "## **x**", ""]);
  });

  it("shows pictures by the reading view's door, or its words for one it does not show", () => {
    show("![Sketch](https://a.b/c.png) and ![Secret](../../etc)");
    expect(view.contentDOM.querySelector(".lens-md-picture img")?.getAttribute("src")).toBe("https://a.b/c.png");
    expect(view.contentDOM.textContent).toBe(" and [Image blocked: Secret]");
    expect(doors.picture).toHaveBeenCalledTimes(2);
  });

  it("a plain click is for the cursor, a click with Ctrl follows the link", () => {
    show("see [docs](./a.md)");
    const link = view.contentDOM.querySelector("[data-md-href]")!;
    link.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(doors.follow).not.toHaveBeenCalled();
    link.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, ctrlKey: true }));
    expect(doors.follow).toHaveBeenCalledExactlyOnceWith("./a.md", "docs");
  });

  it("a table far below becomes text and a table again with the code block around it", () => {
    show(`start\n\n${"word\n\n".repeat(40)}${TABLE}\n\nend\n`);
    expect(tables()).toBe(1);
    view.dispatch({ changes: { from: 5, insert: "\n\n```" }, userEvent: "input" });
    ensureSyntaxTree(view.state, view.state.doc.length);
    expect(tables()).toBe(0);
    undo(view);
    expect(tables()).toBe(1);
  });

  it("a table is made and unmade by typing, and keeps its cells when lines come above it", () => {
    show("x\n\n| a | b |\n");
    expect(tables()).toBe(0);
    view.dispatch({ changes: { from: 13, insert: "|---|---|\n| c | d |" }, userEvent: "input.paste" });
    expect(tables()).toBe(1);
    const cell = view.dom.querySelector("td")!;
    view.dispatch({ changes: { from: 0, insert: "New\n\n" }, userEvent: "input" });
    expect(view.dom.querySelector("td")).toBe(cell);
    view.dispatch({ changes: { from: 18, to: 28 }, userEvent: "delete" });
    expect(tables()).toBe(0);
  });

  it("what is written on the line under a table does not become its next row", () => {
    show(`${TABLE}\n\nend`);
    const at = TABLE.length + 1;
    view.dispatch({ changes: { from: at, insert: "x" }, selection: { anchor: at + 1 }, userEvent: "input.type" });
    expect(view.state.doc.toString()).toBe(`${TABLE}\n\nx\nend`);
    expect(view.state.selection.main.head).toBe(at + 2);
  });

  it("a table's words are put in as text, whatever they say", () => {
    show("| <img src=x onerror=alert(1)> | <b>b</b> |\n|---|---|\n| **s** | `<i>` |\n");
    expect(view.dom.querySelector(".lens-md-table :is(img, b, i)")).toBeNull();
    expect([...view.dom.querySelectorAll("th, td")].map((cell) => cell.textContent)).toEqual([
      "<img src=x onerror=alert(1)>", "<b>b</b>", "s", "<i>",
    ]);
  });
});
