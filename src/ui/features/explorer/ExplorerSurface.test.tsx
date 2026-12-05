// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { ExplorerSurface } from "./ExplorerSurface";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";

const openFile = vi.fn();
const startNewFileTab = vi.fn();
const openSurface = vi.fn();
const { registerArtifactRoot } = vi.hoisted(() => ({
  registerArtifactRoot: vi.fn(),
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
  useContextScopeSnapshot: () => null,
  // File comments read the active project from the main region: none here.
  useLayoutPort: () => ({ state: { regions: { main: { activeSurfaceId: null } }, surfaces: {} } }),
}));

vi.mock("@/stores/session/sessions", () => ({
  useSessionStore: () => ({ sessionId: null, activeSessionMeta: null }),
}));

vi.mock("@/runtime", () => {
  const runtime = {
    workspace: {
      openDefaultApplication: vi.fn(() => Promise.resolve()),
    },
    artifacts: {
      listLocalhost: () => Promise.resolve([]),
      registerArtifactRoot,
    },
  };
  return {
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
    loadVersions: vi.fn(),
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
      activeFile: null,
      openPaths: [],
      activePath: null,
      fileLoading: false,
      fileError: null,
      syncedPaths: new Set<string>(),
      readingPaths: new Set<string>(),
      syncFileToContext: vi.fn(),
      removeFileFromContext: vi.fn(),
      openFile,
      selectOpenFile: vi.fn(),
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
    onNewTab,
  }: {
    treePane?: ReactNode;
    treeOpen: boolean;
    onToggleTree: () => void;
    onNewTab: () => void;
  }) {
    return (
      <div>
        <button type="button" onClick={onToggleTree}>
          {treeOpen ? "Hide tree" : "Show tree"}
        </button>
        <button type="button" onClick={onNewTab}>
          New file tab
        </button>
        {treePane}
      </div>
    );
  },
}));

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
    openSurface.mockClear();
    startNewFileTab.mockClear();
    registerArtifactRoot.mockReset();
    registerArtifactRoot.mockResolvedValue({
      scope: "project",
      root: "/repo",
      port: 17632,
    });
  });

  afterEach(() => {
    cleanup();
    requestExplorerFileOpenMock.mockReset();
  });

  it("routes the tree's Open in right rail gesture to the registered Files contribution and does not enqueue an open when refused", () => {
    const activations: unknown[] = [];
    const listen = (event: Event) => activations.push((event as CustomEvent).detail);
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
      fireEvent.click(screen.getByRole("menuitem", { name: "Open in right rail" }));
      // The dispatch carries a private reply slot in addition to its public request.
      expect(activations).toMatchObject([
        { paneId: FILES_SURFACE_ID, slot: "right", reveal: true },
      ]);
      // No right-rail seat was admitted (no layout handler mounted), so no unaddressed
      // file open request may be queued onto the originating Files pane.
      expect(requestExplorerFileOpenMock).not.toHaveBeenCalled();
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
      name: "earldennison",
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
});
