// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileReadResult } from "@/lib/types";

const {
  mockFileManagerInvoke,
  mockFileManagerRefresh,
  mockExplorerPort,
  mockReadFile,
  mockReadWorkspaceTree,
  mockScaffoldState,
} = vi.hoisted(() => ({
  mockFileManagerInvoke: vi.fn(),
  mockFileManagerRefresh: vi.fn(),
  mockExplorerPort: {
    useCurrentSessionId: () => "session-1",
    getUserHomePath: vi.fn(),
    readFile: vi.fn(),
    readWorkspaceTree: vi.fn(),
  },
  mockReadFile: vi.fn(),
  mockReadWorkspaceTree: vi.fn(),
  mockScaffoldState: {
    files: {},
    working_dir: "/repo",
    active_directory: null,
  } as {
    files: Record<string, unknown>;
    working_dir: string | null;
    active_directory: string | null;
  },
}));

vi.mock("@/ports", () => ({
  useExplorerPort: () => mockExplorerPort,
}));

vi.mock("@/stores/ai/scaffolds", () => ({
  useScaffoldControl: () => ({
    invoke: mockFileManagerInvoke,
    refresh: mockFileManagerRefresh,
  }),
  useScaffoldState: () => ({
    state: mockScaffoldState,
    status: "ready",
  }),
}));

vi.mock("@/stores/session/sessions", () => ({
  useSessionStore: () => ({
    toolCalls: [],
  }),
}));

import { useExplorerSurfaceState } from "./useExplorerSurfaceState";

describe("useExplorerSurfaceState", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExplorerPort.readFile = mockReadFile;
    mockExplorerPort.readWorkspaceTree = mockReadWorkspaceTree;
    mockExplorerPort.getUserHomePath.mockResolvedValue("/home/tester");
    mockScaffoldState.files = {};
    mockScaffoldState.working_dir = "/repo";
    mockFileManagerRefresh.mockResolvedValue({
      state: mockScaffoldState,
      status: "ready",
    });
    mockReadWorkspaceTree.mockResolvedValue({
      root: { name: "repo", path: "/repo", is_dir: true, children: [] },
    });
    mockReadFile.mockResolvedValue({
      binary: false,
      contents: "export const answer = 42;",
      lines: 1,
      path: "/repo/src/example.ts",
      size_bytes: 25,
      tokens: 7,
      truncated: false,
    });
  });

  it("adds preview-opened files to the local tab strip without syncing context", async () => {
    const { result } = renderHook(() => useExplorerSurfaceState());

    await act(async () => {
      await result.current.openFile({
        name: "example.ts",
        path: "/repo/src/example.ts",
        is_dir: false,
      });
    });

    await waitFor(() => {
      expect(result.current.activeFile?.path).toBe("/repo/src/example.ts");
    });
    expect(result.current.canEditFile).toBe(false);
    expect(result.current.openFiles.map((file) => file.path)).toEqual([
      "/repo/src/example.ts",
    ]);
    expect(mockFileManagerInvoke).not.toHaveBeenCalledWith("read", {
      path: "/repo/src/example.ts",
    });
  });

  it("starts a path draft without discarding real tabs and materializes the selected file", async () => {
    mockReadFile.mockImplementation(async (path: string) => ({
      binary: false,
      contents: `contents:${path}`,
      lines: 1,
      path,
      size_bytes: path.length,
      tokens: 2,
      truncated: false,
    }));
    const { result } = renderHook(() => useExplorerSurfaceState());

    await act(async () => {
      await result.current.selectOpenFile("/repo/first.md");
      await result.current.selectOpenFile("/repo/second.ts");
    });
    expect(result.current.openFiles.map((file) => file.path)).toEqual([
      "/repo/first.md",
      "/repo/second.ts",
    ]);

    act(() => result.current.startNewFileTab());
    expect(result.current.newFileTabActive).toBe(true);
    expect(result.current.activePath).toBeNull();
    expect(result.current.activeFile).toBeNull();
    expect(result.current.openFiles.map((file) => file.path)).toEqual([
      "/repo/first.md",
      "/repo/second.ts",
    ]);

    await act(async () => {
      await result.current.selectOpenFile("/repo/third.json");
    });
    expect(result.current.newFileTabActive).toBe(false);
    expect(result.current.activePath).toBe("/repo/third.json");
    expect(result.current.activeFile?.path).toBe("/repo/third.json");
    expect(result.current.openFiles.map((file) => file.path)).toEqual([
      "/repo/first.md",
      "/repo/second.ts",
      "/repo/third.json",
    ]);
  });

  it("reads the tree from the scaffold working directory when bound", async () => {
    renderHook(() => useExplorerSurfaceState());

    await waitFor(() => {
      expect(mockReadWorkspaceTree).toHaveBeenCalledWith("/repo");
    });
  });

  it("roots an unbound file tree at the OS home instead of an empty path", async () => {
    mockScaffoldState.working_dir = null;
    mockScaffoldState.active_directory = null;

    renderHook(() => useExplorerSurfaceState());

    await waitFor(() => {
      expect(mockReadWorkspaceTree).toHaveBeenLastCalledWith("/home/tester");
    });
    expect(mockReadWorkspaceTree).not.toHaveBeenCalledWith("");
    expect(mockReadWorkspaceTree).not.toHaveBeenCalledWith("/");
  });

  it("writes a confirmed edit through the bound file_manager and refreshes it", async () => {
    mockFileManagerRefresh.mockResolvedValueOnce({
      state: {
        ...mockScaffoldState,
        files: {
          "/repo/value.ts": {
            attrs: { path: "/repo/value.ts" },
            aux: { source: "after", total_lines: 1, tokens: 2 },
          },
        },
      },
    });
    mockFileManagerInvoke.mockResolvedValue({ ok: true });
    const { result } = renderHook(() =>
      useExplorerSurfaceState({
        contextScopeBinding: {
          mode: ["fix", "ed"].join("") as never,
          target: { kind: "egregore.session", id: "session-1" },
        },
        contextScopeSnapshot: {},
      }),
    );
    expect(result.current.canEditFile).toBe(true);

    let saved: WorkspaceFileReadResult | undefined;
    await act(async () => {
      saved = await result.current.saveFile(
        "/repo/value.ts",
        "after",
        "before",
        "action-1",
      );
    });

    expect(mockFileManagerInvoke).toHaveBeenCalledWith("read", {
      path: "/repo/value.ts",
    });
    expect(mockFileManagerInvoke).toHaveBeenCalledWith(
      "edit_exact",
      {
        path: "/repo/value.ts",
        expected_content: "before",
        content: "after",
      },
      { actionId: "action-1" },
    );
    expect(saved?.contents).toBe("after");
  });

  it("blocks an edit when disk content changed since editing began", async () => {
    mockFileManagerInvoke.mockImplementation(async (operation: string) => {
      if (operation === "edit_exact") {
        throw new Error("File changed on disk since editing began");
      }
      return { ok: true };
    });
    const { result } = renderHook(() =>
      useExplorerSurfaceState({
        contextScopeBinding: {
          mode: ["fix", "ed"].join("") as never,
          target: { kind: "egregore.session", id: "session-1" },
        },
        contextScopeSnapshot: {},
      }),
    );

    await expect(
      result.current.saveFile(
        "/repo/value.ts",
        "after",
        "before",
        "action-2",
      ),
    ).rejects.toThrow("changed on disk");
    expect(mockFileManagerInvoke).toHaveBeenCalledWith(
      "edit_exact",
      {
        path: "/repo/value.ts",
        expected_content: "before",
        content: "after",
      },
      { actionId: "action-2" },
    );
  });
});
