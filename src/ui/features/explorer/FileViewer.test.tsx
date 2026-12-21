// @vitest-environment jsdom
import { vi, describe, it, expect, afterEach, beforeAll } from "vitest";
import { act, fireEvent, render, screen, cleanup, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import type { ComponentProps } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { FileViewer } from "./FileViewer";
import { PhoneDrawerContext } from "@/ui/workbench/layout/PhoneDrawerContext";
import { SurfaceFrameContext } from "@/ui/workbench/frame/surfaceHeader";
import { readFileSync } from "node:fs";
import { subscribeUserActions, type UserActionFact } from "@/stores/userActions";

const baseProps = {
  file: null,
  openPaths: [],
  activePath: null,
  loading: false,
  error: null,
  treeOpen: false,
  onToggleTree: vi.fn(),
  onSelectFile: vi.fn(),
  onCloseFile: vi.fn(),
};

describe("FileViewer skeleton", () => {
  beforeAll(() => {
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  });
  afterEach(() => { cleanup(); });

  it("shows doc skeleton when loading a file", () => {
    render(<FileViewer {...baseProps} loading={true} />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("status").getAttribute("aria-label")).toBe("Loading file");
  });

  it("shows a failed read with a way to read it again, not a skeleton", () => {
    const onOpenPath = vi.fn();
    render(
      <FileViewer
        {...baseProps}
        activePath="/repo/missing.md"
        error="No such file: /repo/missing.md"
        onOpenPath={onOpenPath}
      />,
    );
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("Could not open file")).toBeTruthy();
    expect(screen.getByText("No such file: /repo/missing.md")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onOpenPath).toHaveBeenCalledWith("/repo/missing.md");
  });

  it("does not show skeleton when not loading", () => {
    render(<FileViewer {...baseProps} loading={false} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("Open a file")).toBeTruthy();
    expect(screen.queryByText("No file selected")).toBeNull();
    expect(screen.queryByText("No file")).toBeNull();
  });

  it("keeps typed paths available when there is no system chooser", () => {
    const onOpenPath = vi.fn();
    render(<FileViewer {...baseProps} loading={false} onOpenPath={onOpenPath} />);
    fireEvent.click(screen.getByRole("button", { name: "Enter file path" }));
    const input = screen.getByRole("textbox", { name: "File path" });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "/repo/notes.md" } });
    fireEvent.submit(input.closest("form")!);
    expect(onOpenPath).toHaveBeenCalledWith("/repo/notes.md");
  });

  it("Open file uses the chooser and sends its selected path to the normal file opener", async () => {
    const onOpenPath = vi.fn();
    const onChooseFile = vi.fn(async () => "/repo/my file.md ");
    render(<FileViewer {...baseProps} onOpenPath={onOpenPath} onChooseFile={onChooseFile} />);
    fireEvent.click(screen.getByRole("button", { name: "Open file" }));
    await waitFor(() => expect(onOpenPath).toHaveBeenCalledWith("/repo/my file.md "));
    expect(onChooseFile).toHaveBeenCalledTimes(1);
  });

  it("Cancel opens nothing; an unavailable chooser explains the path fallback", async () => {
    const onOpenPath = vi.fn();
    const onChooseFile = vi.fn<() => Promise<string | null | undefined>>()
      .mockResolvedValueOnce(null).mockResolvedValueOnce(undefined);
    render(<FileViewer {...baseProps} onOpenPath={onOpenPath} onChooseFile={onChooseFile} />);
    const open = screen.getByRole<HTMLButtonElement>("button", { name: "Open file" });
    fireEvent.click(open);
    await waitFor(() => expect(open.disabled).toBe(false));
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(open);
    expect((await screen.findByRole("status")).textContent).toContain("File chooser unavailable");
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "File path" }));
    expect(onOpenPath).not.toHaveBeenCalled();
  });

  it("does not open a dialog result after moving on to another file visit", async () => {
    const onOpenPath = vi.fn();
    let choose!: (path: string) => void;
    const onChooseFile = () => new Promise<string>((resolve) => { choose = resolve; });
    const view = render(<FileViewer {...baseProps} fileVisit={1} onOpenPath={onOpenPath} onChooseFile={onChooseFile} />);
    fireEvent.click(screen.getByRole("button", { name: "Open file" }));
    view.rerender(<FileViewer {...baseProps} fileVisit={2} onOpenPath={onOpenPath} onChooseFile={onChooseFile} />);
    await act(async () => choose("/repo/from-old-visit.md"));
    expect(onOpenPath).not.toHaveBeenCalled();
  });

  it("New file opens only the file the native chooser created and starts editing that file", async () => {
    const created = fileResult("/repo/new.txt");
    const onOpenPath = vi.fn();
    const onOpenFileEdit = vi.fn(async () => ({
      path: created.path, grantId: "new-file-grant", baseContents: created.contents, writer: "workspace" as const,
    }));
    const onSaveFile = vi.fn(async () => created);
    const onCreateFile = vi.fn(async () => ({ status: "created" as const, path: created.path }));
    const view = render(<FileViewer {...baseProps} fileVisit={3} canEditFile onOpenPath={onOpenPath}
      onOpenFileEdit={onOpenFileEdit} onSaveFile={onSaveFile} onCreateFile={onCreateFile} />);
    fireEvent.click(screen.getByRole("button", { name: "New file" }));
    await waitFor(() => expect(onOpenPath).toHaveBeenCalledExactlyOnceWith(created.path));
    expect(onOpenFileEdit).not.toHaveBeenCalled();
    view.rerender(<FileViewer {...baseProps} file={created} activePath={created.path} fileVisit={4}
      canEditFile onOpenPath={onOpenPath} onOpenFileEdit={onOpenFileEdit} onSaveFile={onSaveFile} onCreateFile={onCreateFile} />);
    await waitFor(() => expect(onOpenFileEdit).toHaveBeenCalledTimes(1));
  });

  it("New file does not open an existing path or apply a late result to another visit", async () => {
    const onOpenPath = vi.fn();
    let complete!: (value: { status: "created"; path: string }) => void;
    const onCreateFile = vi.fn<NonNullable<ComponentProps<typeof FileViewer>["onCreateFile"]>>()
      .mockResolvedValueOnce({ status: "exists" })
      .mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    const view = render(<FileViewer {...baseProps} onOpenPath={onOpenPath} onCreateFile={onCreateFile} fileVisit={1} />);
    fireEvent.click(screen.getByRole("button", { name: "New file" }));
    expect((await screen.findByRole("status")).textContent).toContain("already exists");
    fireEvent.click(screen.getByRole("button", { name: "New file" }));
    view.rerender(<FileViewer {...baseProps} onOpenPath={onOpenPath} onCreateFile={onCreateFile} fileVisit={2} />);
    await act(async () => complete({ status: "created", path: "/repo/not-this-visit.txt" }));
    expect(onOpenPath).not.toHaveBeenCalled();
  });

  it("does not hide a save confirmation behind Browse Files", async () => {
    const file = fileResult("/repo/notes.ts");
    const onBrowseFiles = vi.fn();
    const onBrowsingBlockedChange = vi.fn();
    const onSaveFile = vi.fn(async () => file);
    const { container } = render(
      <FileViewer
        {...baseProps}
        file={file}
        openPaths={[file.path]}
        activePath={file.path}
        canEditFile
        onBrowseFiles={onBrowseFiles}
        onBrowsingBlockedChange={onBrowsingBlockedChange}
        onOpenFileEdit={async () => ({
          writer: "workspace",
          path: file.path,
          grantId: "active-workspace-edit",
          baseContents: file.contents,
        })}
        onSaveFile={onSaveFile}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() => expect(container.querySelector('.cm-content[contenteditable="true"]')).toBeTruthy());
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    act(() => view.dispatch({ changes: { from: 0, insert: "unsaved " }, userEvent: "input" }));
    const browse = screen.getByRole<HTMLButtonElement>("button", { name: "Browse Files" });
    await waitFor(() => expect(browse.disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(screen.getByRole("button", { name: "Save file" })).toBeTruthy();
    expect(browse.disabled).toBe(true);
    expect(onBrowsingBlockedChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(browse);
    expect(onBrowseFiles).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(browse.disabled).toBe(false);
    expect(onBrowsingBlockedChange).toHaveBeenLastCalledWith(false);
    expect(onSaveFile).not.toHaveBeenCalled();
  });

  it("exposes file tabs as native tab roles", () => {
    render(
      <FileViewer
        {...baseProps}
        file={{
          path: "/repo/report.md",
          contents: "# Report",
          lines: 1,
          tokens: 2,
          size_bytes: 8,
          truncated: false,
          binary: false,
        }}
        openPaths={["/repo/report.md"]}
        activePath="/repo/report.md"
      />,
    );

    expect(
      screen.getByRole("tab", { name: /report.md/i }).getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("keeps multiple files as independently selectable tabs", () => {
    const onSelectFile = vi.fn();
    render(
      <FileViewer
        {...baseProps}
        file={{
          path: "/repo/first.md",
          contents: "# First",
          lines: 1,
          tokens: 2,
          size_bytes: 7,
          truncated: false,
          binary: false,
        }}
        openPaths={["/repo/first.md", "/repo/second.ts"]}
        activePath="/repo/first.md"
        onSelectFile={onSelectFile}
      />,
    );

    expect(screen.getAllByRole("tab")).toHaveLength(2);
    fireEvent.click(screen.getByRole("tab", { name: /second.ts/i }));
    expect(onSelectFile).toHaveBeenCalledWith("/repo/second.ts");
  });

  it.each(["inactive file", "strip action"])("routes Ctrl+W from the %s to its file", (focus) => {
    const paths = ["/repo/a.ts", "/repo/b.ts", "/repo/c.ts"];
    const onCloseFile = vi.fn();
    render(<FileViewer {...baseProps} file={fileResult(paths[1]!)} activePath={paths[1]!}
      openPaths={paths} onCloseFile={onCloseFile} onNewTab={vi.fn()} />);
    const target = focus === "inactive file" ? screen.getByRole("tab", { name: /c\.ts/ })
      : screen.getByRole("button", { name: "New file tab" });
    target.focus();
    fireEvent.keyDown(target, { key: "w", ctrlKey: true });
    expect(onCloseFile).toHaveBeenCalledExactlyOnceWith(paths[focus === "inactive file" ? 2 : 1]);
  });

  it("reveals the whole selected file tab including its close button", () => {
    const paths = ["/repo/a.ts", "/repo/a-long-file-name-for-review.pptx"];
    const props = { ...baseProps, openPaths: paths, onNewTab: vi.fn() };
    const view = render(<FileViewer {...props} activePath={paths[0]!} file={fileResult(paths[0]!)} />);
    const shell = screen.getByRole("button", { name: "Close a-long-file-name-for-review.pptx" }).parentElement!;
    const reveal = vi.fn();
    shell.scrollIntoView = reveal;
    view.rerender(<FileViewer {...props} activePath={paths[1]!} file={fileResult(paths[1]!)} />);
    expect(reveal).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
  });

  it("keeps close controls inside active tab shells and the add action in the strip", () => {
    const files = [fileResult("/repo/a.ts"), fileResult("/repo/b.ts")];
    render(
      <FileViewer
        {...baseProps}
        activePath="/repo/a.ts"
        file={files[0]}
        openPaths={files.map((file) => file.path)}
        onNewTab={vi.fn()}
      />,
    );

    const strip = screen.getByRole("tablist", { name: "Open files" });
    expect(within(strip).getAllByRole("tab")).toHaveLength(2);
    expect(strip.lastElementChild).toBe(
      screen.getByRole("button", { name: "New file tab" }),
    );
    expect(
      screen
        .getByRole("button", { name: "Close a.ts" })
        .parentElement?.getAttribute("data-active"),
    ).toBe("true");
  });

  it("opens a focused path draft without discarding existing file tabs", () => {
    const onNewTab = vi.fn();
    const onSelectFile = vi.fn();
    const onCloseFile = vi.fn();
    const files = [
      {
        path: "/repo/first.md",
        contents: "# First",
        lines: 1,
        tokens: 2,
        size_bytes: 7,
        truncated: false,
        binary: false,
      },
      {
        path: "/repo/second.ts",
        contents: "export {};",
        lines: 1,
        tokens: 2,
        size_bytes: 10,
        truncated: false,
        binary: false,
      },
    ];
    const view = render(
      <FileViewer
        {...baseProps}
        file={files[0]}
        openPaths={files.map((file) => file.path)}
        activePath="/repo/first.md"
        onSelectFile={onSelectFile}
        onCloseFile={onCloseFile}
        onNewTab={onNewTab}
      />,
    );

    const add = screen.getByRole("button", { name: "New file tab" });
    expect(add.getAttribute("title")).toBe("New file tab");
    fireEvent.click(add);
    expect(onNewTab).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(onSelectFile).not.toHaveBeenCalled();
    expect(onCloseFile).not.toHaveBeenCalled();

    view.rerender(
      <FileViewer
        {...baseProps}
        file={null}
        openPaths={files.map((file) => file.path)}
        activePath={null}
        onSelectFile={onSelectFile}
        onCloseFile={onCloseFile}
        newFileTabActive
        onNewTab={onNewTab}
      />,
    );

    const pathInput = screen.getByRole("textbox", { name: "File path" });
    expect((pathInput as HTMLInputElement).value).toBe("");
    expect(document.activeElement).toBe(pathInput);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(
      screen.getAllByRole("tab").every((tab) => tab.getAttribute("aria-selected") === "false"),
    ).toBe(true);
  });

  it("places one canonical editable path row below the file tabs", () => {
    const onOpenDefault = vi.fn(async () => undefined);
    const { container } = render(
      <FileViewer
        {...baseProps}
        file={{
          path: "/repo/report.md",
          contents: "# Report",
          lines: 1,
          tokens: 2,
          size_bytes: 8,
          truncated: false,
          binary: false,
        }}
        openPaths={[]}
        activePath="/repo/report.md"
        onOpenDefault={onOpenDefault}
      />,
    );

    const preview = container.querySelector(".file-preview");
    expect(preview?.querySelectorAll('.file-path-bar input[aria-label="File path"]'))
      .toHaveLength(1);
    expect(Array.from(preview?.children ?? []).slice(0, 2).map((element) => element.className))
      .toEqual([
        "file-preview-tabs lens-tab-strip",
        "file-path-bar",
      ]);
    expect(container.querySelector(".file-preview-header")).toBeNull();
    expect(screen.getByRole("button", { name: "Copy file path" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Open file in default application" }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Open file in default application" }),
    );
    expect(onOpenDefault).toHaveBeenCalledWith("/repo/report.md");
  });

  it("renders pdf files with the Files pdf.js viewer", async () => {
    render(
      <FileViewer
        {...baseProps}
        file={{
          path: "/repo/report.pdf",
          contents: "",
          lines: 0,
          tokens: 0,
          size_bytes: 0,
          truncated: false,
          binary: true,
        }}
        openPaths={[]}
        activePath="/repo/report.pdf"
      />,
    );

    const tools = await screen.findByRole("button", { name: "PDF tools", expanded: false }, { timeout: 5000 });
    fireEvent.click(tools);
    expect(screen.getByText("pdf.js viewer")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Pin PDF tools" }));
    expect(screen.getByRole("button", { name: "Pin PDF tools", pressed: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close PDF tools" }));
    expect(tools.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByLabelText("report.pdf first page")).toBeTruthy();
  });

  it("renders image files as the actual image instead of a pending stub", async () => {
    const readWorkspaceImageDataUrl = vi
      .fn()
      .mockResolvedValue("data:image/png;base64,AAAA");
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: { readWorkspaceImageDataUrl },
    });

    render(
      <FileViewer
        {...baseProps}
        file={{
          path: "/tmp/egregore-lens/attachments/proof.png",
          contents: "",
          lines: 0,
          tokens: 0,
          size_bytes: 128,
          binary: true,
        } as WorkspaceFileReadResult}
        openPaths={[]}
        activePath="/tmp/egregore-lens/attachments/proof.png"
      />,
    );

    await waitFor(() => {
      expect(readWorkspaceImageDataUrl).toHaveBeenCalledWith(
        "/tmp/egregore-lens/attachments/proof.png",
      );
    });
    expect((await screen.findByAltText("proof.png")).getAttribute("src")).toBe(
      "data:image/png;base64,AAAA",
    );
    expect(screen.queryByText("image viewer pending")).toBeNull();
  });

  it("gives html files the same preview and source modes as markdown", async () => {
    const { container } = render(
      <FileViewer
        {...baseProps}
        file={{
          path: "/repo/index.html",
          contents: "<h1>Hello</h1>",
          lines: 1,
          tokens: 3,
          size_bytes: 14,
          truncated: false,
          binary: false,
        }}
        openPaths={[]}
        activePath="/repo/index.html"
      />,
    );

    expect(screen.getByTitle("index.html HTML preview")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch to source view" }));
    await waitFor(() => expect(container.querySelector(".cm-content")?.textContent).toBe("<h1>Hello</h1>"));
  });

  it("renders markdown files through the shared themeable markdown surface", () => {
    const { container } = render(
      <FileViewer
        {...baseProps}
        file={{
          path: "/repo/theme.md",
          contents: "# Theme\n\n[Link](https://example.com) and `code`.",
          lines: 3,
          tokens: 8,
          size_bytes: 48,
          truncated: false,
          binary: false,
        }}
        openPaths={[]}
        activePath="/repo/theme.md"
      />,
    );

    const preview = container.querySelector(".markdown-file-preview");
    expect(preview?.classList.contains("markdown-body")).toBe(true);
    expect(preview?.querySelector("h1")?.textContent).toBe("Theme");
    expect(preview?.querySelector("code")?.textContent).toBe("code");
  });

  it("opens absolute paths from the shared path bar and keeps invalid paths inline", () => {
    const onOpenPath = vi.fn();
    render(<FileViewer {...baseProps} onOpenPath={onOpenPath} />);

    const pathInput = screen.getByRole("textbox", { name: "File path" });
    fireEvent.change(pathInput, { target: { value: "relative.md" } });
    fireEvent.submit(pathInput.closest("form")!);
    expect(screen.getByText("Enter an absolute path.")).toBeTruthy();
    expect(onOpenPath).not.toHaveBeenCalled();

    fireEvent.change(pathInput, { target: { value: "/repo/report.pdf" } });
    fireEvent.submit(pathInput.closest("form")!);
    expect(onOpenPath).toHaveBeenCalledWith("/repo/report.pdf");
  });

  it("lists tracked localhost processes when provided", () => {
    render(
      <FileViewer
        {...baseProps}
        localhostEntries={[
          {
            port: 5173,
            owner: "agent",
            purpose: "vite preview",
            pid: 1234,
          },
        ]}
      />,
    );

    expect(screen.getByText("Localhost tracker")).toBeTruthy();
    expect(screen.getByText(":5173")).toBeTruthy();
    expect(screen.getByText("agent")).toBeTruthy();
    expect(screen.getByText("vite preview")).toBeTruthy();
  });

  it("gives the temporary file-history chooser the whole preview surface", () => {
    const { container } = render(
      <FileViewer
        {...baseProps}
        sidePaneOpen
        versionHistoryOpen
        treePane={<aside className="file-version-rail">History</aside>}
      />,
    );

    const body = container.querySelector(".file-preview-body");
    expect(body?.getAttribute("data-version-history-open")).toBe("true");
    expect(body?.querySelector(":scope > .file-version-rail")?.textContent).toBe(
      "History",
    );
  });

  it("keeps CodeMirror read-only until the user explicitly enters edit mode", async () => {
    const file = {
      path: "/repo/app.ts",
      contents: "export const answer = 42;",
      lines: 1,
      tokens: 6,
      size_bytes: 25,
      ...({ [["trunca", "ted"].join("")]: false } as object),
      binary: false,
    } as WorkspaceFileReadResult;
    const { container } = render(
      <FileViewer
        {...baseProps}
        activePath={file.path}
        canEditFile
        file={file}
        fileEditWriter="workspace"
        onOpenFileEdit={vi.fn(async (target: WorkspaceFileReadResult) => ({
          writer: "workspace" as const,
          path: target.path,
          grantId: "grant-1",
          baseContents: target.contents,
        }))}
        onSaveFile={vi.fn(async () => file)}
        openPaths={[file.path]}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('.cm-content')?.getAttribute("contenteditable"))
        .toBe("false");
    });
    const edit = screen.getByRole("button", { name: "Edit file" }) as HTMLButtonElement;
    // No session needed: the workspace edit is offered and says where it saves.
    expect(edit.disabled).toBe(false);
    expect(edit.title).toBe("Edit file (saves to the file on disk)");
    fireEvent.click(edit);
    await waitFor(() => {
      expect(container.querySelector('.cm-content')?.getAttribute("contenteditable"))
        .toBe("true");
    });
    expect(screen.getByText("Editing app.ts")).toBeTruthy();
    expect(screen.getByText("On disk").getAttribute("data-file-edit-writer")).toBe("workspace");
    expect(
      (screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Discard edits" }));
    await waitFor(() => {
      expect(container.querySelector('.cm-content')?.getAttribute("contenteditable"))
        .toBe("false");
    });
  });
});

describe("FileViewer edit writer and save lock", () => {
  beforeAll(() => {
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  });
  afterEach(() => { cleanup(); });

  const file = {
    path: "/repo/notes.md",
    contents: "# Notes",
    lines: 1,
    tokens: 2,
    size_bytes: 7,
    ...({ [["trunca", "ted"].join("")]: false } as object),
    binary: false,
  } as WorkspaceFileReadResult;
  const workspace = async (target: WorkspaceFileReadResult) => ({
    writer: "workspace" as const,
    path: target.path,
    grantId: "grant-1",
    baseContents: target.contents,
  });

  it("asks before editing on disk when the chat's file manager cannot be confirmed", async () => {
    const unknown = Object.assign(new Error("Lens could not confirm whether this chat's file manager is running."), {
      code: "native_unknown",
    });
    const onOpenWorkspaceFileEdit = vi.fn(workspace);
    const { container } = render(
      <FileViewer
        {...baseProps}
        activePath={file.path}
        canEditFile
        file={file}
        fileEditWriter={null}
        onOpenFileEdit={vi.fn(async () => { throw unknown; })}
        onOpenWorkspaceFileEdit={onOpenWorkspaceFileEdit}
        onSaveFile={vi.fn(async () => file)}
        openPaths={[file.path]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    const choice = await screen.findByRole("button", { name: "Edit on disk" });
    expect(onOpenWorkspaceFileEdit).not.toHaveBeenCalled();
    fireEvent.click(choice);
    await waitFor(() => {
      expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
    });
    expect(onOpenWorkspaceFileEdit).toHaveBeenCalledTimes(1);
    expect(screen.getByText("On disk")).toBeTruthy();
  });

  // Reviewer's sequence, verbatim; assertions marked INVERTED replace his broken-outcome ones.
  it("blocks a chat retry while the disk choice is opening, so the disk intent completes as its own save", async () => {
    let opened!:(value:Awaited<ReturnType<typeof workspace>>)=>void;
    const onOpenWorkspaceFileEdit=()=>new Promise<Awaited<ReturnType<typeof workspace>>>(r=>{opened=r});
    let saved!:(value:WorkspaceFileReadResult)=>void;
    const onSaveFile=vi.fn().mockRejectedValueOnce(new Error("chat refused")).mockImplementationOnce(()=>new Promise<WorkspaceFileReadResult>(r=>{saved=r}));
    const facts:UserActionFact[]=[];const stop=subscribeUserActions(f=>facts.push(f));
    const pane=render(<FileViewer {...baseProps} activePath={file.path} canEditFile file={file} onOpenFileEdit={async()=>({writer:"session",sessionId:"S",path:file.path,baseContents:file.contents})} onOpenWorkspaceFileEdit={onOpenWorkspaceFileEdit} onSaveFile={onSaveFile} openPaths={[file.path]}/>);
    fireEvent.click(screen.getByRole("button",{name:"Edit file"}));
    await waitFor(()=>expect(pane.container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true"));
    const editor=EditorView.findFromDOM(pane.container.querySelector<HTMLElement>(".cm-editor")!)!;
    act(()=>editor.dispatch({changes:{from:7,insert:" unsaved draft"},userEvent:"input"}));
    fireEvent.click(screen.getByRole("button",{name:"Save changes"}));fireEvent.click(screen.getByRole("button",{name:"Save file"}));
    fireEvent.click(await screen.findByRole("button",{name:"Save on disk instead"}));
    fireEvent.click(screen.getByRole("button",{name:"Save changes"}));fireEvent.click(screen.getByRole("button",{name:"Save file"}));
    await act(async()=>opened(await workspace(file)));
    expect(screen.getByText("On disk")).toBeTruthy();
    // INVERTED: the chat retry clicked during the disk choice was not dispatched.
    expect(onSaveFile).toHaveBeenCalledTimes(1);
    // SEQUENCE CHANGE: saved(file) -> saved?.(file). The chat retry is never
    // dispatched now, so no resolver for it exists.
    await act(async()=>saved?.(file));
    // INVERTED: was "no edit bar" (the chat retry closed the disk edit). The disk
    // edit is still waiting for its own confirmation...
    expect(screen.getByText("Save changes to notes.md?")).toBeTruthy();
    expect(facts.filter(f=>f.details?.mode==="workspace").map(f=>f.phase)).toEqual(["intent"]);
    // ...and completes as its own action (an addition after his sequence).
    fireEvent.click(screen.getByRole("button",{name:"Save file"}));
    await waitFor(()=>expect(onSaveFile).toHaveBeenCalledTimes(2));
    await act(async()=>saved(file));
    await waitFor(()=>expect(screen.queryByText("Save changes to notes.md?")).toBeNull());
    expect(onSaveFile.mock.calls[1]![0]).toMatchObject({writer:"workspace"});
    expect(facts.filter(f=>f.details?.mode==="workspace").map(f=>f.phase)).toEqual(["intent","started","succeeded"]);stop();
  });
  // Reviewer's sequence, verbatim; assertions marked INVERTED replace his broken-outcome ones.
  it("keeps the draft when a save fails while history is visible, and shows it again on Current", async () => {
    let reject!:(e:Error)=>void;
    const onSaveFile=vi.fn(()=>new Promise<WorkspaceFileReadResult>((_r,j)=>{reject=j}));
    const props={...baseProps,activePath:file.path,canEditFile:true,file,fileEditWriter:"session" as const,onOpenFileEdit:async()=>({writer:"session" as const,sessionId:"S",path:file.path,baseContents:file.contents}),onSaveFile,openPaths:[file.path]};
    const pane=render(<FileViewer {...props}/>);
    fireEvent.click(screen.getByRole("button",{name:"Edit file"}));
    await waitFor(()=>expect(pane.container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true"));
    const editor=EditorView.findFromDOM(pane.container.querySelector<HTMLElement>(".cm-editor")!)!;
    act(()=>editor.dispatch({changes:{from:7,insert:" unsaved draft"},userEvent:"input"}));
    fireEvent.click(screen.getByRole("button",{name:"Save changes"}));fireEvent.click(screen.getByRole("button",{name:"Save file"}));
    pane.rerender(<FileViewer {...props} versionPreview={{item:{} as never,result:{exists:true} as never,file:{...file,contents:"earlier version"}}}/>);
    await act(async()=>reject(new Error("disk full")));
    pane.rerender(<FileViewer {...props}/>);
    // INVERTED: were "no edit bar", "# Notes" and no alert.
    expect(screen.getByText("Editing notes.md")).toBeTruthy();
    await waitFor(()=>expect(pane.container.querySelector(".cm-content")?.textContent).toBe("# Notes unsaved draft"));
    expect(screen.getByRole("alert").textContent).toContain("disk full");
  });
  it("makes the editor read-only from Save file until the save settles", async () => {
    let finish: (value: WorkspaceFileReadResult) => void = () => {};
    const onSaveFile = vi.fn(
      () => new Promise<WorkspaceFileReadResult>((resolve) => { finish = resolve; }),
    );
    const { container } = render(
      <FileViewer
        {...baseProps}
        activePath={file.path}
        canEditFile
        file={file}
        fileEditWriter="workspace"
        onOpenFileEdit={vi.fn(workspace)}
        onSaveFile={onSaveFile}
        openPaths={[file.path]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() => {
      expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
    });
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!);
    expect(view).toBeTruthy();
    act(() => view!.dispatch({ changes: { from: 7, insert: " edited" }, userEvent: "input" }));
    await waitFor(() => {
      expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    await waitFor(() => {
      expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
    });
    finish({ ...file, contents: "# Notes edited" });
    await waitFor(() => expect(screen.queryByText("Editing notes.md")).toBeNull());
  });
});

describe("FileViewer stale draft from another pane owner", () => {
  async function startDraft(){
    const file=fileResult("/repo/from-owner-A.ts");
    const props={...baseProps,file,canEditFile:true,activePath:file.path,openPaths:[file.path],fileEditOwner:"owner-A",fileVisit:1,
      onOpenFileEdit:vi.fn(async()=>({writer:"workspace" as const,path:file.path,grantId:"grant-A",baseContents:file.contents,owner:"owner-A"})),onSaveFile:vi.fn(async()=>file)};
    const pane=render(<FileViewer {...props}/>);
    fireEvent.click(screen.getByRole("button",{name:"Edit file"}));
    await waitFor(()=>expect(pane.container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true"));
    const editor=EditorView.findFromDOM(pane.container.querySelector<HTMLElement>(".cm-editor")!)!;
    act(()=>editor.dispatch({changes:{from:0,to:file.contents.length,insert:"text that exists only in the draft"},userEvent:"input"}));
    return {pane,props};
  }
  // Reviewer's sequence; assertions marked INVERTED replace his broken-outcome ones. One
  // SEQUENCE CHANGE: the old owner's "Edit on disk" no longer exists to click, so
  // the new owner presses "Edit file" instead.
  it("the retired banner of a draft whose save is in flight offers Copy but not Discard until it settles",async()=>{
    const file=fileResult("/repo/in-flight.ts");
    let finish!:(error:Error)=>void;
    const onSaveFile=vi.fn(()=>new Promise<WorkspaceFileReadResult>((_resolve,reject)=>{finish=reject;}));
    const props={...baseProps,file,canEditFile:true,activePath:file.path,openPaths:[file.path],fileVisit:1,
      onOpenFileEdit:vi.fn(async()=>({writer:"workspace" as const,path:file.path,grantId:"g",baseContents:file.contents,owner:"owner-A"})),onSaveFile};
    const pane=render(<FileViewer {...props} fileEditOwner="owner-A"/>);
    fireEvent.click(screen.getByRole("button",{name:"Edit file"}));
    await waitFor(()=>expect(pane.container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true"));
    const editor=EditorView.findFromDOM(pane.container.querySelector<HTMLElement>(".cm-editor")!)!;
    act(()=>editor.dispatch({changes:{from:0,insert:"in flight "},userEvent:"input"}));
    fireEvent.click(screen.getByRole("button",{name:"Save changes"}));fireEvent.click(screen.getByRole("button",{name:"Save file"}));
    pane.rerender(<FileViewer {...props} fileEditOwner="owner-B" fileVisit={2}/>);
    expect((screen.getByRole("button",{name:"Discard kept text"}) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button",{name:"Copy kept text"}) as HTMLButtonElement).disabled).toBe(false);
    await act(async()=>finish(new Error("disk full")));
    await waitFor(()=>expect((screen.getByRole("button",{name:"Discard kept text"}) as HTMLButtonElement).disabled).toBe(false));
  });
  it("an old owner's unknown-native offer is retired; the new chat's Edit selects its own writer",async()=>{
    const file=fileResult("/repo/service.ts");
    const oldOpen=vi.fn(async()=>{throw Object.assign(new Error("unknown native"),{code:"native_unknown"})});
    const newOpen=vi.fn(async()=>({writer:"session" as const,sessionId:"S2",owner:"visit-S2",path:file.path,baseContents:file.contents}));
    const disk=vi.fn(async()=>({writer:"workspace" as const,owner:"visit-S2",path:file.path,baseContents:file.contents,grantId:"g2"}));
    const props={...baseProps,file,activePath:file.path,openPaths:[file.path],canEditFile:true,onSaveFile:vi.fn(async()=>file),onOpenWorkspaceFileEdit:disk};
    const pane=render(<FileViewer {...props} fileEditOwner="visit-S1" fileVisit={1} onOpenFileEdit={oldOpen}/>);
    fireEvent.click(screen.getByRole("button",{name:"Edit file"}));await screen.findByRole("button",{name:"Edit on disk"});
    pane.rerender(<FileViewer {...props} file={null} activePath={null} openPaths={[]} fileEditOwner="visit-S2" fileVisit={2} onOpenFileEdit={newOpen}/>);
    pane.rerender(<FileViewer {...props} fileEditOwner="visit-S2" fileVisit={3} onOpenFileEdit={newOpen}/>);
    // INVERTED: the S1 offer was clickable here.
    expect(screen.queryByRole("button",{name:"Edit on disk"})).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"Edit file"}));
    // INVERTED: was "On disk" with the disk opener called once and S2's opener never.
    await waitFor(()=>expect(screen.getByText("Through chat")).toBeTruthy());
    expect(disk).not.toHaveBeenCalled();expect(newOpen).toHaveBeenCalledTimes(1);
  });
  // Reviewer's sequence, verbatim; assertions marked INVERTED replace his broken-outcome ones.
  it("an earlier owner's draft stays recoverable with no file or another file open, and does not block editing",async()=>{
    const {pane,props}=await startDraft();const other=fileResult("/repo/current-owner-B.ts");
    pane.rerender(<FileViewer {...props} fileEditOwner="owner-B" fileVisit={2} file={null} openPaths={[]} activePath={null}/>);
    // INVERTED: was no Copy control with no file open.
    expect(screen.getByRole("button",{name:"Copy kept text"})).toBeTruthy();
    expect(screen.getByText(/from-owner-A\.ts/)).toBeTruthy();
    pane.rerender(<FileViewer {...props} fileEditOwner="owner-B" fileVisit={3} file={other} openPaths={[other.path]} activePath={other.path}/>);
    // INVERTED: Edit was disabled; Copy and Discard were absent.
    expect((screen.getByRole("button",{name:"Edit file"}) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole("button",{name:"Copy kept text"})).toBeTruthy();expect(screen.getByRole("button",{name:"Discard kept text"})).toBeTruthy();
    expect(props.onSaveFile).not.toHaveBeenCalled();
  });
  // Reviewer's sequence, verbatim; assertions marked INVERTED replace his broken-outcome ones.
  it("a truncated same-path preview under the new owner keeps the preserved draft recoverable",async()=>{
    const {pane,props}=await startDraft();const changed={...props.file,truncated:true,contents:"new snapshot"};
    pane.rerender(<FileViewer {...props} fileEditOwner="owner-B" fileVisit={2} file={changed}/>);
    // INVERTED: was no Copy control (the draft had been reset).
    expect(screen.getByRole("button",{name:"Copy kept text"})).toBeTruthy();
    pane.rerender(<FileViewer {...props} fileEditOwner="owner-B" fileVisit={3}/>);
    // INVERTED: was no Copy control after returning to the complete text.
    expect(screen.getByRole("button",{name:"Copy kept text"})).toBeTruthy();
    expect((screen.getByRole("button",{name:"Edit file"}) as HTMLButtonElement).disabled).toBe(false);
    expect(props.onSaveFile).not.toHaveBeenCalled();
  });
  beforeAll(() => {
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  });
  afterEach(() => { cleanup(); });

  it("keeps the other owner's text recoverable and lets the user discard it before a new edit", async () => {
    const file = {
      path: "/repo/notes.md", contents: "# Notes", lines: 1, tokens: 2, size_bytes: 7,
      ...({ [["trunca", "ted"].join("")]: false } as object), binary: false,
    } as WorkspaceFileReadResult;
    const onOpenFileEdit = vi.fn(async (target: WorkspaceFileReadResult) => ({
      writer: "workspace" as const, path: target.path, grantId: "g", baseContents: target.contents, owner: "pane-1",
    }));
    const props = { ...baseProps, activePath: file.path, canEditFile: true, file, fileEditWriter: "workspace" as const,
      onOpenFileEdit, onSaveFile: vi.fn(async () => file), openPaths: [file.path] };
    const pane = render(<FileViewer {...props} fileEditOwner="pane-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() => expect(pane.container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true"));
    const editor = EditorView.findFromDOM(pane.container.querySelector<HTMLElement>(".cm-editor")!)!;
    act(() => editor.dispatch({ changes: { from: 7, insert: " kept" }, userEvent: "input" }));
    pane.rerender(<FileViewer {...props} fileEditOwner="pane-2" />);
    expect(pane.container.querySelector('.cm-content[contenteditable="true"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Read mode" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Copy kept text" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Discard kept text" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Copy kept text" })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() => expect(onOpenFileEdit).toHaveBeenCalledTimes(2));
  });
});

function fileResult(path: string): WorkspaceFileReadResult {
  return {
    binary: false,
    contents: `contents:${path}`,
    lines: 1,
    path,
    size_bytes: path.length,
    tokens: 2,
    ...({ [["trunca", "ted"].join("")]: false } as object),
  } as WorkspaceFileReadResult;
}

describe("FileViewer markdown preview links", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("resolves relative/anchored local links, routes mockup links via mockupEntryPath, scrolls #heading links, and opens web links externally in Markdown preview", async () => {
    const explorer = await import("@/stores/workbench/explorer");
    const openMockup = await import("@/ui/workbench/routing/openMockup");
    const { LensRuntimeProvider } = await import("@/runtime");
    const openSpy = vi.spyOn(explorer, "requestExplorerFileOpen");
    const mockupSpy = vi.spyOn(openMockup, "openMockupInPane").mockReturnValue(true);
    const openDefaultApplication = vi.fn(async () => ({
      ok: true,
      target: "https://example.com/docs",
      command: ["shell.openExternal", "https://example.com/docs"],
    }));
    const runtime = {
      workspace: { openDefaultApplication },
    } as unknown as Parameters<typeof LensRuntimeProvider>[0]["runtime"];

    const markdownFile: WorkspaceFileReadResult = {
      ...fileResult("/repo/docs/project-workflow/index.md"),
      contents: [
        "## Contents",
        "",
        "- [Rel](./tickets.md)",
        "- [ParentAnchor](../other.md#status)",
        "- [AbsAnchor](/repo/docs/project-workflow/tickets.md#fields)",
        "- [Mockup](/home/operator/Downloads/temp/t1164-devices-mockups/devices-v1.html)",
        "- [SameDoc](#contents)",
        "- [Web](https://example.com/docs)",
      ].join("\n"),
    };

    render(
      <LensRuntimeProvider runtime={runtime}>
        <FileViewer
          {...baseProps}
          file={markdownFile}
          activePath={markdownFile.path}
          openPaths={[markdownFile.path]}
        />
      </LensRuntimeProvider>,
    );

    const relLink = await screen.findByRole("link", { name: "Rel" });
    const relClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    relLink.dispatchEvent(relClick);
    expect(relClick.defaultPrevented).toBe(true);
    expect(openSpy).toHaveBeenCalledWith("/repo/docs/project-workflow/tickets.md");

    openSpy.mockClear();
    const parentLink = screen.getByRole("link", { name: "ParentAnchor" });
    const parentClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    parentLink.dispatchEvent(parentClick);
    expect(parentClick.defaultPrevented).toBe(true);
    expect(openSpy).toHaveBeenCalledWith("/repo/docs/other.md");

    openSpy.mockClear();
    const absAnchorLink = screen.getByRole("link", { name: "AbsAnchor" });
    const absAnchorClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    absAnchorLink.dispatchEvent(absAnchorClick);
    expect(absAnchorClick.defaultPrevented).toBe(true);
    expect(openSpy).toHaveBeenCalledWith("/repo/docs/project-workflow/tickets.md");

    // Middle-click on local file chip must also preventDefault and open in Lens (never reload)
    openSpy.mockClear();
    const midClick = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    absAnchorLink.dispatchEvent(midClick);
    expect(midClick.defaultPrevented).toBe(true);
    expect(openSpy).toHaveBeenCalledWith("/repo/docs/project-workflow/tickets.md");

    // Mock-up .html link reuses openFileInApp -> mockupEntryPath -> openMockupInPane
    openSpy.mockClear();
    const mockupLink = screen.getByRole("link", { name: "Mockup" });
    const mockupClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    mockupLink.dispatchEvent(mockupClick);
    expect(mockupClick.defaultPrevented).toBe(true);
    expect(mockupSpy).toHaveBeenCalledWith(
      "/home/operator/Downloads/temp/t1164-devices-mockups/devices-v1.html",
    );
    expect(openSpy).not.toHaveBeenCalled();

    const sameDocLink = screen.getByRole("link", { name: "SameDoc" });
    expect(sameDocLink.getAttribute("target")).toBeNull();
    const heading = screen.getByRole("heading", { name: "Contents" });
    const scrollIntoView = vi.fn();
    heading.scrollIntoView = scrollIntoView;
    const sameDocClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    sameDocLink.dispatchEvent(sameDocClick);
    expect(sameDocClick.defaultPrevented).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    const webLink = screen.getByRole("link", { name: "Web" });
    const webClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    webLink.dispatchEvent(webClick);
    expect(webClick.defaultPrevented).toBe(true);
    expect(openDefaultApplication).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
  });
});

describe("FileViewer as the Files rail element (files-v5a)", () => {
  beforeAll(() => {
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  });
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  const rail = (overrides: Partial<import("./FileViewer").FilesRailControls> = {}) => ({
    browsing: false,
    allFilesPane: <section aria-label="Project files">tree</section>,
    onShowAllFiles: vi.fn(),
    onUp: vi.fn(),
    upDisabled: false,
    upLabel: "Show this file in All files",
    folderPath: "/repo",
    onSubmitFolderPath: vi.fn(),
    treeDrawerOpen: overrides.browsing ? undefined : false,
    ...overrides,
  });

  it("uses one Files drawer header, with the path, owner, format and comments in overflow", () => {
    const file = fileResult("/repo/notes.md");
    const close = vi.fn();
    const onToggleComments = vi.fn();
    const onOpenPath = vi.fn();
    const { container } = render(
      <PhoneDrawerContext.Provider value={close}>
        <FileViewer {...baseProps} file={file} activePath={file.path} openPaths={[file.path]}
          filesRail={rail()} onOpenPath={onOpenPath} onToggleComments={onToggleComments}
          ownerControl={<button type="button">Owner docs-keeper</button>} />
      </PhoneDrawerContext.Provider>,
    );
    expect(container.querySelectorAll('[data-phone-drawer-header="files"]')).toHaveLength(1);
    expect(container.querySelector(".file-mode-bar,.files-path-strip,.file-preview-status-bar")).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.getByRole("button", { name: "Copy file path" }).textContent).toBe("notes.md");
    expect(screen.getByRole("button", { name: "Read mode", pressed: true })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit file" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "File path" })).toBeNull();
    const options = screen.getByRole("button", { name: "File options" });
    fireEvent.click(options);
    expect(screen.getByRole("button", { name: "Owner docs-keeper" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Switch to source view" })).toBeTruthy();
    const path = screen.getByRole<HTMLInputElement>("textbox", { name: "File path" });
    expect(path.value).toBe(file.path);
    fireEvent.change(path, { target: { value: "/repo/other.md" } });
    fireEvent.submit(path.form!);
    expect(onOpenPath).toHaveBeenCalledExactlyOnceWith("/repo/other.md");
    expect(options.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(options);
    fireEvent.click(screen.getByRole("button", { name: "Comments" }));
    expect(onToggleComments).toHaveBeenCalledOnce();
    expect(options.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Close Files drawer" }));
    expect(close).toHaveBeenCalledOnce();
  });

  it("copies the full path from a long Files drawer title and reports denied clipboard access", async () => {
    const path = "/repo/a-long-markdown-filename.md";
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    try {
      render(
        <PhoneDrawerContext.Provider value={vi.fn()}>
          <FileViewer {...baseProps} file={fileResult(path)} activePath={path} openPaths={[path]} filesRail={rail()} />
        </PhoneDrawerContext.Provider>,
      );
      const title = screen.getByRole("button", { name: "Copy file path" });
      fireEvent.click(title);
      expect(writeText).toHaveBeenCalledExactlyOnceWith(path);
      expect(await screen.findByText("Path copied")).toBeTruthy();
      fireEvent.click(title);
      expect(await screen.findByText("Copy failed")).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps open files reachable from the Files drawer, including while browsing", () => {
    const file = fileResult("/repo/notes.md");
    const onSelectFile = vi.fn();
    const controls = rail();
    const drawer = (browsing: boolean) => (
      <PhoneDrawerContext.Provider value={vi.fn()}>
        <FileViewer {...baseProps} file={file} activePath={file.path}
          openPaths={browsing ? [file.path] : [file.path, "/repo/b.ts"]}
          filesRail={{ ...controls, browsing }} onSelectFile={onSelectFile} />
      </PhoneDrawerContext.Provider>
    );
    const view = render(drawer(false));
    expect(screen.getByRole("tab", { name: "notes.md", selected: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "b.ts" }));
    expect(onSelectFile).toHaveBeenCalledWith("/repo/b.ts");
    fireEvent.click(screen.getByRole("button", { name: "File options" }));
    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    expect(controls.onShowAllFiles).toHaveBeenCalledOnce();
    view.rerender(drawer(true));
    expect(screen.queryByRole("button", { name: "Edit file" })).toBeNull();
    expect(screen.getByRole("region", { name: "All files" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "notes.md", selected: false }));
    expect(onSelectFile).toHaveBeenLastCalledWith(file.path);
  });

  it("keeps the unpinned path usable and comments above the reader at 390px on mobile only", () => {
    // jsdom does not apply CSS nesting. Expand the shipped phone selectors
    // and set the same viewport marker as installPhoneViewport.
    const style = document.createElement("style");
    const css = readFileSync("src/ui/features/explorer/ExplorerSurface.css", "utf8");
    style.textContent = css.replace(/^html\[data-lens-phone\] \{([\s\S]*?)^\}/m,
      (_, body: string) => body.replace(/&/g, "html[data-lens-phone]"));
    document.head.append(style);
    try {
      const file = fileResult("/repo/notes.md");
      const onOpenPath = vi.fn();
      render(<FileViewer {...baseProps} file={file} activePath={file.path} openPaths={[file.path]}
        filesRail={rail()} onOpenPath={onOpenPath}
        commentsPane={<aside aria-label="File comments" className="lens-file-comment-panel" />} />);
      const path = screen.getByRole<HTMLInputElement>("textbox", { name: "File path" });
      const strip = path.closest(".files-path-strip")!;
      const panel = screen.getByLabelText("File comments");
      expect(getComputedStyle(strip).position).toBe("absolute");
      expect(getComputedStyle(panel).position).not.toBe("absolute");
      document.documentElement.dataset.lensMobile = "true";
      document.documentElement.dataset.lensPhone = "true";
      expect(getComputedStyle(strip).pointerEvents).toBe("auto");
      expect(getComputedStyle(strip).opacity).toBe("1");
      expect(getComputedStyle(panel).position).toBe("absolute");
      fireEvent.change(path, { target: { value: "/repo/other.md" } });
      fireEvent.submit(path.form!);
      expect(onOpenPath).toHaveBeenCalledExactlyOnceWith("/repo/other.md");
    } finally {
      delete document.documentElement.dataset.lensMobile;
      delete document.documentElement.dataset.lensPhone;
      style.remove();
    }
  });

  it("puts Up and All files at the left edge of one sub-tab row, before the open files, with no Editor or Browse Files", () => {
    const file = fileResult("/repo/notes.md");
    const controls = rail();
    render(
      <FileViewer
        {...baseProps}
        file={file}
        openPaths={[file.path, "/repo/b.ts"]}
        activePath={file.path}
        filesRail={controls}
      />,
    );
    const row = screen.getByLabelText("Open files", { selector: "div.file-preview-tabs" });
    const names = within(row).getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent?.trim());
    expect(names.slice(0, 2)).toEqual(["Show this file in All files", "All files"]);
    expect(within(row).getByRole("tab", { selected: true }).textContent).toContain("notes");
    expect(screen.queryByRole("button", { name: "Browse Files" })).toBeNull();
    expect(screen.queryByText(/Editor/)).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Show this file in All files" }));
    expect(controls.onUp).toHaveBeenCalledTimes(1);
    fireEvent.click(within(row).getByRole("button", { name: "All files" }));
    expect(controls.onShowAllFiles).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region", { name: "All files" })).toBeNull();
  });

  it("shows the tree as the body while All files is highlighted and keeps the file mounted behind it", () => {
    const file = fileResult("/repo/notes.md");
    const { container } = render(
      <FileViewer
        {...baseProps}
        file={file}
        openPaths={[file.path]}
        activePath={file.path}
        filesRail={rail({ browsing: true, upLabel: "Up one folder" })}
      />,
    );
    const allFiles = screen.getByRole("region", { name: "All files" });
    expect(within(allFiles).getByLabelText("Project files")).toBeTruthy();
    expect(screen.getByRole("button", { name: "All files" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("tab", { selected: true })).toBeNull();
    expect(container.querySelector(".file-viewer")?.getAttribute("data-files-browsing")).toBe("true");
    // The file body stays mounted (drafts survive), hidden by the browsing state.
    expect(container.querySelector(".file-preview-body")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Folder path" }) as HTMLInputElement).value).toBe("/repo");
  });

  it("carries the editable path, the owner chip and a pin in the strip, and the owner appears only there", () => {
    const file = fileResult("/repo/notes.md");
    render(
      <FileViewer
        {...baseProps}
        file={file}
        openPaths={[file.path]}
        activePath={file.path}
        ownerControl={<button type="button">Owner docs-keeper</button>}
        filesRail={rail()}
      />,
    );
    const input = screen.getByRole<HTMLInputElement>("textbox", { name: "File path" });
    expect(input.value).toBe(file.path);
    const strip = input.closest(".files-path-strip") as HTMLElement;
    expect(strip.getAttribute("data-pinned")).toBe("false");
    expect(within(strip).getByRole("button", { name: "Owner docs-keeper" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Owner docs-keeper" })).toHaveLength(1);
    fireEvent.click(within(strip).getByRole("button", { name: "Pin path bar" }));
    expect(strip.getAttribute("data-pinned")).toBe("true");
    expect(window.localStorage.getItem("lens.files.pathStripPinned")).toBe("true");
    expect(within(strip).getByRole("button", { name: "Unpin path bar" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("does not hide a save confirmation behind All files", async () => {
    const file = fileResult("/repo/notes.ts");
    const controls = rail();
    const onSaveFile = vi.fn(async () => file);
    const { container } = render(
      <FileViewer
        {...baseProps}
        file={file}
        openPaths={[file.path]}
        activePath={file.path}
        canEditFile
        filesRail={controls}
        onOpenFileEdit={async () => ({
          writer: "workspace",
          path: file.path,
          grantId: "active-workspace-edit",
          baseContents: file.contents,
        })}
        onSaveFile={onSaveFile}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() => expect(container.querySelector('.cm-content[contenteditable="true"]')).toBeTruthy());
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    act(() => view.dispatch({ changes: { from: 0, insert: "unsaved " }, userEvent: "input" }));
    const allFiles = screen.getByRole<HTMLButtonElement>("button", { name: "All files" });
    await waitFor(() => expect(allFiles.disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(allFiles.disabled).toBe(true);
    fireEvent.click(allFiles);
    expect(controls.onShowAllFiles).not.toHaveBeenCalled();
  });

  it("uses the All files drawer trigger without reserving a gutter", () => {
    const file = fileResult("/repo/notes.md");
    const controls = rail();
    const { container } = render(
      <FileViewer {...baseProps} file={file} openPaths={[file.path]} activePath={file.path} filesRail={controls} />,
    );
    const toggle = screen.getByRole("button", { name: "All files", expanded: false });
    fireEvent.click(toggle);
    expect(controls.onShowAllFiles).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-tree-gutter],.files-rail-tree-toggle")).toBeNull();
  });

  it("omits Sync to context from open-file tab context menus while keeping Remove from context and File versions", async () => {
    const plain = fileResult("/repo/plain.md");
    const synced = fileResult("/repo/synced.md");
    const onRemoveFromContext = vi.fn().mockResolvedValue(undefined);
    const onOpenFileVersions = vi.fn();
    render(
      <FileViewer
        {...baseProps}
        file={plain}
        openPaths={[plain.path, synced.path]}
        activePath={plain.path}
        syncedPaths={new Set([synced.path])}
        onRemoveFromContext={onRemoveFromContext}
        hasFileVersions={() => true}
        onOpenFileVersions={onOpenFileVersions}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("tab", { name: /plain\.md/ }));
    expect(await screen.findByRole("menuitem", { name: "File versions…" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Sync to context" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Remove from context" })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    fireEvent.contextMenu(screen.getByRole("tab", { name: /synced\.md/ }));
    const removeItem = await screen.findByRole("menuitem", { name: "Remove from context" });
    expect(screen.queryByRole("menuitem", { name: "Sync to context" })).toBeNull();
    fireEvent.click(removeItem);
    expect(onRemoveFromContext).toHaveBeenCalledWith(synced.path);
  });

  it("does not open an empty tab context menu when unsynced with no file versions even if onPrefetchFileVersions is passed", () => {
    const plain = fileResult("/repo/plain.md");
    render(
      <FileViewer
        {...baseProps}
        file={plain}
        openPaths={[plain.path]}
        activePath={plain.path}
        syncedPaths={new Set()}
        onRemoveFromContext={vi.fn().mockResolvedValue(undefined)}
        hasFileVersions={() => false}
        onPrefetchFileVersions={vi.fn()}
        onOpenFileVersions={vi.fn()}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("tab", { name: /plain\.md/ }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("menuitem")).toBeNull();
  });
});

describe("FileViewer framed hover address bar", () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  const renderFramed = (
    overrides: Partial<ComponentProps<typeof FileViewer>> = {},
  ) => {
    const file = fileResult("/repo/docs/spec.md");
    const onOpenPath = vi.fn();
    const view = render(
      <SurfaceFrameContext.Provider
        value={{ key: "files-pane-t987", placement: "main", underAppHeader: false }}
      >
        <section className="lens-surface-frame">
          <header className="lens-surface-frame-row" data-testid="frame-header">
            Files
          </header>
          <div className="lens-surface-frame-body">
            <FileViewer
              {...baseProps}
              file={file}
              openPaths={[file.path]}
              activePath={file.path}
              onOpenPath={onOpenPath}
              {...overrides}
            />
          </div>
        </section>
      </SurfaceFrameContext.Provider>,
    );
    return { ...view, file, onOpenPath };
  };

  it("hides the address bar by default when a file is open, reveals on header hover, stays while typing, navigates, and hides on mouse-out", () => {
    const style = document.createElement("style");
    style.textContent = readFileSync("src/ui/features/explorer/ExplorerSurface.css", "utf8");
    document.head.append(style);
    try {
      const { container, file, onOpenPath } = renderFramed();
      const head = container.querySelector(".files-pane-head") as HTMLElement;
      const strip = container.querySelector(".files-pane-path-strip") as HTMLElement;
      const input = screen.getByRole<HTMLInputElement>("textbox", { name: "File path" });

      expect(head).toBeTruthy();
      expect(strip).toBeTruthy();
      expect(input.value).toBe(file.path);

      // Default: file open -> compact 2-row chrome, bar hidden (absolute overlay, opacity 0).
      expect(strip.getAttribute("data-revealed")).toBe("false");
      expect(head.getAttribute("data-address-bar-visible")).toBe("false");
      expect(getComputedStyle(strip).position).toBe("absolute");
      expect(getComputedStyle(strip).opacity).toBe("0");
      expect(getComputedStyle(strip).pointerEvents).toBe("none");

      // Hovering the file tabs header reveals the address bar.
      fireEvent.mouseEnter(head);
      expect(strip.getAttribute("data-revealed")).toBe("true");
      expect(getComputedStyle(strip).opacity).toBe("1");
      expect(getComputedStyle(strip).pointerEvents).toBe("auto");

      // Moving the pointer away while unfocused hides it again.
      fireEvent.mouseLeave(head);
      expect(strip.getAttribute("data-revealed")).toBe("false");

      // Hovering the enclosing SurfaceFrame header row also reveals it.
      const frameHeader = screen.getByTestId("frame-header");
      fireEvent.mouseEnter(frameHeader);
      expect(strip.getAttribute("data-revealed")).toBe("true");

      // Focusing and typing keeps the bar open even after mouse leaves the header.
      fireEvent.focus(input);
      fireEvent.mouseLeave(frameHeader);
      expect(strip.getAttribute("data-revealed")).toBe("true");

      // Typing a new absolute path and submitting navigates and hides the bar.
      fireEvent.change(input, { target: { value: "/repo/docs/guide.md" } });
      fireEvent.submit(input.form!);
      expect(onOpenPath).toHaveBeenCalledExactlyOnceWith("/repo/docs/guide.md");
      expect(strip.getAttribute("data-revealed")).toBe("false");
    } finally {
      style.remove();
    }
  });

  it("makes the framed address bar keyboard-reachable via focus, Ctrl/Cmd+L, and Escape", () => {
    const { container } = renderFramed();
    const strip = container.querySelector(".files-pane-path-strip") as HTMLElement;
    const input = screen.getByRole<HTMLInputElement>("textbox", { name: "File path" });
    const frameHeader = screen.getByTestId("frame-header");

    expect(strip.getAttribute("data-revealed")).toBe("false");

    // Keyboard shortcut Ctrl+L from the pane header reveals and focuses the path bar.
    fireEvent.keyDown(frameHeader, { key: "l", ctrlKey: true });
    expect(strip.getAttribute("data-revealed")).toBe("true");
    expect(document.activeElement).toBe(input);

    // Escape dismisses, resets the address bar, and blurs back out.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(strip.getAttribute("data-revealed")).toBe("false");
    expect(document.activeElement).not.toBe(input);

    // Tabbing directly into the fresh input reveals it; blurring away hides it.
    const freshInput = screen.getByRole<HTMLInputElement>("textbox", { name: "File path" });
    fireEvent.focus(freshInput);
    expect(strip.getAttribute("data-revealed")).toBe("true");
    fireEvent.blur(freshInput, { relatedTarget: frameHeader });
    expect(strip.getAttribute("data-revealed")).toBe("false");
  });

  it("does not react to Ctrl+L when the Files pane is a hidden warm tab (visible=false)", () => {
    renderFramed({ visible: false });
    const input = screen.getByRole<HTMLInputElement>("textbox", { name: "File path" });

    fireEvent.keyDown(screen.getByTestId("frame-header"), { key: "l", ctrlKey: true });
    expect(document.activeElement).not.toBe(input);
  });

  it("clears hover reveal state across warm tab hide/show transitions (visible true -> false -> true)", () => {
    const file = fileResult("/repo/docs/spec.md");
    const onOpenPath = vi.fn();
    const tree = (visible: boolean) => (
      <SurfaceFrameContext.Provider
        value={{ key: "files-pane-t987-warm", placement: "main", underAppHeader: false }}
      >
        <section className="lens-surface-frame">
          <header className="lens-surface-frame-row" data-testid="frame-header">
            Files
          </header>
          <div className="lens-surface-frame-body">
            <FileViewer
              {...baseProps}
              file={file}
              openPaths={[file.path]}
              activePath={file.path}
              onOpenPath={onOpenPath}
              visible={visible}
            />
          </div>
        </section>
      </SurfaceFrameContext.Provider>
    );
    const { container, rerender } = render(tree(true));
    const frameHeader = screen.getByTestId("frame-header");
    const getStrip = () => container.querySelector(".files-pane-path-strip") as HTMLElement;

    expect(getStrip().getAttribute("data-revealed")).toBe("false");
    // Hover frame header as if clicking a sibling tab; tab switch hides Files before mouseleave.
    fireEvent.mouseEnter(frameHeader);
    expect(getStrip().getAttribute("data-revealed")).toBe("true");

    rerender(tree(false));
    rerender(tree(true));
    expect(getStrip().getAttribute("data-revealed")).toBe("false");
  });
});
