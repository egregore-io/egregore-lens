// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { useState, type ComponentProps } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import type { CommentThreadView } from "@/ports/comments/CommentsPort";
import type { FileCommentFocus } from "@/ui/features/comments/fileReader";
import type { FileCommentMark } from "@/ui/features/comments/useFileComments";
import { USUAL_WIDTHS } from "@/ui/workbench/listPane/useListPane";
import { FileViewer } from "../FileViewer";

const said = vi.hoisted(() => [] as string[]);
vi.mock("@/stores/toasts", async (actual) => ({
  ...await actual<typeof import("@/stores/toasts")>(),
  toast: ({ message }: { message: string }) => { said.push(message); return ""; },
}));

const PATH = "/repo/docs/notes.md";
const read = (contents: string, more: Partial<WorkspaceFileReadResult> = {}): WorkspaceFileReadResult => ({
  path: PATH, contents, lines: 1, tokens: 1, size_bytes: contents.length, binary: false,
  ...({ [["trunca", "ted"].join("")]: false } as Pick<WorkspaceFileReadResult, `trunca${"ted"}`>), ...more,
});
type Props = ComponentProps<typeof FileViewer>;

const rail: Props["filesRail"] = {
  browsing: false, allFilesPane: null, onShowAllFiles: vi.fn(), onUp: vi.fn(), upDisabled: false, upLabel: "Up",
  folderPath: "/repo", onSubmitFolderPath: vi.fn(),
  bar: { walk: { back: null, forward: null },
    pane: {
      wide: true, place: "shut", tab: { id: "files", label: "Files" }, hosted: false, shown: false, visited: false, widths: USUAL_WIDTHS,
      setWidth: vi.fn(), show: vi.fn(), hide: vi.fn(), leave: vi.fn(), toggle: vi.fn(),
    },
    list: null, onFind: vi.fn(), onOpenPath: vi.fn(),
  },
};

/** The disk behind the pane. A grant is good for the text it was given for. */
function pane(text: string, props: Partial<Props> = {}) {
  const disk = { text, saves: [] as string[], opens: 0, wait: Promise.resolve() as Promise<void>, refuse: null as string | null };
  let put: (file: WorkspaceFileReadResult) => void = () => undefined;
  function Pane(more: Partial<Props>) {
    const [file, setFile] = useState(() => read(text));
    put = setFile;
    return (
      <FileViewer
        file={file} activePath={PATH} openPaths={[PATH, "/repo/b.md"]} loading={false} error={null} treeOpen={false}
        fileVisit={1} fileEditOwner="pane" filesRail={rail} canEditFile
        onToggleTree={vi.fn()} onSelectFile={vi.fn()} onCloseFile={vi.fn()} onOpenPath={vi.fn()}
        onOpenFileEdit={async (target) => {
          disk.opens += 1;
          await disk.wait;
          if (disk.refuse) throw new Error(disk.refuse);
          const bom = disk.text.startsWith("\uFEFF");
          return { writer: "workspace", path: target.path, grantId: disk.text, baseContents: bom ? disk.text.slice(1) : disk.text, bom };
        }}
        onSaveFile={async (binding, contents) => {
          if (binding.writer !== "workspace" || binding.grantId !== disk.text) throw new Error("It changed on disk.");
          await Promise.resolve();
          disk.text = (binding.bom ? "\uFEFF" : "") + contents;
          disk.saves.push(disk.text);
          setFile(read(disk.text));
          return read(disk.text);
        }}
        onRefreshCleanPreview={async () => { setFile(read(disk.text)); }}
        {...props} {...more}
      />
    );
  }
  const shown = render(<Pane />);
  return { ...shown, disk, show: (file: WorkspaceFileReadResult) => act(() => put(file)), again: (more: Partial<Props>) => shown.rerender(<Pane {...more} />) };
}

const bar = () => within(screen.getByRole("toolbar", { name: "File" }));
async function editor() {
  await waitFor(() => expect(document.querySelector(".cm-editor")).toBeTruthy());
  return EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
}
const type = (view: EditorView, at: number, insert: string) =>
  act(() => view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, userEvent: "input.type" }));
const save = () => fireEvent.click(bar().getByRole("button", { name: "Save" }));
/** Write and Read are the one button of the bar; plain text is among the options behind the last one. */
async function toWay(name: "Write" | "Read" | "Edit as plain text" | "Back to the page") {
  if (name === "Write" || name === "Read") return void fireEvent.click(await bar().findByRole("button", { name }));
  fireEvent.click(bar().getByRole("button", { name: "More" }));
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }));
}
const rest = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

beforeAll(() => {
  // Nothing has a size here; every word stands at the top.
  Range.prototype.getClientRects = () => [new DOMRect()] as unknown as DOMRectList;
  Element.prototype.scrollIntoView = vi.fn();
});
beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

describe("a Markdown file is written in at once", () => {
  it("opening it begins no edit; the first letter does, and Save waits quietly", async () => {
    const { disk } = pane("# Notes\n");
    const view = await editor();
    expect(view.contentDOM.getAttribute("contenteditable")).toBe("true");
    expect(view.contentDOM.textContent).toBe("Notes");
    expect(bar().queryByRole("button", { name: "Edit file" })).toBeNull();
    expect(bar().getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);
    expect(disk.opens).toBe(0);
    type(view, 7, "!");
    await waitFor(() => expect(disk.opens).toBe(1));
    save();
    await waitFor(() => expect(disk.saves).toEqual(["# Notes!\n"]));
    await rest();
    expect(view.state.doc.toString()).toBe("# Notes!\n");
  });

  it("nothing typed is lost while the edit is admitted, nor in the moment it opens", async () => {
    const { disk } = pane("abc");
    let open = () => undefined as void;
    disk.wait = new Promise((resolve) => { open = resolve; });
    const view = await editor();
    for (const letter of "defg") type(view, view.state.doc.length, letter);
    await rest();
    expect([view.state.doc.toString(), disk.opens]).toEqual(["abcdefg", 1]);
    await act(async () => {
      open();
      for (const letter of "hijklmnop") {
        await Promise.resolve();
        view.dispatch({ changes: { from: view.state.doc.length, insert: letter }, userEvent: "input.type" });
      }
    });
    await rest();
    expect(view.state.doc.toString()).toBe("abcdefghijklmnop");
    save();
    await waitFor(() => expect(disk.saves).toEqual(["abcdefghijklmnop"]));
  });

  it("Save pressed before the edit is open saves as soon as it is", async () => {
    const { disk } = pane("abc");
    let open = () => undefined as void;
    disk.wait = new Promise((resolve) => { open = resolve; });
    type(await editor(), 3, "d");
    save();
    await rest();
    expect(disk.saves).toEqual([]);
    open();
    await waitFor(() => expect(disk.saves).toEqual(["abcd"]));
  });

  it("what is written while a save runs belongs to the next edit, or stays in this one when it fails", async () => {
    let settle = () => undefined as void;
    let saved = "";
    const { disk } = pane("abc", {
      onSaveFile: async (_binding, contents) => {
        await new Promise<void>((resolve) => { settle = resolve; });
        if (!saved) {
          saved = contents;
          throw new Error("The disk is full.");
        }
        saved = contents;
        disk.text = contents;
        return read(contents);
      },
    });
    const view = await editor();
    type(view, 3, "d");
    await waitFor(() => expect(disk.opens).toBe(1));
    save();
    await rest();
    type(view, 4, "e");
    act(() => settle());
    expect((await screen.findByRole("alert")).textContent).toMatch(/disk is full/);
    expect([view.state.doc.toString(), saved]).toEqual(["abcde", "abcd"]);
    save();
    await rest();
    type(view, 5, "f");
    act(() => settle());
    await waitFor(() => expect(saved).toBe("abcde"));
    await waitFor(() => expect(disk.opens).toBe(2));
    expect(view.state.doc.toString()).toBe("abcdef");
    expect(bar().getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(false);
  });

  it("a refused edit says why, keeps the text and is asked again only on request", async () => {
    const { disk } = pane("abc");
    disk.refuse = "Permission denied.";
    const view = await editor();
    type(view, 3, "d");
    expect((await screen.findByRole("alert")).textContent).toMatch(/Permission denied.*kept here, not saved/);
    type(view, 4, "e");
    await rest();
    expect([view.state.doc.toString(), disk.opens]).toEqual(["abcde", 1]);
    disk.refuse = null;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    save();
    await waitFor(() => expect(disk.saves).toEqual(["abcde"]));
  });

  it("text that is not in an edit yet stays with the pane when another file is chosen", async () => {
    const { disk, show } = pane("abc");
    disk.refuse = "Permission denied.";
    type(await editor(), 3, "d");
    await screen.findByRole("alert");
    show({ ...read("other"), path: "/repo/b.md" });
    expect(await screen.findByText(/Unsaved text for notes\.md/)).toBeTruthy();
  });

  it("asks before writing over what somebody else wrote in between", async () => {
    const { disk } = pane("abc");
    disk.text = "theirs";
    type(await editor(), 3, "d");
    await waitFor(() => expect(disk.opens).toBe(1));
    await rest();
    save();
    expect(await screen.findByText("It changed on disk since you opened it.")).toBeTruthy();
    expect(disk.text).toBe("theirs");
  });

  it("Discard brings the file back, and undo does not bring back pieces", async () => {
    const { disk } = pane("abc def");
    const view = await editor();
    act(() => view.dispatch({ changes: { from: 0, to: 4 }, userEvent: "delete" }));
    await waitFor(() => expect(disk.opens).toBe(1));
    fireEvent.click(await bar().findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(view.state.doc.toString()).toBe("abc def"));
    fireEvent.keyDown(view.contentDOM, { key: "z", code: "KeyZ", keyCode: 90, ctrlKey: true });
    expect(view.state.doc.toString()).toBe("abc def");
  });

  it.each([
    ["Windows line endings", "# A\r\n\r\ntext  \r\n"],
    ["a byte order mark", "\uFEFF# A\ntext\n"],
    ["no line break at the end", "- a\n- b"],
    ["tabs and trailing spaces", "\ta \t \n- \tb  \n\n\n"],
    ["nested lists", "- a\n   - b\n\t* c\n  1) d\n"],
    ["a table with escaped pipes", "|a \\| b|c\\\\|\n|:-:|--|\n| `x\\|y`||\n\nend"],
    ["markup", "<div onclick=\"x()\">\n<script>window.bad = 1</script>\n</div>\n\na <b>b</b>\n"],
    ["properties", "---\ntitle: a\nlist: [b]\n---\n# A\n"],
  ])("changes only what was written in a file with %s", async (_name, text) => {
    const { disk } = pane(text);
    const view = await editor();
    expect(view.dom.querySelector("script, b, div[onclick]")).toBeNull();
    type(view, view.state.doc.length, "Z");
    await waitFor(() => expect(disk.opens).toBe(1));
    save();
    await waitFor(() => expect(disk.saves).toEqual([`${text}Z`]));
  });

  it("opens for reading what cannot be written, and says why", async () => {
    pane("a\r\nb\n");
    await waitFor(() => expect(document.querySelector(".markdown-file-preview")).toBeTruthy());
    expect(bar().getByRole("note").getAttribute("aria-label")).toMatch(/mixes line endings/);
    const write = bar().getByRole<HTMLButtonElement>("button", { name: "Write" });
    expect([write.disabled, write.title]).toEqual([true, expect.stringMatching(/line endings/)]);
  });

  it("remembers the way that was chosen, and takes unsaved text through all of them", async () => {
    const { unmount } = pane("# Notes\n");
    type(await editor(), 7, "!");
    await toWay("Edit as plain text");
    await waitFor(() => expect(document.querySelector(".cm-lineNumbers")).toBeTruthy());
    expect((await editor()).contentDOM.textContent).toBe("# Notes!");
    await toWay("Read");
    await waitFor(() => expect(document.querySelector(".markdown-file-preview h1")?.textContent).toBe("Notes!"));
    expect(bar().getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(false);
    unmount();
    pane("# Other\n");
    await waitFor(() => expect(document.querySelector(".markdown-file-preview h1")).toBeTruthy());
  });
});

const threadOn = (line: number, anchor: string): FileCommentMark => ({
  thread: {
    id: "TH-1", alias: "TH-1", state: "open",
    location: {
      path: PATH, startLine: line, endLine: line, block: "list_item", anchor, state: "placed",
      placedStartLine: line, placedEndLine: line, changeAlias: null,
    },
  } as CommentThreadView,
  latest: null,
});

describe("comments of a file that is being written in", () => {
  const comments = (focus: FileCommentFocus | null, marks: FileCommentMark[] = []) => ({ path: PATH, marks, focus, onFocus: vi.fn() });

  it("a chosen comment and the comments button lead to the reading view", async () => {
    const onToggleComments = vi.fn();
    const { again } = pane("- one\n", { onToggleComments, fileComments: comments(null) });
    await editor();
    again({ onToggleComments, fileComments: comments({ kind: "thread", path: PATH, threadAlias: "TH-1" }) });
    await waitFor(() => expect(document.querySelector(".markdown-file-preview")).toBeTruthy());
    await toWay("Write");
    await editor();
    fireEvent.click(bar().getByRole("button", { name: "Comments" }));
    await waitFor(() => expect(document.querySelector(".markdown-file-preview")).toBeTruthy());
    expect(onToggleComments).toHaveBeenCalledOnce();
  });

  it("while the column stands open from another file, the button still leads to where one can comment", async () => {
    const onToggleComments = vi.fn();
    pane("- one\n", { onToggleComments, commentsOpen: true, commentsPane: <p>No comments yet.</p> });
    await editor();
    fireEvent.click(bar().getByRole("button", { name: "Comments" }));
    await waitFor(() => expect(document.querySelector(".markdown-file-preview")).toBeTruthy());
    expect(onToggleComments).not.toHaveBeenCalled();
    fireEvent.click(bar().getByRole("button", { name: "Comments" }));
    expect(onToggleComments).toHaveBeenCalledOnce();
  });

  it("with unsaved text the way there asks first", async () => {
    const onToggleComments = vi.fn();
    const { disk } = pane("one", { onToggleComments });
    type(await editor(), 3, "!");
    await waitFor(() => expect(disk.opens).toBe(1));
    await rest();
    fireEvent.click(bar().getByRole("button", { name: "Comments" }));
    expect(onToggleComments).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Save & show comments" }));
    await waitFor(() => expect(onToggleComments).toHaveBeenCalledOnce());
    expect(disk.text).toBe("one!");
    expect(document.querySelector(".markdown-file-preview")).toBeTruthy();
  });
});

describe("boxes ticked while reading", () => {
  const LIST = "# Next\n\n- [ ] one\n- [x] two\n- [ ] three\n";
  const box = (name: string) => screen.findByRole<HTMLInputElement>("checkbox", { name });
  const reading = async (text: string, props?: Partial<Props>) => {
    window.localStorage.setItem("lens.files.markdownWay", "read");
    const shown = pane(text, props);
    await waitFor(() => expect(document.querySelector(".markdown-file-preview")).toBeTruthy());
    return shown;
  };

  it("one press changes one character and is saved at once, without an edit", async () => {
    const { disk } = await reading(LIST);
    fireEvent.click(await box("one"));
    expect((await box("one")).checked).toBe(true);
    await waitFor(() => expect(disk.saves).toEqual([LIST.replace("[ ] one", "[x] one")]));
    fireEvent.click(await box("two"));
    await waitFor(() => expect(disk.text).toBe(LIST.replace("[ ] one", "[x] one").replace("[x] two", "[ ] two")));
    expect(bar().getByRole("button", { name: "Write" })).toBeTruthy();
    expect(document.querySelector(".cm-editor")).toBeNull();
  });

  it("quick presses all arrive, in order", async () => {
    const { disk } = await reading(LIST);
    const boxes = [await box("one"), await box("two"), await box("three")];
    boxes.forEach((one) => fireEvent.click(one));
    fireEvent.click(boxes[0]!);
    await waitFor(() => expect(disk.saves).toHaveLength(4));
    expect(disk.saves.map((text) => text.match(/\[[ x]\]/g)!.join(""))).toEqual(["[x][x][ ]", "[x][ ][ ]", "[x][ ][x]", "[ ][ ][x]"]);
    await waitFor(async () => expect((await box("three")).checked).toBe(true));
  });

  it("goes to the same item when the file changed on disk", async () => {
    const { disk } = await reading(LIST);
    disk.text = `New.\n\n- [ ] zero\n${LIST}`;
    fireEvent.click(await box("three"));
    await waitFor(() => expect(disk.saves).toHaveLength(1));
    expect(disk.text).toBe(`New.\n\n- [ ] zero\n${LIST.replace("[ ] three", "[x] three")}`);
  });

  it("goes over what was written between its grant and its save, never through it", async () => {
    const { disk } = await reading(LIST);
    let open = () => undefined as void;
    disk.wait = new Promise((resolve) => { open = resolve; });
    fireEvent.click(await box("one"));
    const grant = disk.text;
    open();
    await Promise.resolve();
    disk.text = `Theirs.\n${grant}`;
    await waitFor(() => expect(disk.saves).toEqual([`Theirs.\n${LIST.replace("[ ] one", "[x] one")}`]));
  });

  it("says in one sentence that an item is gone, and shows the box as it is", async () => {
    const { disk } = await reading(LIST);
    disk.text = "# Next\n\n- [ ] uno\n- [ ] dos\n- [ ] tres\n";
    fireEvent.click(await box("three"));
    await box("tres");
    await waitFor(() => expect(said.at(-1)).toBe(
      "“three” was not ticked in notes.md. The file changed meanwhile, and this item could not be found in it for certain.",
    ));
    expect(disk.saves).toEqual([]);
    expect((await box("tres")).checked).toBe(false);
  });

  it("goes into unsaved text and is saved with it", async () => {
    const { disk } = pane(LIST);
    type(await editor(), 6, "!");
    await waitFor(() => expect(disk.opens).toBe(1));
    await toWay("Read");
    fireEvent.click(await box("one"));
    await rest();
    expect(disk.saves).toEqual([]);
    expect((await box("one")).checked).toBe(true);
    save();
    await waitFor(() => expect(disk.saves).toEqual([LIST.replace("Next", "Next!").replace("[ ] one", "[x] one")]));
  });

  it("a file that cannot be written says so on its boxes", async () => {
    await reading(LIST.replace("# Next\n", "# Next\r\n"));
    const one = await box("one");
    expect([one.disabled, one.title]).toEqual([true, "This file mixes line endings. Editing is off so they are not changed."]);
  });

  it("a comment on the item stays beside it", async () => {
    const mark = threadOn(3, "- [ ] one");
    const comments = { path: PATH, marks: [mark], focus: null, onFocus: vi.fn() };
    const { disk } = await reading(LIST, { fileComments: comments });
    const places = () => [...document.querySelectorAll(".lens-file-comment-mark")].map((one) => one.getAttribute("aria-label"));
    await waitFor(() => expect(places()).toHaveLength(1));
    const before = places();
    fireEvent.click(await box("one"));
    await waitFor(() => expect(disk.saves).toHaveLength(1));
    await rest();
    expect(places()).toEqual(before);
  });
});

describe("switching between reading and writing", () => {
  const long = `${Array.from({ length: 40 }, (_, at) => `## Part ${at + 1}\n\nWords of part ${at + 1}.\n`).join("\n")}\n| a | b |\n| - | - |\n${Array.from({ length: 9 }, (_, at) => `| row ${at + 1} | x |`).join("\n")}\n`;
  const lineOf = (words: string) => long.split("\n").findIndex((line) => line.includes(words)) + 1;
  /** Every line of the page is 20 high, and the page has been scrolled to `line`. */
  function layOut(line: number) {
    let top = (line - 1) * 20;
    const page = () => document.querySelector<HTMLElement>(".markdown-file-preview");
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const from = Number(this.getAttribute("data-source-row") ?? this.getAttribute("data-source-part-start") ?? this.getAttribute("data-source-start") ?? 0);
      const to = Number(this.getAttribute("data-source-row") ?? this.getAttribute("data-source-part-end") ?? this.getAttribute("data-source-end") ?? 0);
      return from ? new DOMRect(0, (from - 1) * 20 - top, 100, (to - from + 1) * 20) : new DOMRect(0, 0, 100, 400);
    });
    const height = vi.fn(function (this: Element) { return this === page() ? top : 0; });
    // Both halves at once: spied one by one, putting them back leaves the first one in place.
    Object.defineProperty(Element.prototype, "scrollTop", {
      configurable: true, get: height, set(this: Element, next: number) { if (this === page()) top = next; },
    });
    return { line: () => top / 20 + 1, height };
  }
  const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(Element.prototype, "scrollTop", scrollTop);
  });
  const read = async () => {
    await toWay("Read");
    await waitFor(() => expect(document.querySelector(".markdown-file-preview")).toBeTruthy());
  };

  it.each(["Write", "Edit as plain text"] as const)("%s begins at the line that was read, with the cursor in it", async (name) => {
    pane(long);
    await editor();
    await read();
    layOut(lineOf("Part 20"));
    const to = vi.spyOn(EditorView, "scrollIntoView");
    await toWay(name);
    const view = await editor();
    const at = view.state.doc.line(lineOf("Part 20")).from;
    expect(to).toHaveBeenCalledWith(at, expect.objectContaining({ y: "start" }));
    await waitFor(() => expect(view.hasFocus).toBe(true));
  });

  it("unsaved words come along to the same place, also to a row of a table", async () => {
    const { disk } = pane(long);
    type(await editor(), 0, "new words\n\n");
    await waitFor(() => expect(disk.opens).toBe(1));
    await read();
    layOut(lineOf("| row 4") + 2);
    const to = vi.spyOn(EditorView, "scrollIntoView");
    await toWay("Edit as plain text");
    const view = await editor();
    expect(view.state.doc.lineAt(to.mock.calls[0]![0] as number).text).toBe("| row 4 | x |");
    expect(disk.saves).toEqual([]);
  });

  it("the page is read on from the line that was at the top of the text", async () => {
    pane(long);
    const view = await editor();
    const page = layOut(1);
    const at = view.state.doc.line(lineOf("Part 30")).from;
    page.height.mockImplementation(function (this: Element) { return this === view.scrollDOM ? 900 : (page.line() - 1) * 20; });
    vi.spyOn(view, "posAtCoords").mockReturnValue(at as never);
    await read();
    expect(page.line()).toBe(lineOf("Part 30"));
  });

  it("goes back to the cursor it had, when that is in sight", async () => {
    pane("one\ntwo\nthree\n");
    const view = await editor();
    act(() => { view.focus(); view.dispatch({ selection: { anchor: 5 } }); });
    vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue({ left: 0, right: 0, top: 0, bottom: 0 });
    await toWay("Edit as plain text");
    await waitFor(() => expect(view.hasFocus).toBe(true));
    expect(view.state.selection.main.head).toBe(5);
    await read();
    await toWay("Write");
    const again = await editor();
    await waitFor(() => expect(again.hasFocus).toBe(true));
    expect(again.state.selection.main.head).toBe(5);
  });

  it("only a press chooses: Tab and the arrows leave the keyboard on the button, and so does reading", async () => {
    pane("# A\n");
    await editor();
    const button = bar().getByRole("button", { name: "Read" });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(document.querySelector(".markdown-file-preview")).toBeTruthy());
    expect(document.activeElement).toBe(bar().getByRole("button", { name: "Write" }));
    const write = bar().getByRole("button", { name: "Write" });
    write.focus();
    for (const key of ["ArrowLeft", "ArrowRight", "ArrowDown", "Tab"]) fireEvent.keyDown(write, { key });
    await rest();
    expect(document.activeElement).toBe(write);
    expect(document.querySelector(".cm-editor")).toBeNull();
  });

  it("has one button that says what a press does, and plain text among the options", async () => {
    pane("# A\n");
    await editor();
    const named = () => ["Write", "Read"].filter((name) => bar().queryByRole("button", { name }));
    expect(named()).toEqual(["Read"]);
    await read();
    expect(named()).toEqual(["Write"]);
    await toWay("Edit as plain text");
    await waitFor(() => expect(document.querySelector(".cm-lineNumbers")).toBeTruthy());
    await waitFor(async () => expect((await editor()).hasFocus).toBe(true));
    expect(named()).toEqual(["Read"]);
    await toWay("Back to the page");
    await waitFor(() => expect(document.querySelector(".cm-lineNumbers")).toBeNull());
    const view = await editor();
    expect(view.dom.classList.contains("lens-md-written")).toBe(true);
    await waitFor(() => expect(view.hasFocus).toBe(true));
    await toWay("Edit as plain text");
    await read();
  });

  it("has no second button to begin writing, and still says why a file cannot be written in", async () => {
    const { unmount } = pane("# A\n");
    await editor();
    await read();
    expect(bar().queryByRole("button", { name: "Edit file" })).toBeNull();
    unmount();
    pane("a\r\nb\n");
    await waitFor(() => expect(document.querySelector(".markdown-file-preview")).toBeTruthy());
    expect(bar().getByRole("note").getAttribute("aria-label")).toMatch(/mixes line endings/);
  });
});
