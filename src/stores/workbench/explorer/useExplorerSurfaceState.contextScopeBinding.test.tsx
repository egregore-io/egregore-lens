// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useExplorerSurfaceState } from "./useExplorerSurfaceState";

const { mockExplorerPort, mockReadWorkspaceTree } = vi.hoisted(() => ({
  mockExplorerPort: {
    useCurrentSessionId: () => "ambient-session",
    getUserHomePath: vi.fn(),
    readFile: vi.fn(),
    readWorkspaceTree: vi.fn(),
  },
  mockReadWorkspaceTree: vi.fn(),
}));

vi.mock("@/ports", () => ({
  useExplorerPort: () => mockExplorerPort,
}));

vi.mock("@/stores/ai/scaffolds", () => ({
  useScaffoldControl: () => ({ invoke: vi.fn() }),
  useScaffoldState: (sessionId: string | null) => ({
    state: sessionId
      ? { files: {}, working_dir: `/repo/${sessionId}` }
      : null,
    status: sessionId ? "ready" : "idle",
  }),
}));

vi.mock("@/stores/session/sessions", () => ({
  useSessionStore: () => ({ toolCalls: [] }),
}));

describe("useExplorerSurfaceState contextScopeBinding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExplorerPort.getUserHomePath.mockResolvedValue("/home/tester");
    mockExplorerPort.readWorkspaceTree = mockReadWorkspaceTree;
    mockReadWorkspaceTree.mockResolvedValue({
      root: { name: "repo", path: "/repo", is_dir: true, children: [] },
    });
  });

  it("uses a fixed session binding for explorer state", () => {
    const { result } = renderHook(() =>
      useExplorerSurfaceState({
        contextScopeBinding: {
          mode: "fixed",
          target: { kind: "egregore.session", id: "bound-session" },
        },
        contextScopeSnapshot: {},
      }),
    );
    expect(result.current.sessionId).toBe("bound-session");
  });

  it("does not fall back to ambient session when there is no binding", () => {
    const { result } = renderHook(() => useExplorerSurfaceState({}));
    expect(result.current.sessionId).toBeNull();
  });

  it("resolves scope through the supplied main-region snapshot", () => {
    const { result } = renderHook(() =>
      useExplorerSurfaceState({
        contextScopeBinding: {
          mode: "scope",
          scope: { kind: "lens.project", id: "project-a" },
        },
        contextScopeSnapshot: {
          activeMainSurface: {
            surfaceId: "main-chat",
            contextScopeBinding: {
              mode: "scope",
              scope: { kind: "lens.project", id: "project-a" },
            },
            sessionRef: { kind: "egregore.session", id: "session-a" },
          },
        },
      }),
    );
    expect(result.current.sessionId).toBe("session-a");
  });
});
