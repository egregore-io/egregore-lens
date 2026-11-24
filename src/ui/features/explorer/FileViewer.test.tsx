// @vitest-environment jsdom
import { vi, describe, it, expect, afterEach, beforeAll } from "vitest";
import { act, fireEvent, render, screen, cleanup, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { FileViewer } from "./FileViewer";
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

  it("does not show skeleton when not loading", () => {
    render(<FileViewer {...baseProps} loading={false} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("Open a file")).toBeTruthy();
    expect(screen.queryByText("No file selected")).toBeNull();
    expect(screen.queryByText("No file")).toBeNull();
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

  it("renders pdf files with the Files pdf.js viewer", () => {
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

    expect(screen.getByText("pdf.js viewer")).toBeTruthy();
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

  it("gives html files the same preview and source modes as markdown", () => {
    render(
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
    expect(screen.getByLabelText("Loading editor...")).toBeTruthy();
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

  // Bob's sequence, verbatim; assertions marked INVERTED replace his broken-outcome ones.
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
  // Bob's sequence, verbatim; assertions marked INVERTED replace his broken-outcome ones.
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
    expect(pane.container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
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
