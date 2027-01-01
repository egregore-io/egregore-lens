// @vitest-environment jsdom
import { setPhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { ToastHost } from "@/ui/features/notifications/ToastHost";
import { ExplorerSurface } from "./ExplorerSurface";
import { FILES_SURFACE_ID, workspaceFilesTitle, type WorkspaceFilesMode } from "@/ui/features/files/filesSurface";
import { defaultChromeForSlot } from "@/ui/workbench/protocol";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { ListPane } from "@/ui/workbench/listPane/ListPane";
import { OpenFilesContext } from "./list/fileListContext";

const openFile = vi.fn();
const { phonePage } = vi.hoisted(() => ({ phonePage: vi.fn() }));
vi.mock("@/lib/phoneHistory", async (load) => ({
  ...await load<typeof import("@/lib/phoneHistory")>(),
  usePhonePage: phonePage,
}));
const selectOpenFile = vi.fn();
const selectOpenFileTab = vi.fn();
const startNewFileTab = vi.fn();
const openSurface = vi.fn();
const updatePane = vi.fn();
let mockActiveFile: WorkspaceFileReadResult | null = null;
let mockOpenPaths: string[] = [];
const treeNavigations: unknown[] = [];
const leaveGuard: { current: import("./FileViewer").FileViewerLeaveGuard | null } = { current: null };
const { registerArtifactRoot, pickFilePath, info, doors } = vi.hoisted(() => ({
  doors: { createFile: vi.fn(), renameFile: vi.fn(), readFileRecords: vi.fn(), readTree: vi.fn() },
  registerArtifactRoot: vi.fn(),
  pickFilePath: vi.fn(),
  info: { kind: "electron-python" },
}));
let mockTree = {
  name: "repo",
  path: "/repo",
  is_dir: true,
  children: [
    {
      name: "smoke-test.pdf",
      path: "/repo/docs/smoke-test.pdf",
      is_dir: false,
    },
    {
      name: "preview.html",
      path: "/repo/docs/preview.html",
      is_dir: false,
    },
    {
      name: "notes.md",
      path: "/repo/docs/notes.md",
      is_dir: false,
    },
  ],
};

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPortOptional: () => null,
  useContextScopeSnapshot: () => null,
  // File comments read the active project from the main region: none here.
  useLayoutPort: () => ({ state: { regions: { main: { activeSurfaceId: null } }, surfaces: {} } }),
}));

vi.mock("@/stores/session/sessions", () => ({
  useSessionStore: () => ({ sessionId: null, activeSessionMeta: null }),
}));

vi.mock("@/runtime", () => {
  const runtime = {
    info,
    windows: { pickFilePath },
    workspace: {
      openDefaultApplication: vi.fn(() => Promise.resolve()),
      ...doors,
    },
    artifacts: {
      listLocalhost: () => Promise.resolve([]),
      registerArtifactRoot,
    },
  };
  return {
    lensRuntimeVisit: () => 1,
    useLensRuntime: () => runtime,
    // File comments read through the optional runtime: none here.
    useLensRuntimeOptional: () => null,
  };
});

const { requestExplorerFileOpenMock } = vi.hoisted(() => ({
  requestExplorerFileOpenMock: vi.fn(),
}));

vi.mock("@/stores/workbench/explorer", () => ({
  requestExplorerFileOpen: requestExplorerFileOpenMock,
  useFileVersionRecovery: () => ({
    backToCurrent: vi.fn(),
    catalog: null,
    closeVersions: vi.fn(),
    compare: false,
    error: null,
    hasVersions: () => false,
    isLoadingPath: () => false,
    loadOlder: vi.fn(),
    loadVersions: vi.fn(() => Promise.resolve(null)),
    openVersions: vi.fn(() => Promise.resolve(false)),
    panelPath: null,
    preview: null,
    previewLoading: false,
    restoreConfirmation: false,
    restorePending: false,
    restoreSelected: vi.fn(),
    selectVersion: vi.fn(),
    setCompare: vi.fn(),
    setRestoreConfirmation: vi.fn(),
  }),
  useExplorerSurfaceState: () => {
    const [treeOpen, setTreeOpen] = useState(false);
    return {
      tree: mockTree,
      treeLoading: false,
      treeError: null,
      activeFile: mockActiveFile,
      openPaths: mockOpenPaths,
      activePath: mockActiveFile?.path ?? null,
      fileLoading: false,
      fileError: null,
      syncedPaths: new Set<string>(),
      readingPaths: new Set<string>(),
      removeFileFromContext: vi.fn(),
      openFile,
      selectOpenFile,
      selectOpenFileTab,
      closeOpenFile: vi.fn(),
      newFileTabActive: false,
      startNewFileTab,
      treeOpen,
      setTreeOpen,
      toggleTree: () => setTreeOpen((open) => !open),
    };
  },
}));

vi.mock("./FileViewer", () => ({
  FileViewer({
    treePane,
    treeOpen,
    onToggleTree,
    filesRail,
    onBrowsingBlockedChange,
    onNewTab,
    onSelectFile,
    openPaths,
    leaveGuardRef,
  }: {
    treePane?: ReactNode;
    treeOpen: boolean;
    onToggleTree: () => void;
    filesRail?: import("./FileViewer").FilesRailControls;
    onBrowsingBlockedChange?: (blocked: boolean) => void;
    onNewTab: () => void;
    onSelectFile: (path: string) => void;
    openPaths: readonly string[];
    leaveGuardRef?: { current: import("./FileViewer").FileViewerLeaveGuard | null };
  }) {
    if (leaveGuardRef) leaveGuardRef.current = leaveGuard.current;
    return (
      <div>
        {filesRail ? (
          <>
            <div role="tablist" aria-label="Files sub-tabs">
              <button type="button" onClick={filesRail.onUp} disabled={filesRail.upDisabled}>{filesRail.upLabel}</button>
              <button type="button" aria-pressed={filesRail.browsing} onClick={filesRail.onShowAllFiles}>All files</button>
              {openPaths.map((path) => (
                <button key={path} type="button" onClick={() => onSelectFile(path)}>{`Tab ${path}`}</button>
              ))}
            </div>
            <OpenFilesContext.Provider value={{
              paths: openPaths, activePath: openPaths[0] ?? null, unsaved: new Set(), pinned: false, busy: false,
              select: onSelectFile, close: () => {}, release: (_path, _action, run) => run(), openCreated: () => {},
            }}>{filesRail.bar ? (
              <ListPane pane={filesRail.bar.pane} bar={null} list={filesRail.bar.list} listName="file tree">{null}</ListPane>
            ) : null}</OpenFilesContext.Provider>
            <button type="button" disabled={!filesRail.bar?.walk.back} onClick={() => filesRail.bar?.walk.back?.()}>Step back</button>
            <button type="button" onClick={() => filesRail.bar?.onNew?.()}>New from the bar</button>
            <form aria-label="Path" onSubmit={(event) => {
              event.preventDefault();
              filesRail.onSubmitFolderPath(new FormData(event.currentTarget).get("path") as string);
            }}><input name="path" aria-label="Full path" /></form>
            <button type="button" onClick={() => filesRail.bar?.onRename?.(openPaths[0]!)}>Rename the open file</button>
            <output aria-label="Strip folder">{filesRail.folderPath ?? ""}</output>
            <button type="button" onClick={() => onBrowsingBlockedChange?.(true)}>Hold editor confirmation</button>
            <button type="button" onClick={() => onBrowsingBlockedChange?.(false)}>Settle editor confirmation</button>
            {filesRail.allFilesPane ? (
              <div role="region" aria-label="All files" hidden={!filesRail.browsing}>{filesRail.allFilesPane}</div>
            ) : null}
            <div role="region" aria-label="Open file" hidden={filesRail.browsing}>
              <textarea aria-label="Draft text" />

            </div>
          </>
        ) : (
          <button type="button" onClick={onToggleTree}>
            {treeOpen ? "Hide tree" : "Show tree"}
          </button>
        )}
        <button type="button" onClick={onNewTab}>
          New file tab
        </button>
        {treePane}
      </div>
    );
  },
}));

const notesPath = "/repo/linked project/notes.md";
const openFolder: { path: string | null } = vi.hoisted(() => ({ path: null }));
vi.mock("./ProjectFilesTree", () => ({
  ProjectFilesTree: ({ onOpenFile, navigation }: { onOpenFile: (path: string) => void; navigation?: unknown }) => {
    treeNavigations.push(navigation);
    return (
      <section aria-label="Project files">
        <button type="button" onClick={() => onOpenFile(notesPath)}>Project notes</button>
        {openFolder.path ? <button type="button" data-folder-path={openFolder.path} aria-expanded="true">linked project</button> : null}
      </section>
    );
  },
}));

function FaceHarness({ contract }: { contract?: Parameters<typeof ExplorerSurface>[0]["contract"] } = {}) {
  const [mode, setMode] = useState<WorkspaceFilesMode>("edit");
  return (
    <>
      <button type="button" onClick={() => setMode("browse")}>Rail Files shortcut</button>
      <ExplorerSurface
        contract={contract}
        pane={{
          id: "the-shared-editor",
          kind: "files",
          active: true,
          slot: "right",
          chrome: defaultChromeForSlot("right"),
          title: workspaceFilesTitle(mode),
          params: { filesMode: mode },
        }}
        updatePaneParams={(id, params, options) => {
          updatePane(id, params, options);
          setMode(params.filesMode === "browse" ? "browse" : "edit");
        }}
      />
    </>
  );
}

describe("ExplorerSurface file-owned opens", () => {
  beforeAll(() => {
    global.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    window.requestAnimationFrame = (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    };
    window.cancelAnimationFrame = () => {};
  });

  beforeEach(() => {
    phonePage.mockClear();
    mockTree = {
      name: "repo",
      path: "/repo",
      is_dir: true,
      children: [
        {
          name: "smoke-test.pdf",
          path: "/repo/docs/smoke-test.pdf",
          is_dir: false,
        },
        {
          name: "preview.html",
          path: "/repo/docs/preview.html",
          is_dir: false,
        },
        {
          name: "notes.md",
          path: "/repo/docs/notes.md",
          is_dir: false,
        },
      ],
    };
    openFile.mockClear();
    selectOpenFile.mockClear();
    selectOpenFileTab.mockClear();
    updatePane.mockClear();
    mockActiveFile = null;
    mockOpenPaths = [];
    treeNavigations.length = 0;
    openSurface.mockClear();
    startNewFileTab.mockClear();
    registerArtifactRoot.mockReset();
    pickFilePath.mockReset();
    doors.createFile.mockReset();
    doors.renameFile.mockReset();
    info.kind = "electron-python";
    registerArtifactRoot.mockResolvedValue({
      scope: "project",
      root: "/repo",
      port: 17632,
    });
  });

  afterEach(() => {
    openFolder.path = null;
    leaveGuard.current = null;
    cleanup();
    delete document.documentElement.dataset.lensMobile;
    vi.unstubAllGlobals();
    requestExplorerFileOpenMock.mockReset();
  });

  it("routes the tree's Open in rail gesture to the registered Files contribution and does not enqueue an open when refused", () => {
    const activations: unknown[] = [];
    const listen = (event: Event) => {
      const { detail } = event as CustomEvent;
      activations.push(detail);
      if (detail.prefers === "main") detail.__resolution.surfaceId = "editor";
    };
    window.addEventListener("lens:activate-pane", listen);
    try {
      render(
        <ExplorerSurface
          contract={{
            capabilities: {
              layout: { available: true, openSurface },
              scaffold: { available: false },
            },
          } as never}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Show tree" }));
      fireEvent.contextMenu(screen.getByRole("button", { name: "notes.md" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Open in rail" }));
      // The dispatch carries a private reply slot in addition to its public request.
      expect(activations).toMatchObject([
        { paneId: FILES_SURFACE_ID, slot: "right", reveal: true, filesMode: "edit" },
      ]);
      // No right-rail seat was admitted (no layout handler mounted), so no unaddressed
      // file open request may be queued onto the originating Files pane.
      expect(requestExplorerFileOpenMock).not.toHaveBeenCalled();
      const file = screen.getByTitle("/repo/docs/notes.md");
      fireEvent.contextMenu(file);
      fireEvent.click(screen.getByRole("menuitem", { name: "Open tab" }));
      fireEvent.click(file, { ctrlKey: true });
      fireEvent(file, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
      expect(requestExplorerFileOpenMock.mock.calls).toEqual(
        Array(3).fill(["/repo/docs/notes.md", { targetSurfaceId: "editor" }]),
      );
      expect(openFile).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("lens:activate-pane", listen);
    }
  });

  it("registers the project root before opening pdf tree clicks in Pages", async () => {
    render(
      <ExplorerSurface
        contract={{
          capabilities: {
            layout: {
              available: true,
              openSurface,
            },
            scaffold: {
              available: false,
            },
          },
        } as never}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Show tree" }));
    fireEvent.click(screen.getByRole("button", { name: "smoke-test.pdf" }));

    await waitFor(() => expect(openFile).toHaveBeenCalled());
    expect(registerArtifactRoot).toHaveBeenCalledWith("project", "/repo", undefined);
    expect(registerArtifactRoot.mock.invocationCallOrder[0]).toBeLessThan(
      openFile.mock.invocationCallOrder[0],
    );
    expect(openFile).toHaveBeenCalledWith({
      name: "smoke-test.pdf",
      path: "/repo/docs/smoke-test.pdf",
      is_dir: false,
    });
    expect(openSurface).not.toHaveBeenCalled();
  });

  it("registers the owning workspace project root before opening html tree clicks in Pages", async () => {
    render(
      <ExplorerSurface
        contract={{
          capabilities: {
            layout: {
              available: true,
              openSurface,
            },
            scaffold: {
              available: false,
            },
            workspace: {
              available: true,
              rootPath: "/repo",
            },
          },
        } as never}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Show tree" }));
    fireEvent.click(screen.getByRole("button", { name: "preview.html" }));

    await waitFor(() => expect(openFile).toHaveBeenCalled());
    expect(registerArtifactRoot).toHaveBeenCalledWith("project", "/repo", { mode: "images" });
    expect(registerArtifactRoot.mock.invocationCallOrder[0]).toBeLessThan(
      openFile.mock.invocationCallOrder[0],
    );
    expect(openFile).toHaveBeenCalledWith({
      name: "preview.html",
      path: "/repo/docs/preview.html",
      is_dir: false,
    });
  });

  it("confines HTML preview to the file's own directory when contract has no workspace root, never explorer.tree.path", async () => {
    mockTree = {
      name: "operator",
      path: "/home/user",
      is_dir: true,
      children: [
        {
          name: "page.html",
          path: "/home/user/work/page.html",
          is_dir: false,
        },
      ],
    };

    render(
      <ExplorerSurface
        contract={{
          capabilities: {
            layout: {
              available: true,
              openSurface,
            },
            scaffold: {
              available: false,
            },
          },
        } as never}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Show tree" }));
    fireEvent.click(screen.getByRole("button", { name: "page.html" }));

    await waitFor(() => expect(openFile).toHaveBeenCalled());
    expect(registerArtifactRoot).toHaveBeenCalledWith("project", "/home/user/work", { mode: "images" });
    expect(registerArtifactRoot).not.toHaveBeenCalledWith("project", "/home/user");
  });

  it("refuses registering broad/system directories like /tmp or /etc for HTML preview", async () => {
    mockTree = {
      name: "tmp",
      path: "/tmp",
      is_dir: true,
      children: [
        {
          name: "loose.html",
          path: "/tmp/loose.html",
          is_dir: false,
        },
      ],
    };

    render(
      <ExplorerSurface
        contract={{
          capabilities: {
            layout: {
              available: true,
              openSurface,
            },
            scaffold: {
              available: false,
            },
          },
        } as never}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Show tree" }));
    fireEvent.click(screen.getByRole("button", { name: "loose.html" }));

    await waitFor(() => expect(openFile).toHaveBeenCalled());
    expect(registerArtifactRoot).not.toHaveBeenCalled();
  });

  it("routes the new-file-tab affordance to explorer draft state", () => {
    render(<ExplorerSurface />);

    fireEvent.click(screen.getByRole("button", { name: "New file tab" }));
    expect(startNewFileTab).toHaveBeenCalledTimes(1);
  });

  const openNotes = () => {
    mockActiveFile = {
      path: notesPath, contents: "current", lines: 1, tokens: 1, size_bytes: 7,
      binary: false, truncated: false,
    };
    mockOpenPaths = [notesPath];
  };

  it("with nothing open the list is the page; over a file it is a drawer its own button opens and closes", () => {
    const view = render(<FaceHarness />);
    const tree = () => screen.queryByRole("region", { name: "File tree" });
    const drawer = () => document.querySelector(".list-pane")?.getAttribute("data-list");
    expect(tree()).toBeTruthy();
    expect(drawer()).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "Rail Files shortcut" }));
    expect(drawer()).toBe("page");
    openNotes();
    view.rerender(<FaceHarness />);
    expect(tree()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    expect(tree()).toBeTruthy();
    expect(drawer()).toBe("drawer");
    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    expect(tree()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Rail Files shortcut" }));
    expect(tree()).toBeNull();
  });

  it("desktop keeps one drawer over the draft even when Files is revealed again", () => {
    openNotes();
    render(<FaceHarness />);
    expect(screen.queryByRole("region", { name: "File tree" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    const tree = screen.getByRole("region", { name: "Project files" });
    const draft = screen.getByRole("textbox", { name: "Draft text" });
    fireEvent.change(draft, { target: { value: "unsaved" } });
    fireEvent.click(screen.getByRole("button", { name: "Rail Files shortcut" }));
    expect(screen.getByRole("region", { name: "Project files" })).toBe(tree);
    expect(screen.getByRole("textbox", { name: "Draft text" })).toBe(draft);
    expect((draft as HTMLTextAreaElement).value).toBe("unsaved");
    expect(openSurface).not.toHaveBeenCalled();
  });

  it("opens a typed file at its real place, shows a folder of the list there, and any other folder in the search", async () => {
    openNotes();
    const places: Record<string, { path: string; is_dir: boolean }> = {
      "~/plan.md": { path: "/home/me/plan.md", is_dir: false },
      "/repo/docs": { path: "/repo/docs", is_dir: true },
      "/etc": { path: "/etc", is_dir: true },
    };
    doors.readTree.mockImplementation(async (path: string) => {
      const root = places[path];
      if (!root) throw new Error("No such place");
      return { path: root.path, root: { name: "x", ...root } };
    });
    render(<FaceHarness />);
    const go = async (path: string) => {
      fireEvent.change(screen.getByRole("textbox", { name: "Full path" }), { target: { value: path } });
      await act(async () => { fireEvent.submit(screen.getByRole("form", { name: "Path" })); });
    };
    await go("~/plan.md");
    expect(selectOpenFile).toHaveBeenLastCalledWith("/home/me/plan.md");
    // What cannot be found is left to the reader, which says so in its own words.
    await go("/gone.md");
    expect(selectOpenFile).toHaveBeenLastCalledWith("/gone.md");
    const search = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Find or paste a path" }).value;
    await go("/repo/docs");
    expect(treeNavigations.at(-1)).toMatchObject({ reveal: { path: "/repo/docs", openSelf: true } });
    expect(search()).toBe("");
    await go("/etc");
    expect(search()).toBe("/etc/");
    expect(selectOpenFile).toHaveBeenCalledTimes(2);
  });

  it("goes back past a file that is gone, and stays in place while the shown file is not to be left", async () => {
    openNotes();
    doors.readTree.mockImplementation(async (path: string) => {
      if (path === "/gone.md") throw new Error("No such place");
      return { path, root: { name: "x", path, is_dir: false } };
    });
    let snapshot: Record<string, unknown> = {
      openPaths: [notesPath], activePath: notesPath, visited: ["/first.md", "/gone.md", notesPath, "/ahead.md"], visitedAt: 2,
    };
    const instanceState = {
      get snapshot() { return snapshot; },
      patch: (patch: Record<string, unknown>) => { snapshot = { ...snapshot, ...patch }; },
      reset: () => {},
    };
    const contract = { instanceState, capabilities: { scaffold: { available: false }, workspace: { available: false } } };
    render(<FaceHarness contract={contract as never} />);
    const stepBack = () => act(async () => { fireEvent.click(screen.getByRole("button", { name: "Step back" })); });

    const asked = vi.fn();
    leaveGuard.current = asked;
    fireEvent.click(screen.getByRole("button", { name: "Hold editor confirmation" }));
    fireEvent.click(screen.getByRole("button", { name: "Settle editor confirmation" }));
    await stepBack();
    expect(asked).toHaveBeenCalledWith(expect.objectContaining({ targetPath: "/first.md" }));
    expect(selectOpenFile).not.toHaveBeenCalled();
    expect(snapshot).toMatchObject({ visited: ["/first.md", notesPath, "/ahead.md"], visitedAt: 1 });

    await act(async () => { asked.mock.calls[0]![0].run(); });
    expect(selectOpenFile).toHaveBeenCalledWith("/first.md");
    expect(snapshot).toMatchObject({ visited: ["/first.md", notesPath, "/ahead.md"], visitedAt: 0 });
  });

  it("opens the browser upload's host path through the existing Files pane only", async () => {
    info.kind = "remote";
    pickFilePath.mockResolvedValueOnce("/uploads/my notes.md");
    render(<FaceHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Upload" }));
    await waitFor(() => expect(selectOpenFile).toHaveBeenCalledExactlyOnceWith("/uploads/my notes.md"));
    expect(requestExplorerFileOpenMock).not.toHaveBeenCalled();
  });

  it("does not let a late upload replace the file selected in the meantime", async () => {
    // In the drawer the key stands in the list itself.
    setPhoneFilesDrawer("the-shared-editor");
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    info.kind = "remote";
    openNotes();
    let complete!: (path: string) => void;
    pickFilePath.mockReturnValueOnce(new Promise<string>((resolve) => { complete = resolve; }));
    render(<FaceHarness />);
    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    fireEvent.click(screen.getByRole("button", { name: "Upload file" }));
    fireEvent.click(screen.getByRole("button", { name: `Tab ${notesPath}` }));
    complete("/uploads/stale.md");
    await Promise.resolve();
    expect(selectOpenFile).not.toHaveBeenCalled();
    act(() => setPhoneFilesDrawer(null));
  });

  it("v5a: All files and an open file are sub-tabs of one Files pane that keeps its draft and title", () => {
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    openNotes();
    render(<FaceHarness />);

    expect(screen.queryByRole("region", { name: "All files" })).toBeNull();
    const fileFace = screen.getByRole("region", { name: "Open file" });
    const draft = within(fileFace).getByRole<HTMLTextAreaElement>("textbox", { name: "Draft text" });
    fireEvent.change(draft, { target: { value: "unsaved text" } });
    fireEvent.click(screen.getByRole("button", { name: "All files" }));

    const allFiles = screen.getByRole("region", { name: "All files" });
    expect(within(allFiles).getByRole("region", { name: "Project files" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Open file" })).toBeNull();
    expect(screen.getByRole("button", { name: "All files" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: `Tab ${notesPath}` }));

    expect(selectOpenFileTab).toHaveBeenCalledExactlyOnceWith(notesPath);
    expect(screen.getByRole("region", { name: "Open file" })).toBe(fileFace);
    expect(draft.value).toBe("unsaved text");
    expect(selectOpenFile).not.toHaveBeenCalled();
    // The pane is Files whichever sub-tab it shows: never retitled "Editor".
    expect(updatePane.mock.calls).toEqual([
      ["the-shared-editor", { filesMode: "browse" }, { title: "Files" }],
      ["the-shared-editor", { filesMode: "edit" }, { title: "Files" }],
    ]);
    expect(requestExplorerFileOpenMock).not.toHaveBeenCalled();
  });

  it("v5a: with no open file the body is All files, and a tree click opens the file as a sub-tab in place", async () => {
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    render(<FaceHarness />);

    expect(screen.getByRole("region", { name: "All files" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Project notes" }));

    await waitFor(() => expect(selectOpenFile).toHaveBeenCalledExactlyOnceWith(notesPath));
    expect(updatePane.mock.calls.every(([, , options]) => options?.title === "Files")).toBe(true);
    expect(screen.getByRole("status", { name: "Strip folder" }).textContent).toBe("/repo/linked project");
    expect(openSurface).not.toHaveBeenCalled();
    expect(requestExplorerFileOpenMock).not.toHaveBeenCalled();
  });

  it("returns to a matching open file without reading it again or retiring the current edit", () => {
    openNotes();
    render(<FaceHarness />);
    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    fireEvent.click(screen.getByRole("button", { name: "Project notes" }));

    expect(screen.getByRole("region", { name: "Open file" })).toBeTruthy();
    expect(selectOpenFile).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("keeps a file confirmation reachable if the rail Files shortcut is used while it is pending", () => {
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    openNotes();
    render(<FaceHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Hold editor confirmation" }));
    fireEvent.click(screen.getByRole("button", { name: "Rail Files shortcut" }));

    expect(screen.getByRole("region", { name: "Open file" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "All files" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Settle editor confirmation" }));
    expect(screen.getByRole("region", { name: "All files" })).toBeTruthy();
  });

  it("v5a: Up from a file shows it in All files with its folder revealed, then Up leaves that folder", () => {
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    openNotes();
    render(<FaceHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Show this file in All files" }));

    expect(screen.getByRole("region", { name: "All files" })).toBeTruthy();
    expect(screen.getByRole("status", { name: "Strip folder" }).textContent).toBe("/repo/linked project");
    const latest = treeNavigations.at(-1) as { reveal?: { path: string } | null };
    expect(latest.reveal?.path).toBe(notesPath);

    fireEvent.click(screen.getByRole("button", { name: "Up one folder" }));
    expect(screen.getByRole("status", { name: "Strip folder" }).textContent).toBe("/repo");
    const after = treeNavigations.at(-1) as { collapse?: { path: string } | null };
    expect(after.collapse?.path).toBe("/repo/linked project");
  });

  it("phone Files restores All files and an open sub-tab without reopening a closed file or losing the draft", () => {
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    openNotes();
    mockOpenPaths.push("/repo/other.md");
    render(<FaceHarness />);
    expect(phonePage).toHaveBeenLastCalledWith("files:the-shared-editor", notesPath, expect.any(Function));
    const draft = screen.getByRole("textbox", { name: "Draft text" });
    act(() => phonePage.mock.lastCall![2](""));
    expect(phonePage).toHaveBeenLastCalledWith("files:the-shared-editor", "", expect.any(Function));
    expect(screen.getByRole("region", { name: "All files" })).toBeTruthy();
    act(() => phonePage.mock.lastCall![2]("/repo/closed.md"));
    expect(selectOpenFileTab).not.toHaveBeenCalled();
    act(() => phonePage.mock.lastCall![2](notesPath));
    expect(selectOpenFileTab).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Draft text" })).toBe(draft);
    act(() => phonePage.mock.lastCall![2]("/repo/other.md"));
    expect(selectOpenFileTab).toHaveBeenCalledExactlyOnceWith("/repo/other.md");
    expect(openSurface).not.toHaveBeenCalled();
  });

  it("phone Files keeps the tree in All files and honors the same open tabs and draft", () => {
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    info.kind = "remote";
    openNotes();
    mockOpenPaths.push("/repo/other.md");
    render(<FaceHarness />);
    const pane = screen.getByRole("region", { name: "Files" });
    const draft = within(pane).getByRole("textbox", { name: "Draft text" });
    expect(screen.queryByRole("button", { name: "Show file tree" })).toBeNull();
    fireEvent.click(within(pane).getByRole("button", { name: "Show this file in All files" }));
    expect(within(pane).getByRole("region", { name: "Project files" })).toBeTruthy();
    const tabs = within(pane).getByRole("tablist", { name: "Files sub-tabs" });
    expect(within(tabs).getByRole("button", { name: "All files" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(tabs).getAllByRole("button", { name: /^Tab / })).toHaveLength(2);
    fireEvent.click(within(pane).getByRole("button", { name: "Project notes" }));
    expect(screen.getByRole("textbox", { name: "Draft text" })).toBe(draft);
    expect(openSurface).not.toHaveBeenCalled();
  });

  it("dismisses the drawer on Escape, backdrop and file selection without remounting the reader", () => {
    openNotes();
    render(<FaceHarness />);
    const reader = screen.getByRole("textbox", { name: "Draft text" });
    const open = () => fireEvent.click(screen.getByRole("button", { name: "All files" }));
    const closed = () => {
      expect(screen.queryByRole("region", { name: "File tree" })).toBeNull();
      expect(screen.getByRole("textbox", { name: "Draft text" })).toBe(reader);
    };
    open();
    const tree = screen.getByRole("region", { name: "File tree" });
    expect(tree).toBe(document.activeElement);
    expect(tree.closest(".explorer-body")?.getAttribute("data-left-pane-open")).toBe("false");
    fireEvent.keyDown(tree, { key: "Escape" });
    closed();
    open();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss file tree" }));
    closed();
    open();
    fireEvent.click(screen.getByRole("button", { name: "Project notes" }));
    closed();
  });

  it("v5a: the drawer can open over a file and close again", () => {
    openNotes();
    render(<FaceHarness />);
    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    const side = screen.getByRole("region", { name: "File tree" });
    expect(within(side).getByRole("region", { name: "Project files" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Open file" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    expect(screen.queryByRole("region", { name: "File tree" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    expect(screen.getByRole("region", { name: "File tree" })).toBeTruthy();
  });
  it("makes a new file in the shown file's folder and opens it; a taken name keeps the field", async () => {
    openNotes();
    doors.createFile
      .mockResolvedValueOnce({ status: "exists", path: "", message: "That name is already taken in this folder." })
      .mockResolvedValueOnce({ status: "created", path: "/repo/linked project/plan.md", message: null });
    render(<FaceHarness />);
    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    const field = await screen.findByRole<HTMLInputElement>("textbox", { name: "Name of the file" });
    expect(document.activeElement).toBe(field);
    expect(field.value.slice(0, field.selectionEnd!)).toBe("new file");
    fireEvent.change(field, { target: { value: "notes.md" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect((await screen.findByRole("alert")).textContent).toBe("That name is already taken in this folder.");
    fireEvent.change(field, { target: { value: "plan.md" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Name of the file" })).toBeNull());
    expect(doors.createFile.mock.calls).toEqual([
      ["/repo/linked project", "notes.md"], ["/repo/linked project", "plan.md"],
    ]);
  });

  it.each(["list", "bar"] as const)("shows the field of a new file asked for in the %s while a search hides the folders", async (from) => {
    openFolder.path = "/repo/linked project";
    openNotes();
    render(<FaceHarness />);
    const all = () => fireEvent.click(screen.getByRole("button", { name: "All files" }));
    all();
    fireEvent.change(screen.getByRole("textbox", { name: "Find or paste a path" }), { target: { value: "crew" } });
    if (from === "bar") all();
    fireEvent.click(screen.getByRole("button", { name: from === "bar" ? "New from the bar" : "New" }));
    const field = await screen.findByRole("textbox", { name: "Name of the file" });
    expect(field.closest("[hidden]")).toBeNull();
    expect(document.activeElement).toBe(field);
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Find or paste a path" }).value).toBe("");
  });

  it("names the comments and versions a rename leaves behind", async () => {
    openNotes();
    doors.readFileRecords.mockResolvedValueOnce({ comments: 1, earlier_versions: false })
      .mockResolvedValueOnce({ comments: 2, earlier_versions: true }).mockRejectedValueOnce(new Error("store closed"))
      .mockResolvedValueOnce({ comments: 0, earlier_versions: null });
    render(<FaceHarness />);
    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    for (const sentence of [
      "Its comment stays with the old name.",
      "Its 2 comments and earlier versions stay with the old name.",
      "Its comments and earlier versions, if any, stay with the old name.",
      "Its earlier versions, if any, stay with the old name.",
    ]) {
      fireEvent.click(screen.getByRole("button", { name: "Rename the open file" }));
      expect(await screen.findByText(sentence)).toBeTruthy();
      fireEvent.keyDown(screen.getByRole("textbox", { name: "Name of the file" }), { key: "Escape" });
    }
  });

  it.each([["followed", undefined], ["could not follow", true]])("says after a rename when the comments %s", async (_what, comments_stayed) => {
    openNotes();
    doors.readFileRecords.mockResolvedValue({ comments: 0, earlier_versions: false });
    doors.renameFile.mockResolvedValue({ status: "renamed", path: "/repo/linked project/plan.md", message: null, ...(comments_stayed ? { comments_stayed } : {}) });
    render(<><FaceHarness /><ToastHost /></>);
    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    fireEvent.click(screen.getByRole("button", { name: "Rename the open file" }));
    const field = await screen.findByRole("textbox", { name: "Name of the file" });
    fireEvent.change(field, { target: { value: "plan.md" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Name of the file" })).toBeNull());
    const words = "Renamed to plan.md. Its comments could not follow and stay with the old name.";
    if (comments_stayed) expect(await screen.findByText(words)).toBeTruthy();
    else expect(screen.queryByText(words)).toBeNull();
  });

  it("Escape leaves a new name without making a file", async () => {
    render(<FaceHarness />);
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    const field = await screen.findByRole("textbox", { name: "Name of the file" });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Name of the file" })).toBeNull();
    expect(doors.createFile).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "File tree" })).toBeTruthy();
  });

  it("v5a: a pane saved as \"Editor\" is renamed Files and keeps showing its open file", () => {
    openNotes();
    render(
      <ExplorerSurface
        pane={{
          id: "restored-editor",
          kind: "files",
          active: true,
          slot: "right",
          chrome: defaultChromeForSlot("right"),
          title: "Editor",
        }}
        updatePaneParams={updatePane}
      />,
    );
    expect(updatePane).toHaveBeenCalledExactlyOnceWith("restored-editor", { filesMode: "edit" }, { title: "Files" });
    expect(screen.getByRole("region", { name: "Open file" })).toBeTruthy();
  });
});
