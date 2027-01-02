// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { useContext, type ComponentProps } from "react";
import { FileViewer, type FilesBarControls, type FilesRailControls } from "./FileViewer";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { NO_WALK } from "@/ui/workbench/listPane/PaneWalk";
import { USUAL_WIDTHS, type ListPaneState } from "@/ui/workbench/listPane/useListPane";
import { ReviewNoteDraftContext, type ReviewNoteDraftStore } from "./review/reviewDraftContext";
import type { WorkspaceFileReadResult } from "@/lib/types";

const read = (path: string): WorkspaceFileReadResult => ({
  path, contents: "# Notes\n", lines: 2, tokens: 3, size_bytes: 8, truncated: false, binary: false,
});
const pane = (wide: boolean): ListPaneState => ({
  wide, place: "shut", tab: { id: "files", label: "Files" }, hosted: false, shown: false, visited: false, widths: USUAL_WIDTHS,
  setWidth: vi.fn(), show: vi.fn(), hide: vi.fn(), leave: vi.fn(), toggle: vi.fn(),
});
const controls = (bar: Partial<FilesBarControls> = {}): FilesRailControls => ({
  browsing: false, allFilesPane: null, onShowAllFiles: vi.fn(), onUp: vi.fn(), upDisabled: false,
  upLabel: "Show this file in All files", folderPath: "/repo", onSubmitFolderPath: vi.fn(),
  bar: { pane: pane(false), list: null, onFind: vi.fn(), onNew: vi.fn(), onRename: vi.fn(), onOpenPath: vi.fn(), walk: NO_WALK, ...bar },
});
type Props = ComponentProps<typeof FileViewer>;
// Any text file: a Markdown file is written in at once, see markdown/writing.test.tsx.
const file = read("/repo/docs/notes.txt");
function viewerProps(props: Partial<Props> = {}): Props {
  return {
    file, activePath: file.path, openPaths: [file.path, "/repo/b.ts"], loading: false, error: null, treeOpen: false,
    onToggleTree: vi.fn(), onSelectFile: vi.fn(), onCloseFile: vi.fn(), onOpenPath: vi.fn(),
    filesRail: controls(), canEditFile: true, onSaveFile: vi.fn(async (_binding, contents) => ({ ...file, contents })),
    onOpenFileEdit: async (target) => ({ writer: "workspace", path: target.path, grantId: "grant", baseContents: target.contents }),
    onOpenWorkspaceFileEdit: async (target) => ({ writer: "workspace", path: target.path, grantId: "next", baseContents: target.contents }),
    ...props,
  };
}
function show(props: Partial<Props> = {}) {
  const all = viewerProps(props);
  return { ...render(<FileViewer {...all} />), props: all };
}
const bar = () => within(screen.getByRole("toolbar", { name: "File" }));
const more = () => fireEvent.click(bar().getByRole("button", { name: "More" }));
async function type(container: HTMLElement) {
  fireEvent.click(bar().getByRole("button", { name: "Edit file" }));
  await waitFor(() => expect(container.querySelector('.cm-content[contenteditable="true"]')).toBeTruthy());
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
  act(() => view.dispatch({ changes: { from: 0, insert: "new " }, userEvent: "input" }));
  await waitFor(() => expect(bar().getByRole("button", { name: "Save" })).toBeTruthy());
}

describe("the bar of the Files pane", () => {
  beforeAll(() => { Range.prototype.getClientRects = () => [] as unknown as DOMRectList; });
  afterEach(cleanup);

  it("stands in place of the tabs, the path strip, the mode bar and the status line", () => {
    const { container } = show();
    expect(container.querySelector(".file-preview-tabs, .files-path-strip, .file-mode-bar, .file-preview-status-bar")).toBeNull();
    expect(screen.queryByRole("group", { name: "File mode" })).toBeNull();
    expect(bar().getByRole("button", { name: "notes.txt" })).toBeTruthy();
    expect(bar().queryByRole("button", { name: "docs" })).toBeNull();
  });

  it("with room it also names the folder and has Comments", () => {
    const onToggleComments = vi.fn();
    show({ filesRail: controls({ pane: pane(true) }), onToggleComments, commentCount: 2 });
    expect(bar().getByRole("button", { name: "docs" })).toBeTruthy();
    fireEvent.click(bar().getByRole("button", { name: "Comments (2)" }));
    expect(onToggleComments).toHaveBeenCalledOnce();
  });

  it("has one button that is Edit, then Done, then Save, and one press writes and goes on", async () => {
    const { container, props } = show();
    fireEvent.click(bar().getByRole("button", { name: "Edit file" }));
    await waitFor(() => expect(bar().getByRole("button", { name: "Done" })).toBeTruthy());
    expect(container.querySelector(".file-edit-bar")).toBeNull();
    await waitFor(() => expect(container.querySelector('.cm-content[contenteditable="true"]')).toBeTruthy());
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    act(() => view.dispatch({ changes: { from: 0, insert: "new " }, userEvent: "input" }));
    await waitFor(() => expect(bar().queryByRole("button", { name: "Done" })).toBeNull());
    fireEvent.click(bar().getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bar().getByRole("button", { name: "Done" })).toBeTruthy());
    expect(vi.mocked(props.onSaveFile!).mock.calls.map((call) => call[1])).toEqual(["new # Notes\n"]);
    expect(screen.queryByRole("button", { name: "Save file" })).toBeNull();
    expect(container.querySelector('.cm-content[contenteditable="true"]')).toBeTruthy();
  });

  it("asks before it writes over a file that is known to have changed on disk", async () => {
    const { container, props, rerender } = show();
    await type(container);
    rerender(<FileViewer {...props} file={{ ...file, contents: "# Changed\n" }} />);
    fireEvent.click(bar().getByRole("button", { name: "Save" }));
    expect(props.onSaveFile).not.toHaveBeenCalled();
    expect(screen.getByText("It changed on disk since you opened it.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    await waitFor(() => expect(props.onSaveFile).toHaveBeenCalledOnce());
  });

  it("shows a refused save in the strip and keeps the text", async () => {
    const { container, props } = show({ onSaveFile: vi.fn(async () => { throw new Error("notes.txt changed on disk. Your text is still here."); }) });
    await type(container);
    fireEvent.click(bar().getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/changed on disk/);
    expect(props.onSaveFile).toHaveBeenCalledOnce();
    expect(container.querySelector(".cm-content")!.textContent).toContain("new # Notes");
    expect(bar().getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(false);
  });

  it("lists the open files under the name, and unsaved text guards the way to another", async () => {
    const { container, props } = show();
    await type(container);
    fireEvent.click(bar().getByRole("button", { name: "notes.txt" }));
    const names = within(screen.getByRole("dialog", { name: "Open files" }));
    expect(names.getByRole("img", { name: "Not saved" })).toBeTruthy();
    fireEvent.click(names.getByRole("button", { name: "b.ts" }));
    expect(props.onSelectFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Discard & open b.ts" }));
    await waitFor(() => expect(props.onSelectFile).toHaveBeenCalledExactlyOnceWith("/repo/b.ts"));
  });

  it("renames only once unsaved text is saved or discarded", async () => {
    const rail = controls();
    const { container } = show({ filesRail: rail });
    await type(container);
    more();
    fireEvent.click(screen.getByRole("button", { name: /^Rename/ }));
    expect(rail.bar!.onRename).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Discard & rename" }));
    await waitFor(() => expect(rail.bar!.onRename).toHaveBeenCalledExactlyOnceWith(file.path));
  });

  it("keeps everything else under More", () => {
    const page = { ...file, path: "/repo/docs/page.html" };
    show({
      file: page, activePath: page.path, openPaths: [page.path],
      onToggleComments: vi.fn(), commentCount: 1, onOpenDefault: vi.fn(), onCreateFile: vi.fn(),
      hasFileVersions: () => true, onOpenFileVersions: vi.fn(), syncedPaths: new Set([page.path]), onRemoveFromContext: vi.fn(),
      ownerControl: <button type="button">Owner docs-keeper</button>, previewPlacement: "auto", onSelectPreviewPlacement: vi.fn(),
    });
    more();
    const menu = within(screen.getByRole("dialog", { name: "More" }));
    for (const name of [
      "Show the text", /^Comments/, "Earlier versions", /^Find in the file/, /^Rename/, /^Full path/, "Copy the path",
      "Show in the list", "Open in another program", "New file in another folder…", "Owner docs-keeper",
      "Remove from the agent's files", /^Close the file/,
    ]) expect(menu.getByRole("button", { name })).toBeTruthy();
    expect(menu.getAllByRole("radio")).toHaveLength(4);
    expect(menu.getByText(/2 lines, 3 tokens/)).toBeTruthy();
  });

  it("opens More when the owner is asked for from elsewhere", () => {
    const { rerender, props } = show({ ownerControl: <button type="button">Owner nobody</button> });
    expect(screen.queryByRole("button", { name: "Owner nobody" })).toBeNull();
    rerender(<FileViewer {...props} ownerPickerOpen />);
    expect(screen.getByRole("button", { name: "Owner nobody" })).toBeTruthy();
  });

  it("answers Ctrl+L, Ctrl+P and F2 from the frame, and refuses a path that is not one", () => {
    const rail = controls();
    const { container } = render(
      <SurfaceFrame frameKey="files" placement="split" title="Files" policy={() => ({ placement: "split", title: "Files", handlers: {} })}>
        <FileViewer {...viewerProps({ filesRail: rail })} />
      </SurfaceFrame>,
    );
    const frame = container.querySelector<HTMLElement>(".lens-surface-frame")!;
    fireEvent.keyDown(frame, { key: "p", ctrlKey: true });
    expect(rail.bar!.onFind).toHaveBeenCalledOnce();
    fireEvent.keyDown(frame, { key: "F2" });
    expect(rail.bar!.onRename).toHaveBeenCalledExactlyOnceWith(file.path);
    fireEvent.keyDown(frame, { key: "l", ctrlKey: true });
    const field = within(container).getByRole<HTMLInputElement>("textbox", { name: "Full path" });
    expect([document.activeElement === field, field.value]).toEqual([true, file.path]);
    fireEvent.change(field, { target: { value: "other.md" } });
    fireEvent.submit(field.form!);
    expect(within(container).getByRole("alert").textContent).toBe("Enter an absolute path.");
    fireEvent.change(field, { target: { value: "/repo/other.md" } });
    fireEvent.submit(field.form!);
    expect(rail.onSubmitFolderPath).toHaveBeenCalledExactlyOnceWith("/repo/other.md");
    expect(within(container).queryByRole("textbox", { name: "Full path" })).toBeNull();
  });

  it("walks with its own buttons and Alt with the arrows, never while a path is typed", () => {
    const back = vi.fn();
    const { container } = render(
      <SurfaceFrame frameKey="files" placement="split" title="Files" policy={() => ({ placement: "split", title: "Files", handlers: {} })}>
        <FileViewer {...viewerProps({ filesRail: controls({ walk: { back, forward: null } }) })} />
      </SurfaceFrame>,
    );
    expect(bar().getByRole<HTMLButtonElement>("button", { name: "Forward" }).disabled).toBe(true);
    fireEvent.click(bar().getByRole("button", { name: "Back" }));
    const name = bar().getByTitle(file.path);
    fireEvent.keyDown(name, { key: "ArrowLeft", altKey: true });
    expect(back).toHaveBeenCalledTimes(2);
    // With no step left the key is still not for the window around it.
    expect(fireEvent.keyDown(name, { key: "ArrowRight", altKey: true })).toBe(false);
    fireEvent.click(bar().getByRole("button", { name: "Full path" }));
    fireEvent.keyDown(within(container).getByRole("textbox", { name: "Full path" }), { key: "ArrowLeft", altKey: true });
    expect(back).toHaveBeenCalledTimes(2);
  });

  it.each([["small", false], ["large", true]])("shows the full path from its button and from the empty part of the bar: %s", (_size, wide) => {
    const rail = controls({ pane: pane(wide) });
    const { container } = show({ filesRail: rail, onToggleComments: vi.fn() });
    const field = () => bar().queryByRole<HTMLInputElement>("textbox", { name: "Full path" });
    fireEvent.click(bar().getByRole("button", { name: "Full path" }));
    expect([document.activeElement === field(), field()!.value, field()!.selectionEnd]).toEqual([true, file.path, file.path.length]);
    // The path has the bar to itself.
    expect(bar().queryByRole("button", { name: "Edit file" })).toBeNull();
    expect(bar().queryByRole("button", { name: "Comments" })).toBeNull();
    fireEvent.keyDown(field()!, { key: "Escape" });
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(bar().getByRole("button", { name: "Full path" }));
    fireEvent.click(container.querySelector(".files-bar-where")!);
    fireEvent.change(field()!, { target: { value: "~/notes/plan.md " } });
    fireEvent.submit(field()!.form!);
    expect(rail.onSubmitFolderPath).toHaveBeenCalledExactlyOnceWith("~/notes/plan.md");
    fireEvent.click(bar().getByRole("button", { name: "notes.txt" }));
    expect(field()).toBeNull();
  });

  it("has Send at the foot of the comments, and above the file while they are shut", () => {
    const send = <button type="button">Send 1 comment to @reviewer</button>;
    const rail = controls({ pane: pane(true) });
    const { container, props, rerender } = show({
      filesRail: rail, onToggleComments: vi.fn(), ownershipBar: send, commentsPane: <p>Which pier?</p>, commentsOpen: true,
      commentsFoot: <p>Also waiting in b.ts</p>,
    });
    const aside = within(screen.getByRole("complementary", { name: "Comments" }));
    expect(aside.getByRole("button", { name: /^Send/ })).toBeTruthy();
    expect(aside.getByText("Also waiting in b.ts")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Send/ })).toHaveLength(1);
    rerender(<FileViewer {...props} commentsPane={null} commentsOpen={false} />);
    expect(container.querySelector(".list-pane-aside")).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Send/ })).toHaveLength(1);
  });

  describe("a table file", () => {
    const crew = { ...read("/repo/crew.csv"), contents: 'name,role\r\n"Ada, sr",captain\r\nBen,cook\r\n' };
    const open = (props: Partial<Props> = {}) => show({ file: crew, activePath: crew.path, openPaths: [crew.path], ...props });
    const cell = (name: string) => screen.getByRole<HTMLTextAreaElement>("textbox", { name });
    const choose = (name: string) => { more(); fireEvent.click(screen.getByRole("button", { name })); };

    it("is edited as a table and saved with everything else as it was", async () => {
      const { container, props } = open();
      expect(within(screen.getByRole("table", { name: "crew.csv" })).getByText("Ada, sr")).toBeTruthy();
      fireEvent.click(bar().getByRole("button", { name: "Edit file" }));
      await waitFor(() => expect(cell("role, row 2")).toBeTruthy());
      fireEvent.change(cell("role, row 2"), { target: { value: 'cook, "acting"' } });
      // The text shows the same unsaved change, and the table takes it back again.
      choose("Show the text");
      await waitFor(() => expect(container.querySelector(".cm-content")?.textContent).toContain('Ben,"cook, ""acting"""'));
      choose("Show the table");
      expect(cell("role, row 2").value).toBe('cook, "acting"');
      fireEvent.click(bar().getByRole("button", { name: "Save" }));
      await waitFor(() => expect(props.onSaveFile).toHaveBeenCalledOnce());
      expect(vi.mocked(props.onSaveFile!).mock.calls[0]![1]).toBe('name,role\r\n"Ada, sr",captain\r\nBen,"cook, ""acting"""\r\n');
    });

    it("stays text where it cannot be a table, and says why", async () => {
      const { container } = open({ file: { ...crew, contents: 'a,b\n1,"open\n' } });
      await waitFor(() => expect(container.querySelector(".cm-content")).toBeTruthy());
      more();
      const row = screen.getByRole<HTMLButtonElement>("button", { name: "Show the table" });
      expect([row.disabled, row.title]).toEqual([true, "A quote in line 2 is never closed."]);
    });

    it("is only text on a phone, as before, and when the file is cut short", async () => {
      for (const props of [{ filesRail: { ...controls(), bar: undefined } }, { file: { ...crew, truncated: true } }]) {
        const { container, unmount } = open(props);
        await waitFor(() => expect(container.querySelector(".cm-content")).toBeTruthy());
        expect(screen.queryByRole("table")).toBeNull();
        unmount();
      }
    });
  });

  describe("the tools over a file that is looked at", () => {
    const dock = (name: string) => within(screen.getByRole("toolbar", { name }));
    const seen = (path: string) => ({ file: { ...read(path), contents: "", binary: true }, activePath: path, openPaths: [path] });

    it("zooms a picture, and Note opens the review with its own tools in the same place", async () => {
      window.lensElectron = { readWorkspaceImageDataUrl: async () => "data:image/png;base64,AAAA" } as unknown as typeof window.lensElectron;
      let kept: ReviewNoteDraftStore | null = null;
      const Review = () => {
        kept = useContext(ReviewNoteDraftContext);
        return null;
      };
      const zoomTo = vi.fn();
      show({
        ...seen("/repo/pier.png"),
        renderReview: (_file, _kind, tools) => (
          <><Review />{tools?.({ kind: "image", tool: "note", choose: vi.fn(), zoom: 1, zoomTo, versions: [], version: 1, show: vi.fn(), busy: false })}</>
        ),
      });
      const picture = await screen.findByAltText("pier.png");
      Object.defineProperty(picture, "naturalWidth", { value: 800 });
      fireEvent.load(picture);
      const look = () => dock("Tools for the picture");
      expect(look().getByRole("button", { name: "Look" }).getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(look().getByRole("button", { name: "Larger" }));
      expect(look().getByRole("button", { name: "125%. Fit again" })).toBeTruthy();
      expect(picture.style.width).toBe("1000px");
      fireEvent.click(look().getByRole("button", { name: "125%. Fit again" }));
      expect(picture.style.width).toBe("");
      fireEvent.click(look().getByRole("button", { name: "Note" }));
      expect(screen.queryByAltText("pier.png")).toBeNull();
      expect(look().getByRole("button", { name: "Note" }).getAttribute("aria-pressed")).toBe("true");
      expect(look().queryByRole("button", { name: "Edit text" })).toBeNull();
      fireEvent.click(look().getByRole("button", { name: "Smaller" }));
      expect(zoomTo).toHaveBeenCalledExactlyOnceWith(0.8);
      // A note half written stays while somebody only looks.
      kept!.set({ draft: null, composerTexts: { a: "The rope" } });
      fireEvent.click(look().getByRole("button", { name: "Look" }));
      expect(await screen.findByAltText("pier.png")).toBeTruthy();
      fireEvent.click(look().getByRole("button", { name: "Note" }));
      expect(kept!.get()?.composerTexts).toEqual({ a: "The rope" });
      delete window.lensElectron;
    });

    it("shows a page as wide as a phone and back, and has no tools while the page is edited", async () => {
      const page = { ...read("/repo/harbour.html"), contents: "<h1>Harbour</h1>" };
      const { container } = show({ file: page, activePath: page.path, openPaths: [page.path], renderReview: () => null });
      const tools = dock("Tools for the page");
      fireEvent.click(tools.getByRole("button", { name: "Phone" }));
      expect(container.querySelector("[data-phone-width]")).toBeTruthy();
      fireEvent.click(tools.getByRole("button", { name: "Desktop" }));
      expect(container.querySelector("[data-phone-width]")).toBeNull();
      fireEvent.click(bar().getByRole("button", { name: "Edit file" }));
      await waitFor(() => expect(screen.queryByRole("toolbar", { name: "Tools for the page" })).toBeNull());
    });

    it("has the PDF tools under the page, and every other one behind the last button", async () => {
      show(seen("/repo/handbook.pdf"));
      await screen.findByRole("toolbar", { name: "Tools for the PDF" }, { timeout: 5000 });
      const tools = dock("Tools for the PDF");
      for (const name of ["Select", "Select text", "Select an area", "Highlight", "Add text", "Draw", "Sign", "Smaller", "Larger"]) {
        expect(tools.getByRole("button", { name })).toBeTruthy();
      }
      expect(bar().queryByRole("button", { name: "PDF tools" })).toBeNull();
      const more = tools.getByRole("button", { name: "PDF tools", expanded: false });
      fireEvent.click(more);
      const all = dock("PDF editing tools");
      for (const name of ["Pages", "Whiteout", "Undo", "Redo", /^History/, "More PDF edit tools", "Pin PDF tools"]) {
        expect(all.getByRole("button", { name })).toBeTruthy();
      }
      expect(all.getByRole("searchbox", { name: "Find in PDF" })).toBeTruthy();
      expect(all.getByRole("group", { name: "Highlight color" })).toBeTruthy();
      expect(more.getAttribute("aria-expanded")).toBe("true");
    });
  });

  it("says why a file cannot be edited in place of Edit", () => {
    show({ file: { ...file, truncated: true } });
    expect(bar().getByRole("note").getAttribute("aria-label")).toMatch(/^Read-only\. File is truncated/);
    expect(bar().queryByRole("button", { name: "Edit file" })).toBeNull();
  });

  it("with nothing open offers the ways on", () => {
    const rail = controls({ pane: pane(true) });
    show({ file: null, activePath: null, openPaths: [], filesRail: rail });
    expect(screen.getByRole("heading", { name: "Nothing open" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open a file" }));
    expect(rail.bar!.onFind).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "New file" }));
    expect(rail.bar!.onNew).toHaveBeenCalledOnce();
  });

  it("supports Home and End navigation in Files menus and keeps PathField open on window blur", () => {
    show();
    more();
    const menu = screen.getByRole("dialog", { name: "More" });
    const rows = [...menu.querySelectorAll<HTMLButtonElement>("[data-files-menu-row]:not(:disabled)")];
    expect(rows.length).toBeGreaterThan(2);
    rows[1]!.focus();
    fireEvent.keyDown(rows[1]!, { key: "End" });
    expect(document.activeElement).toBe(rows[rows.length - 1]);
    fireEvent.keyDown(rows[rows.length - 1]!, { key: "Home" });
    expect(document.activeElement).toBe(rows[0]);
    fireEvent.keyDown(menu, { key: "Escape" });

    fireEvent.click(bar().getByRole("button", { name: "Full path" }));
    const pathInput = screen.getByRole("textbox", { name: "Full path" }) as HTMLInputElement;
    fireEvent.change(pathInput, { target: { value: "/repo/docs/draft.txt" } });
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      fireEvent.blur(pathInput);
      expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Full path" }).value).toBe("/repo/docs/draft.txt");
    } finally {
      hasFocus.mockRestore();
    }
  });
});
