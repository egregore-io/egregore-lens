// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockEnv,
  mockFileManagerInvoke,
  mockExplorerPort,
  mockReadFile,
  mockReadWorkspaceTree,
  mockScaffoldState,
} = vi.hoisted(() => ({
  mockEnv: { HOME: "/home/tester" } as Record<string, string | undefined>,
  mockFileManagerInvoke: vi.fn(),
  mockExplorerPort: {
    useCurrentSessionId: () => "session-1",
    readFile: vi.fn(),
    readWorkspaceTree: vi.fn(),
  },
  mockReadFile: vi.fn(),
  mockReadWorkspaceTree: vi.fn(),
  mockScaffoldState: {
    files: {},
    working_dir: "/repo",
    active_directory: undefined as string | undefined,
  } as {
    files: Record<string, unknown>;
    working_dir?: string;
    active_directory?: string;
  },
}));

vi.stubGlobal("process", { env: mockEnv });

vi.mock("@/ports", () => ({
  useExplorerPort: () => mockExplorerPort,
}));

vi.mock("@/stores/ai/scaffolds", () => ({
  useScaffoldControl: () => ({
    invoke: mockFileManagerInvoke,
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
    mockScaffoldState.files = {};
    mockScaffoldState.working_dir = "/repo";
    mockScaffoldState.active_directory = undefined;
    mockEnv.HOME = "/home/tester";
    mockEnv.USERPROFILE = undefined;
    mockEnv.HOMEDRIVE = undefined;
    mockEnv.HOMEPATH = undefined;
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
    expect(result.current.openFiles.map((file) => file.path)).toEqual([
      "/repo/src/example.ts",
    ]);
    expect(mockFileManagerInvoke).not.toHaveBeenCalledWith("read", {
      path: "/repo/src/example.ts",
    });
  });

  it("reads the tree from the scaffold working directory when bound", async () => {
    renderHook(() => useExplorerSurfaceState());

    await waitFor(() => {
      expect(mockReadWorkspaceTree).toHaveBeenCalledWith("/repo");
    });
  });

  it("reads the tree from an explicit home path when unbound", async () => {
    mockScaffoldState.working_dir = undefined;
    mockScaffoldState.active_directory = undefined;

    renderHook(() => useExplorerSurfaceState());

    await waitFor(() => {
      expect(mockReadWorkspaceTree).toHaveBeenCalledWith("/home/tester");
    });
    expect(mockReadWorkspaceTree).not.toHaveBeenCalledWith("");
  });
});
