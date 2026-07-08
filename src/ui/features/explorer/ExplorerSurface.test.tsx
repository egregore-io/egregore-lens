// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { ExplorerSurface } from "./ExplorerSurface";

const openFile = vi.fn();
const openSurface = vi.fn();
const { registerArtifactRoot } = vi.hoisted(() => ({
  registerArtifactRoot: vi.fn(),
}));

vi.mock("@/stores/workbench/layout", () => ({
  useContextScopeSnapshot: () => null,
}));

vi.mock("@/runtime/transports/electronArtifactServer", () => ({
  listLocalhost: () => Promise.resolve([]),
  registerArtifactRoot,
}));

vi.mock("@/stores/workbench/explorer", () => ({
  useExplorerSurfaceState: () => ({
    tree: {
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
          name: "notes.md",
          path: "/repo/docs/notes.md",
          is_dir: false,
        },
      ],
    },
    treeLoading: false,
    treeError: null,
    activeFile: null,
    openFiles: [],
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
  }),
}));

vi.mock("./FileViewer", () => ({
  FileViewer({
    treePane,
    treeOpen,
    onToggleTree,
  }: {
    treePane?: ReactNode;
    treeOpen: boolean;
    onToggleTree: () => void;
  }) {
    return (
      <div>
        <button type="button" onClick={onToggleTree}>
          {treeOpen ? "Hide tree" : "Show tree"}
        </button>
        {treePane}
      </div>
    );
  },
}));

describe("ExplorerSurface browser-owned opens", () => {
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
    openFile.mockClear();
    openSurface.mockClear();
    registerArtifactRoot.mockReset();
    registerArtifactRoot.mockResolvedValue({
      scope: "project",
      root: "/repo",
      port: 17632,
    });
  });

  it("registers the project root before routing pdf tree clicks into the native browser surface", async () => {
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

    await waitFor(() => expect(openSurface).toHaveBeenCalled());
    expect(registerArtifactRoot).toHaveBeenCalledWith("project", "/repo");
    expect(registerArtifactRoot.mock.invocationCallOrder[0]).toBeLessThan(
      openSurface.mock.invocationCallOrder[0],
    );
    expect(openFile).not.toHaveBeenCalled();
    expect(openSurface).toHaveBeenCalledWith({
      kind: "browser",
      title: "smoke-test.pdf",
      placement: "tab",
      regionAffinity: "right",
      params: {
        activeTabId: "path:/repo/docs/smoke-test.pdf",
        tabs: [
          {
            id: "path:/repo/docs/smoke-test.pdf",
            title: "smoke-test.pdf",
            contentType: "pdf",
            source: { kind: "path", path: "/repo/docs/smoke-test.pdf" },
            mode: "preview",
            dirty: false,
            capabilities: {
              editable: false,
              annotatable: true,
              agentDrivable: false,
            },
          },
        ],
      },
    });
  });
});
