// @vitest-environment jsdom
// Line comments in the Files code view, through the real viewer and editor:
// new comments are placed only on the saved file's text, a mark opens its
// thread by identity, marks keep the user's unsaved edits, and a thread
// requested from the change log opens in source mode.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import type { WorkspaceFileReadResult } from "@/lib/types";
import type { CommentThreadView } from "@/ports/comments/CommentsPort";
import type { FileCommentFocus, FileReaderComments } from "@/ui/features/comments/fileReader";
import type { FileCommentMark } from "@/ui/features/comments/useFileComments";
import { lineThreadsNow, setLineChoice } from "@/ui/features/editor/features/lineComments";
import { CODE_LINE_REFUSALS } from "@/ui/features/comments/codeLineComments";
import { FileViewer } from "./FileViewer";

const baseProps = {
  openPaths: [],
  loading: false,
  error: null,
  treeOpen: false,
  onToggleTree: vi.fn(),
  onSelectFile: vi.fn(),
  onCloseFile: vi.fn(),
};

function fileOf(path: string, contents: string): WorkspaceFileReadResult {
  return {
    path, contents, lines: contents.split("\n").length, tokens: 10, size_bytes: contents.length, binary: false,
    ...({ [["trunca", "ted"].join("")]: false } as object),
  } as WorkspaceFileReadResult;
}

function mark(path: string, alias: string, startLine: number, endLine = startLine): FileCommentMark {
  return {
    thread: {
      id: alias, alias, state: "open",
      location: {
        path, startLine, endLine, block: "code", anchor: "x", state: "placed",
        placedStartLine: startLine, placedEndLine: endLine, changeAlias: null,
      },
    } as CommentThreadView,
    latest: null,
  };
}

function hostFor(path: string, marks: readonly FileCommentMark[], focus: FileCommentFocus | null = null) {
  const onFocus = vi.fn();
  const host: FileReaderComments = { path, marks, focus, onFocus };
  return { host, onFocus };
}

async function editorView(container: HTMLElement): Promise<EditorView> {
  let view: EditorView | null = null;
  await waitFor(() => {
    const dom = container.querySelector<HTMLElement>(".cm-editor");
    view = dom ? EditorView.findFromDOM(dom) : null;
    expect(view).not.toBeNull();
  });
  return view!;
}

// Every edit here opens on the workspace route with the displayed text as its baseline.
const openFileEdit = async (target: WorkspaceFileReadResult) => ({
  writer: "workspace" as const,
  path: target.path,
  grantId: `grant:${target.path}`,
  baseContents: target.contents,
});

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
});
afterEach(() => cleanup());

describe("comments on selected text in a Markdown file's source view", () => {
  // Owner, 2026-11-25: selecting text and commenting on exactly that selection works in the source view too.
  it("selected text offers a comment on its own lines with the text as its words, one line or several", async () => {
    const PATH = "/repo/docs/design.md";
    const SAVED = ["## 10. Questions", "", "**Q1. After-receipt notes.**", "Question: keep both, or only the Gateway?", "- a. Only the Gateway."].join("\n");
    const { host, onFocus } = hostFor(PATH, []);
    const { container } = render(
      <FileViewer {...baseProps} activePath={PATH} openPaths={[PATH]} file={fileOf(PATH, SAVED)} fileComments={host} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Switch to source view" }));
    const view = await editorView(container);
    const { doc } = view.state;
    act(() => view.dispatch({
      selection: { anchor: doc.line(4).from + 10, head: doc.line(4).from + 19 }, userEvent: "select.pointer",
    }));
    fireEvent.click(await waitFor(() => container.querySelector<HTMLButtonElement>(".cm-lens-line-comment-add")!));
    expect(onFocus.mock.lastCall![0]).toMatchObject({
      kind: "place", path: PATH, exact: true, intent: "create", block: { start: 4, end: 4, kind: "block" },
      placement: { startLine: 4, endLine: 4, block: "block", anchor: SAVED.split("\n")[3], quote: "keep both" },
    });
    act(() => view.dispatch({
      selection: { anchor: doc.line(3).from + 2, head: doc.line(5).from + 6 }, userEvent: "select.pointer",
    }));
    fireEvent.click(container.querySelector<HTMLButtonElement>(".cm-lens-line-comment-add")!);
    expect(onFocus.mock.lastCall![0]).toMatchObject({
      placement: { startLine: 3, endLine: 5, anchor: SAVED.split("\n").slice(2, 5).join("\n"), quote: doc.sliceString(doc.line(3).from + 2, doc.line(5).from + 6) },
    });
  });
});

describe("code line comments in the Files view", () => {
  const PATH = "/repo/app.ts";
  const SAVED = ["const a = 1;", "const b = 2;", "", "export { a, b };"].join("\n");

  it("while the draft differs from the saved file, new comments are off; a mark still opens its saved thread", async () => {
    const file = fileOf(PATH, SAVED);
    const marks = [mark(PATH, "TH-1", 2)];
    const { host, onFocus } = hostFor(PATH, marks);
    const { container, rerender } = render(
      <FileViewer {...baseProps} activePath={PATH} openPaths={[PATH]} file={file} fileComments={host}
        canEditFile onOpenFileEdit={openFileEdit} onSaveFile={vi.fn(async () => file)} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Edit file" }));
    await waitFor(() => expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true"));
    const view = await editorView(container);
    // An unsaved line with text that was never in the file.
    act(() => view.dispatch({ changes: { from: 0, insert: "const unsaved = 0;\n" }, userEvent: "input" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(false));
    act(() => view.dispatch({ effects: setLineChoice.of({ anchor: 1, head: 1 }) }));
    const add = await waitFor(() => {
      const control = container.querySelector<HTMLButtonElement>(".cm-lens-line-comment-add");
      expect(control?.getAttribute("aria-disabled")).toBe("true");
      return control!;
    });
    expect(add.title).toBe("Save the file to comment on its lines");
    fireEvent.click(add);
    expect(onFocus).not.toHaveBeenCalled();

    // The thread's mark moved with the inserted line (draft line 3)...
    expect(lineThreadsNow(view.state)[0]!.start).toBe(3);
    // ...and stays there when the host re-renders with a new focus object.
    rerender(
      <FileViewer {...baseProps} activePath={PATH} openPaths={[PATH]} file={file}
        fileComments={{ ...host, focus: { kind: "changes", path: PATH } }}
        canEditFile onOpenFileEdit={openFileEdit} onSaveFile={vi.fn(async () => file)} />,
    );
    expect(lineThreadsNow(view.state)[0]!.start).toBe(3);
    // Its mark opens the thread where it is in the saved file (line 2).
    fireEvent.click(container.querySelector<HTMLButtonElement>(".cm-lens-line-comment-mark")!);
    expect(onFocus).toHaveBeenCalledTimes(1);
    expect(onFocus.mock.calls[0]![0]).toMatchObject({
      kind: "place", path: PATH, exact: true, threadAlias: "TH-1",
      block: { start: 2, end: 2 }, placement: { startLine: 2, endLine: 2, anchor: "const b = 2;" },
    });
  });

  it("while editing, a refresh of the saved file (no typing) makes what is shown differ: comments are refused", async () => {
    const alpha = fileOf(PATH, "alpha\nsecond");
    const onSourceBlock = vi.fn();
    const { host, onFocus } = hostFor(PATH, []);
    const props = {
      ...baseProps, activePath: PATH, openPaths: [PATH], canEditFile: true,
      onOpenFileEdit: openFileEdit, onSaveFile: vi.fn(async () => alpha),
    };
    const { container, rerender } = render(
      <FileViewer {...props} file={alpha} fileComments={{ ...host, onSourceBlock }} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Edit file" }));
    await waitFor(() => expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true"));
    const view = await editorView(container);
    // The same path is refreshed to "beta" on disk; the editor keeps showing alpha.
    rerender(<FileViewer {...props} file={fileOf(PATH, "beta\nsecond")} fileComments={{ ...host, onSourceBlock }} />);
    expect(view.state.doc.line(1).text).toBe("alpha");
    act(() => view.dispatch({ effects: setLineChoice.of({ anchor: 1, head: 1 }) }));
    const add = await waitFor(() => {
      const control = container.querySelector<HTMLButtonElement>(".cm-lens-line-comment-add");
      expect(control?.getAttribute("aria-disabled")).toBe("true");
      return control!;
    });
    expect(add.title).toBe(CODE_LINE_REFUSALS.changedOnDisk);
    fireEvent.click(add);
    expect(onFocus).not.toHaveBeenCalled();
    // A panel opened earlier hears the same refusal (checked again at save).
    expect(onSourceBlock).toHaveBeenLastCalledWith(CODE_LINE_REFUSALS.changedOnDisk);
  });

  it("a new comment is placed on the saved file's exact lines", async () => {
    const file = fileOf(PATH, SAVED);
    const { host, onFocus } = hostFor(PATH, []);
    const { container } = render(
      <FileViewer {...baseProps} activePath={PATH} openPaths={[PATH]} file={file} fileComments={host} />,
    );
    const view = await editorView(container);
    act(() => view.dispatch({ effects: setLineChoice.of({ anchor: 3, head: 4 }) }));
    fireEvent.click(container.querySelector<HTMLButtonElement>(".cm-lens-line-comment-add")!);
    expect(onFocus.mock.calls[0]![0]).toMatchObject({
      kind: "place", exact: true, placement: { startLine: 3, endLine: 4, anchor: "\nexport { a, b };" },
    });
  });

  it("a thread asked for by the change log opens in source mode (code and Markdown source)", async () => {
    const file = fileOf(PATH, SAVED);
    const { host, onFocus } = hostFor(PATH, [mark(PATH, "TH-4", 4)], { kind: "thread", path: PATH, threadAlias: "TH-4" });
    render(<FileViewer {...baseProps} activePath={PATH} openPaths={[PATH]} file={file} fileComments={host} />);
    await waitFor(() => expect(onFocus).toHaveBeenCalled());
    expect(onFocus.mock.calls[0]![0]).toMatchObject({
      kind: "place", path: PATH, threadAlias: "TH-4", block: { start: 4, end: 4, kind: "code" },
      placement: { anchor: "export { a, b };" },
    });

    cleanup();
    const MD = "/repo/plan.md";
    const markdown = fileOf(MD, "# Plan\n\nShip it.\n");
    const md = hostFor(MD, [mark(MD, "TH-5", 3)], { kind: "thread", path: MD, threadAlias: "TH-5" });
    render(<FileViewer {...baseProps} activePath={MD} openPaths={[MD]} file={markdown} fileComments={md.host} />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to source view" }));
    await waitFor(() => expect(md.onFocus.mock.calls.at(-1)?.[0]).toMatchObject({
      kind: "place", exact: true, threadAlias: "TH-5", block: { start: 3, end: 3, kind: "block" }, placement: { anchor: "Ship it." },
    }));
  });
});
