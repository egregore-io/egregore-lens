// @vitest-environment jsdom
import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getCM, Vim } from "@replit/codemirror-vim";
import { EditorView } from "@codemirror/view";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { subscribeUserActions, type UserActionFact } from "@/stores/userActions";
import type { FileEditBinding, SavedFileEdit } from "@/stores/workbench/explorer";
import { FileViewer, type FileViewerLeaveGuard } from "./FileViewer";

vi.mock("./PdfFileViewer", () => ({ PdfFileViewer: () => null }));

function fileOf(path: string, contents: string, extra: Partial<WorkspaceFileReadResult> = {}): WorkspaceFileReadResult {
  return {
    binary: false,
    contents,
    lines: contents ? contents.split("\n").length : 0,
    path,
    size_bytes: contents.length,
    tokens: Math.max(0, Math.floor(contents.length / 4)),
    ...({ [["trunca", "ted"].join("")]: false } as object),
    ...extra,
  } as WorkspaceFileReadResult;
}

const workspaceOpen = vi.fn(async (target: WorkspaceFileReadResult): Promise<FileEditBinding> => ({
  writer: "workspace",
  path: target.path,
  grantId: `grant:${target.path}`,
  baseContents: target.contents,
}));

const baseProps = {
  openPaths: [] as string[],
  activePath: null as string | null,
  loading: false,
  error: null as string | null,
  treeOpen: false,
  onToggleTree: vi.fn(),
  onSelectFile: vi.fn(),
  onCloseFile: vi.fn(),
  canEditFile: true,
  fileEditWriter: "workspace" as const,
  fileVisit: 1,
  fileEditOwner: "owner-1",
};

async function typeInEditor(container: HTMLElement, insert: string) {
  await waitFor(() => {
    expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
  });
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
  act(() => {
    view.dispatch({ changes: { from: view.state.doc.length, insert }, userEvent: "input" });
  });
}

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("checks the current clean Read tab, retires pending refresh on Edit, and keeps the draft untouched", async () => {
  // Load the real lazy editor before switching to a fake clock.
  await import("@/ui/features/editor/CodeMirrorViewer");
  const file = fileOf("/repo/current.ts", "old", { file_stamp: "one" });
  const attempts: Array<() => boolean> = [];
  let finish!: () => void;
  const refresh = vi.fn(async (_file: WorkspaceFileReadResult, stillReading: () => boolean) => {
    attempts.push(stillReading);
    await new Promise<void>(resolve => { finish = resolve; });
  });
  vi.useFakeTimers();
  try {
    let container!: HTMLElement;
    await act(async () => {
      ({ container } = render(<FileViewer {...baseProps} activePath={file.path} file={file}
        openPaths={[file.path]} onOpenFileEdit={workspaceOpen} onSaveFile={async () => file}
        onRefreshCleanPreview={refresh} />));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(attempts[0]?.()).toBe(true);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Edit file" })); });
    expect(attempts[0]?.()).toBe(false);
    expect(screen.getByRole("button", { name: "Edit file" }).getAttribute("aria-pressed")).toBe("true");
    await act(async () => { finish(); window.dispatchEvent(new Event("focus")); });
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    act(() => { view.dispatch({ changes: { from: 3, insert: " draft" }, userEvent: "input" }); });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(container.querySelector(".cm-content")?.textContent).toBe("old draft");
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

describe("Vim file commands", () => {
  afterEach(() => {
    window.localStorage.removeItem("lens.experimental.v1");
    Vim.resetVimGlobalState_();
  });

  it(":w stays in Edit and writes again against the freshly saved workspace bytes", async () => {
    window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorVim: true }));
    const file = fileOf("/repo/app.ts", "before");
    const reopen = vi.fn(async (saved: WorkspaceFileReadResult): Promise<FileEditBinding> => ({
      writer: "workspace", path: saved.path, grantId: "renewed", baseContents: saved.contents,
    }));
    const save = vi.fn(async (_binding: FileEditBinding, contents: string, _actionId: string) => ({ ...file, contents }));
    const { container } = render(<FileViewer {...baseProps} activePath={file.path} file={file} openPaths={[file.path]}
      onOpenFileEdit={workspaceOpen} onOpenWorkspaceFileEdit={reopen} onSaveFile={save} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await typeInEditor(container, "!");
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    await waitFor(() => expect(getCM(view)).toBeTruthy());
    await act(async () => { Vim.handleEx(getCM(view)! as never, "w"); });
    expect(screen.getByRole("button", { name: "Edit file" }).getAttribute("aria-pressed")).toBe("true");
    await typeInEditor(container, "?");
    await act(async () => { Vim.handleEx(getCM(view)! as never, "wq"); });
    expect(save).toHaveBeenNthCalledWith(2, expect.objectContaining({
      writer: "workspace", grantId: "renewed", baseContents: "before!",
    }), "before!?", expect.any(String));
    expect(save.mock.calls[0]![2]).not.toBe(save.mock.calls[1]![2]);
  });

  it("records a separate cancelled attempt when :q! discards changes made after :w", async () => {
    window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorVim: true }));
    const file = fileOf("/repo/app.ts", "before");
    const save = vi.fn(async (_binding: FileEditBinding, contents: string) => ({ ...file, contents }));
    const close = vi.fn();
    const facts: UserActionFact[] = [];
    const off = subscribeUserActions(fact => facts.push(fact));
    try {
      const { container } = render(<FileViewer {...baseProps} activePath={file.path} file={file} openPaths={[file.path]}
        onOpenFileEdit={workspaceOpen} onOpenWorkspaceFileEdit={workspaceOpen} onSaveFile={save} onCloseFile={close} />);
      fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
      await typeInEditor(container, " first");
      const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
      await waitFor(() => expect(getCM(view)).toBeTruthy());
      await act(async () => { Vim.handleEx(getCM(view)! as never, "w"); });
      await typeInEditor(container, " discarded");
      await act(async () => { Vim.handleEx(getCM(view)! as never, "q!"); });
      expect(save).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledWith(file.path);
      expect(facts.map(fact => fact.phase)).toEqual(["intent", "started", "succeeded", "intent", "cancelled"]);
      expect(facts[4]).toMatchObject({ action_id: facts[3]!.action_id, target: { id: file.path }, details: { mode: "workspace", reason: "discarded" } });
      expect(facts[3]!.action_id).not.toBe(facts[0]!.action_id);
    } finally {
      off();
    }
  });

  it.each(["w", "wq", "x", "q!"])(":%s uses the open file's writer or explicitly discards", async command => {
    window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorVim: true }));
    const file = fileOf("/repo/app.ts", "before");
    const save = vi.fn(async (_binding: FileEditBinding, contents: string) => ({ ...file, contents }));
    const close = vi.fn();
    const facts: UserActionFact[] = [];
    const off = subscribeUserActions(fact => facts.push(fact));
    try {
      const { container } = render(<FileViewer {...baseProps} activePath={file.path} file={file}
        openPaths={[file.path]} onOpenFileEdit={workspaceOpen} onSaveFile={save} onCloseFile={close} />);
      fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
      await typeInEditor(container, "!");
      const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
      await waitFor(() => expect(getCM(view)).toBeTruthy());
      await act(async () => { Vim.handleEx(getCM(view)! as never, command); });

      if (command === "q!") {
        expect(save).not.toHaveBeenCalled();
        expect(facts.map(f => f.phase)).toContain("cancelled");
      } else {
        expect(save).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ path: file.path }), "before!", expect.any(String),
        );
        expect(facts.map(f => f.phase)).toContain("succeeded");
      }
      expect(close.mock.calls).toEqual(command === "w" ? [] : [[file.path]]);
    } finally {
      off();
    }
  });
});

describe("FileViewer visible Read | Edit switch", () => {
  it("shows Read and Edit controls together, switches cleanly when unmodified, and stays visible in Edit mode", async () => {
    const file = fileOf("/repo/app.ts", "const a = 1;");
    const facts: UserActionFact[] = [];
    const off = subscribeUserActions((fact) => facts.push(fact));
    const { container } = render(
      <FileViewer
        {...baseProps}
        activePath={file.path}
        file={file}
        openPaths={[file.path]}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={vi.fn(async () => file)}
      />,
    );

    const readBtn = screen.getByRole("button", { name: "Read mode" });
    const editBtn = screen.getByRole("button", { name: "Edit file" });
    expect(readBtn.textContent).toContain("Read");
    expect(editBtn.textContent).toContain("Edit");
    expect(readBtn.getAttribute("aria-pressed")).toBe("true");
    expect(editBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(editBtn);
    await waitFor(() => {
      expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
    });
    expect(screen.getByRole("button", { name: "Read mode" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: "Edit file" }).getAttribute("aria-pressed")).toBe("true");

    // Unmodified: clicking Read leaves Edit immediately with no unsaved-changes prompt.
    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    await waitFor(() => {
      expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
    });
    expect(screen.getByRole("button", { name: "Read mode" }).getAttribute("aria-pressed")).toBe("true");
    expect(facts.map((fact) => fact.phase)).toEqual(["intent", "cancelled"]);
    off();
  });

  it("keeps Preview and Source coherent with Read | Edit on markdown files, including declined opens", async () => {
    const file = fileOf("/repo/notes.md", "# Title\n\nBody");
    const openDeclined = vi.fn(async () => {
      throw new Error("Permission denied: it is read-only.");
    });
    const { container, rerender } = render(
      <FileViewer
        {...baseProps}
        activePath={file.path}
        file={file}
        openPaths={[file.path]}
        onOpenFileEdit={openDeclined}
        onSaveFile={vi.fn(async () => file)}
      />,
    );

    // Starts in Read + Preview.
    expect(container.querySelector(".markdown-file-preview")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Preview" }).getAttribute("aria-pressed")).toBe("true");

    // Declined Edit keeps Markdown in Preview and shows the read-only reason visibly inline.
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Permission denied: it is read-only.");
    expect(container.querySelector(".markdown-file-preview")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Read mode" }).getAttribute("aria-pressed")).toBe("true");

    // Now allow opening: Edit switches to Source editor, and saving/returning to Read restores Preview.
    rerender(
      <FileViewer
        {...baseProps}
        activePath={file.path}
        file={file}
        openPaths={[file.path]}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={vi.fn(async () => file)}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() => {
      expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
    });
    expect(screen.getByRole("button", { name: "Source view" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Switch to preview" }).getAttribute("aria-pressed")).toBe("false");

    // Cleanly returning via Read restores Preview (where the user started).
    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    await waitFor(() => {
      expect(container.querySelector(".markdown-file-preview")).not.toBeNull();
    });

    // Entering Edit from Source and leaving via Read restores Source.
    fireEvent.click(screen.getByRole("button", { name: "Switch to source view" }));
    await waitFor(() => {
      expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
    });
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() => {
      expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
    });
    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    await waitFor(() => {
      expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
    });
    expect(container.querySelector(".markdown-file-preview")).toBeNull();

    // Clicking Preview directly while cleanly editing switches to Read + Preview.
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() => {
      expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
    });
    fireEvent.click(screen.getByRole("button", { name: "Switch to preview" }));
    await waitFor(() => {
      expect(container.querySelector(".markdown-file-preview")).not.toBeNull();
    });
  });

  it("guards leaving Edit via Read or Preview when there are unsaved changes (Keep, Discard, Save)", async () => {
    const file = fileOf("/repo/plan.md", "# Plan");
    const onSaveFile = vi.fn(async (_binding: FileEditBinding, contents: string) => ({ ...file, contents }));
    const { container } = render(
      <FileViewer
        {...baseProps}
        activePath={file.path}
        file={file}
        openPaths={[file.path]}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={onSaveFile}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await typeInEditor(container, "\nUpdated");

    // Clicking Read prompts instead of discarding.
    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    expect(screen.getByText(/Unsaved changes in plan\.md/i)).toBeTruthy();
    expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");

    // Keep editing dismisses the guard and keeps the draft.
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByText(/Unsaved changes in plan\.md/i)).toBeNull();
    expect(container.querySelector(".cm-content")?.textContent).toContain("Updated");

    // Clicking Preview prompts, and Save & leave saves then switches to Preview.
    fireEvent.click(screen.getByRole("button", { name: "Switch to preview" }));
    expect(screen.getByText(/Unsaved changes in plan\.md/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Save &/i }));
    await waitFor(() => {
      expect(onSaveFile).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".markdown-file-preview")).not.toBeNull();
    });
  });

  it("guards leaving the file via tab switch, tab close, new tab, address bar, and tree click when dirty; lets clean edits leave immediately", async () => {
    const fileA = fileOf("/repo/a.ts", "const a = 1;");
    const fileB = fileOf("/repo/b.ts", "const b = 2;");
    const onSelectFile = vi.fn();
    const onCloseFile = vi.fn();
    const onNewTab = vi.fn();
    const onOpenPath = vi.fn();
    const treeOpen = vi.fn();
    const leaveGuardRef = createRef<FileViewerLeaveGuard | null>();

    const { container } = render(
      <FileViewer
        {...baseProps}
        activePath={fileA.path}
        file={fileA}
        openPaths={[fileA.path, fileB.path]}
        onSelectFile={onSelectFile}
        onCloseFile={onCloseFile}
        onNewTab={onNewTab}
        onOpenPath={onOpenPath}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={vi.fn(async (_b, contents) => ({ ...fileA, contents }))}
        leaveGuardRef={leaveGuardRef}
      />,
    );

    // Clean edit -> switching tab cancels edit and switches immediately without guard.
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() => {
      expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
    });
    fireEvent.click(screen.getByRole("tab", { name: /b\.ts/i }));
    expect(onSelectFile).toHaveBeenCalledWith(fileB.path);
    expect(screen.queryByText(/Unsaved changes in a\.ts/i)).toBeNull();

    // Dirty edit -> tab switch, close active tab, new tab, address bar, tree click are all guarded.
    onSelectFile.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await typeInEditor(container, " // dirty");

    // Closing an INACTIVE tab proceeds immediately without nagging.
    fireEvent.click(screen.getByRole("button", { name: "Close b.ts" }));
    expect(onCloseFile).toHaveBeenCalledWith(fileB.path);
    onCloseFile.mockClear();

    // Clicking tab b.ts is blocked until user decides.
    fireEvent.click(screen.getByRole("tab", { name: /b\.ts/i }));
    expect(onSelectFile).not.toHaveBeenCalled();
    expect(screen.getByText(/Unsaved changes in a\.ts/i)).toBeTruthy();

    // Clicking Close a.ts updates guard destination; Discard & close runs onCloseFile.
    fireEvent.click(screen.getByRole("button", { name: "Close a.ts" }));
    expect(onCloseFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));

    // Address bar submit is guarded; Keep editing restores the active path in the bar.
    const pathInput = screen.getByRole("textbox", { name: "File path" }) as HTMLInputElement;
    fireEvent.change(pathInput, { target: { value: "/repo/other.ts" } });
    fireEvent.submit(pathInput.closest("form")!);
    expect(onOpenPath).not.toHaveBeenCalled();
    expect(screen.getByText(/Unsaved changes in a\.ts/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect((screen.getByRole("textbox", { name: "File path" }) as HTMLInputElement).value).toBe(fileA.path);

    // New tab is guarded.
    fireEvent.click(screen.getByRole("button", { name: "New file tab" }));
    expect(onNewTab).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));

    // Tree click via leaveGuardRef is guarded; Discard executes it.
    act(() => {
      leaveGuardRef.current?.({ targetLabel: "c.ts", targetPath: "/repo/c.ts", run: treeOpen });
    });
    expect(treeOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Discard &/i }));
    expect(treeOpen).toHaveBeenCalledTimes(1);
  });

  it("never navigates when Save & leave fails, returns unknown durability, or settles after owner/visit changed", async () => {
    const fileA = fileOf("/repo/a.ts", "const a = 1;");
    const fileB = fileOf("/repo/b.ts", "const b = 2;");
    const onSelectFile = vi.fn();

    // 1. Failed save keeps user on fileA with draft intact and does NOT switch.
    const failingSave = vi.fn(async () => {
      throw new Error("disk full");
    });
    const view = render(
      <FileViewer
        {...baseProps}
        activePath={fileA.path}
        file={fileA}
        openPaths={[fileA.path, fileB.path]}
        onSelectFile={onSelectFile}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={failingSave}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await typeInEditor(view.container, " // edit 1");
    fireEvent.click(screen.getByRole("tab", { name: /b\.ts/i }));
    fireEvent.click(screen.getByRole("button", { name: /Save &/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("disk full");
    });
    expect(onSelectFile).not.toHaveBeenCalled();
    expect(view.container.querySelector(".cm-content")?.textContent).toContain("// edit 1");

    // 2. Retry via Save & leave after a prior failure works (mints fresh intent),
    //    and an uncertain durability result does NOT navigate away silently.
    const uncertainSave = vi.fn(async (_b: FileEditBinding, contents: string): Promise<SavedFileEdit> => ({
      ...fileA,
      contents,
      durability: "unknown",
    }));
    view.rerender(
      <FileViewer
        {...baseProps}
        activePath={fileA.path}
        file={fileA}
        openPaths={[fileA.path, fileB.path]}
        onSelectFile={onSelectFile}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={uncertainSave}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: /b\.ts/i }));
    fireEvent.click(screen.getByRole("button", { name: /Save &/i }));
    await waitFor(() => {
      expect(uncertainSave).toHaveBeenCalledTimes(1);
    });
    expect(onSelectFile).not.toHaveBeenCalled();

    // 3. Owner changes while Save & leave is in flight: late resolution NEVER navigates.
    let resolveSave!: (result: WorkspaceFileReadResult) => void;
    const slowSave = vi.fn(() => new Promise<WorkspaceFileReadResult>((resolve) => { resolveSave = resolve; }));
    view.rerender(
      <FileViewer
        {...baseProps}
        activePath={fileA.path}
        file={fileA}
        openPaths={[fileA.path, fileB.path]}
        onSelectFile={onSelectFile}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={slowSave}
        fileVisit={2}
        fileEditOwner="owner-2"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await typeInEditor(view.container, " // edit 2");
    fireEvent.click(screen.getByRole("tab", { name: /b\.ts/i }));
    fireEvent.click(screen.getByRole("button", { name: /Save &/i }));
    await waitFor(() => expect(slowSave).toHaveBeenCalledTimes(1));
    view.rerender(
      <FileViewer
        {...baseProps}
        activePath={fileA.path}
        file={fileA}
        openPaths={[fileA.path, fileB.path]}
        onSelectFile={onSelectFile}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={slowSave}
        fileVisit={3}
        fileEditOwner="owner-3"
      />,
    );
    await act(async () => {
      resolveSave({ ...fileA, contents: "const a = 1; // edit 2" });
    });
    expect(onSelectFile).not.toHaveBeenCalled();
  });

  it("displays a clear visible reason when a file is read-only (binary, truncated, historical version, or policy unavailable)", async () => {
    const binaryFile = fileOf("/repo/data.bin", "", { binary: true });
    const view = render(
      <FileViewer
        {...baseProps}
        activePath={binaryFile.path}
        file={binaryFile}
        openPaths={[binaryFile.path]}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={vi.fn(async () => binaryFile)}
      />,
    );
    expect((screen.getByRole("button", { name: "Edit file" }) as HTMLButtonElement).disabled).toBe(true);
    expect(view.container.querySelector(".file-readonly-reason")?.textContent).toMatch(/binary|text files/i);

    const truncatedFile = fileOf("/repo/huge.log", "line1", { truncated: true });
    view.rerender(
      <FileViewer
        {...baseProps}
        activePath={truncatedFile.path}
        file={truncatedFile}
        openPaths={[truncatedFile.path]}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={vi.fn(async () => truncatedFile)}
      />,
    );
    expect((screen.getByRole("button", { name: "Edit file" }) as HTMLButtonElement).disabled).toBe(true);
    expect(view.container.querySelector(".file-readonly-reason")?.textContent).toMatch(/truncated|too large/i);

    const normalFile = fileOf("/repo/app.ts", "const x = 1;");
    view.rerender(
      <FileViewer
        {...baseProps}
        activePath={normalFile.path}
        file={normalFile}
        openPaths={[normalFile.path]}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={vi.fn(async () => normalFile)}
        versionPreview={{
          item: { ref: { record_id: "r1" }, ended_at_ns: 1 } as never,
          result: { exists: true, binary: false } as never,
          file: fileOf("/repo/app.ts", "const x = 0;"),
        }}
      />,
    );
    expect((screen.getByRole("button", { name: "Edit file" }) as HTMLButtonElement).disabled).toBe(true);
    expect(view.container.querySelector(".file-readonly-reason")?.textContent).toMatch(/earlier version/i);

    // Unknown policy / backend refusal shows exact message visibly (never empty) and can be dismissed.
    const unknownPolicy = vi.fn(async () => {
      throw new Error("Lens could not read the project settings just now, so it cannot confirm this file may be edited.");
    });
    view.rerender(
      <FileViewer
        {...baseProps}
        activePath={normalFile.path}
        file={normalFile}
        openPaths={[normalFile.path]}
        onOpenFileEdit={unknownPolicy}
        onSaveFile={vi.fn(async () => normalFile)}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("could not read the project settings");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("handles same-tick double-click on Save & leave, Escape dismissal, and symlink-spelled activePath tab close", async () => {
    const file = fileOf("/real/app.ts", "const x = 1;");
    const onSelectFile = vi.fn();
    const onCloseFile = vi.fn();
    let resolveSave!: (result: WorkspaceFileReadResult) => void;
    const saveFile = vi.fn(
      () => new Promise<WorkspaceFileReadResult>((resolve) => { resolveSave = resolve; }),
    );
    const { container } = render(
      <FileViewer
        {...baseProps}
        activePath="/link/app.ts"
        file={file}
        openPaths={["/link/app.ts", "/repo/other.ts"]}
        onSelectFile={onSelectFile}
        onCloseFile={onCloseFile}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={saveFile}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await typeInEditor(container, " // changed");

    // Closing active tab via its selected spelling triggers guard; Escape dismisses it.
    fireEvent.click(screen.getByRole("button", { name: "Close app.ts" }));
    expect(onCloseFile).not.toHaveBeenCalled();
    expect(screen.getByText(/Unsaved changes in app\.ts/i)).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("status"), { key: "Escape" });
    expect(screen.queryByText(/Unsaved changes in app\.ts/i)).toBeNull();

    // Double-clicking Save & leave in the same tick dispatches exactly one save and navigates once.
    fireEvent.click(screen.getByRole("tab", { name: /other\.ts/i }));
    const saveAndLeave = screen.getByRole("button", { name: /Save &/i });
    fireEvent.click(saveAndLeave);
    fireEvent.click(saveAndLeave);
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    expect((screen.getByRole("button", { name: "Read mode" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      resolveSave({ ...file, contents: "const x = 1; // changed" });
    });
    await waitFor(() => expect(onSelectFile).toHaveBeenCalledTimes(1));
    expect(onSelectFile).toHaveBeenCalledWith("/repo/other.ts");
  });

  it("returns focus to the editor (.cm-content) after clicking Keep editing from unsaved-changes guard or save confirmation", async () => {
    const file = fileOf("/repo/focus.ts", "const x = 1;");
    const { container } = render(
      <FileViewer
        {...baseProps}
        activePath={file.path}
        file={file}
        openPaths={[file.path]}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={vi.fn(async (_b, contents) => ({ ...file, contents }))}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await typeInEditor(container, " // edited");
    const cmContent = container.querySelector<HTMLElement>(".cm-content")!;

    // 1. Unsaved-changes guard -> Keep editing restores focus to .cm-content.
    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    const guardKeepBtn = screen.getByRole("button", { name: "Keep editing" });
    guardKeepBtn.focus();
    fireEvent.click(guardKeepBtn);
    await waitFor(() => {
      expect(cmContent.contains(document.activeElement)).toBe(true);
    });

    // 2. Save confirmation -> Keep editing restores focus to .cm-content.
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const saveKeepBtn = screen.getByRole("button", { name: "Keep editing" });
    saveKeepBtn.focus();
    fireEvent.click(saveKeepBtn);
    await waitFor(() => {
      expect(cmContent.contains(document.activeElement)).toBe(true);
    });
  });

  it("edits and saves a file outside any project-linked folder and clears dirty state", async () => {
    const outsideFile = fileOf("/home/user/Downloads/scratch.md", "# Scratch\n");
    const saveFile = vi.fn(async (_binding: FileEditBinding, contents: string) => ({
      ...outsideFile,
      contents,
    }));
    const { container } = render(
      <FileViewer
        {...baseProps}
        activePath={outsideFile.path}
        file={outsideFile}
        openPaths={[outsideFile.path]}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={saveFile}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await typeInEditor(container, "\nUpdated outside project");
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    expect(saveFile.mock.calls[0]?.[0]).toMatchObject({
      writer: "workspace",
      path: "/home/user/Downloads/scratch.md",
    });
    expect(saveFile.mock.calls[0]?.[1]).toContain("Updated outside project");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Read mode" }).getAttribute("aria-pressed")).toBe("true");
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("surfaces a clear permission-denied error on save and preserves unsaved text and dirty state", async () => {
    const file = fileOf("/etc/hosts", "127.0.0.1 localhost\n");
    const saveFile = vi.fn(async (): Promise<WorkspaceFileReadResult> => {
      throw new Error(
        "Could not save hosts: Permission denied. hosts on disk is unchanged. Your text is still here.",
      );
    });
    const { container } = render(
      <FileViewer
        {...baseProps}
        activePath={file.path}
        file={file}
        openPaths={[file.path]}
        onOpenFileEdit={workspaceOpen}
        onSaveFile={saveFile}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await typeInEditor(container, "127.0.0.1 test.local\n");
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Permission denied");
    expect(alert.textContent).toContain("Your text is still here.");
    expect(alert.textContent).not.toMatch(/Traceback|Errno|at Object\./);
    // Editor stays open with dirty unsaved content intact.
    expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
    expect(container.querySelector(".cm-content")?.textContent).toContain("127.0.0.1 test.local");
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
