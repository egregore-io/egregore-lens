// @vitest-environment jsdom
// T-970: the user's own Shell starts in the active project's folder (Coding Mode's rule:
// primary repo, else the first linked repo/folder), never the agent's runtime cwd, and falls
// back to the home folder (null → host default) when there is no project.
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { useSessionStore as useSessionSliceStore } from "@/stores/session/store/sessionStore";
import { useLocalShellCwd } from "./useLocalShellCwd";

const mocks = vi.hoisted(() => ({
  layout: null as unknown,
  getProject: vi.fn(),
}));

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPortOptional: () => mocks.layout,
}));

vi.mock("@/runtime", () => {
  // The runtime is a stable context value in the app; keep it stable here too.
  const runtime = { projects: { get: (id: string) => mocks.getProject(id) } };
  return { useLensRuntimeOptional: () => runtime };
});

function layoutWithMain(surface: SurfaceInstance | null) {
  return {
    state: {
      surfaces: surface ? { [surface.id]: surface } : {},
      regions: {
        main: { activeSurfaceId: surface?.id ?? null },
        right: { activeSurfaceId: null },
      },
    },
  };
}

function resource(id: string, path: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    project_id: "p1",
    kind: "folder",
    label: id,
    uri: `file://${path}`,
    path,
    role: "source",
    trust_level: "trusted",
    created_at: 0,
    updated_at: 0,
    metadata: {},
    ...extra,
  };
}

const nexusLane = {
  id: "lane-1",
  kind: "extension",
  title: "ada",
  closePolicy: "locked",
  regionAffinity: "main",
  extensionId: "lens.nexus",
  extensionSurfaceId: "nexus-conversation",
  params: {
    projectId: "p1",
    target: "ada",
    // The agent's own runtime folder must NOT become the shell's cwd.
    cwd: "/home/u/.nexus/agents/a_1/sessions/s_1",
  },
} as unknown as SurfaceInstance;

describe("T-970 useLocalShellCwd", () => {
  beforeEach(() => {
    mocks.getProject.mockReset();
    useSessionSliceStore.setState({ sessions: {}, currentSessionId: null });
  });

  afterEach(cleanup);

  it("a Nexus lane in a project resolves to the project's primary repo folder", async () => {
    mocks.layout = layoutWithMain(nexusLane);
    mocks.getProject.mockResolvedValue({
      resources: [
        resource("internal", "/home/u/.lens/p1", { role: "internal" }),
        resource("docs", "/home/u/Projects/acme-docs"),
        resource("app", "/home/u/Projects/acme", { kind: "repo", role: "primary" }),
      ],
    });
    const { result } = renderHook(() => useLocalShellCwd());
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toBe("/home/u/Projects/acme"));
    expect(mocks.getProject).toHaveBeenCalledWith("p1");
  });

  it("a chat on a project session resolves through the session's project (first linked folder)", async () => {
    mocks.layout = layoutWithMain({
      id: "chat-1",
      kind: "chat",
      title: "Chat",
      closePolicy: "locked",
      regionAffinity: "main",
      sessionId: "s1",
    } as SurfaceInstance);
    useSessionSliceStore.setState({
      currentSessionId: "s1",
      sessions: {
        s1: {
          id: "s1",
          profile: null,
          messages: [],
          status: "idle",
          meta: { id: "s1", project_id: "p2" },
        },
      } as never,
    });
    mocks.getProject.mockResolvedValue({
      resources: [resource("web", "/home/u/Projects/web")],
    });
    const { result } = renderHook(() => useLocalShellCwd());
    await waitFor(() => expect(result.current).toBe("/home/u/Projects/web"));
    expect(mocks.getProject).toHaveBeenCalledWith("p2");
  });

  it("no project, a project with no folder, or a failed read all fall back to home (null)", async () => {
    mocks.layout = layoutWithMain(null);
    const none = renderHook(() => useLocalShellCwd());
    expect(none.result.current).toBeNull();
    expect(mocks.getProject).not.toHaveBeenCalled();

    mocks.layout = layoutWithMain(nexusLane);
    mocks.getProject.mockResolvedValueOnce({ resources: [] });
    const empty = renderHook(() => useLocalShellCwd());
    await waitFor(() => expect(mocks.getProject).toHaveBeenCalledTimes(1));
    expect(empty.result.current).toBeNull();

    mocks.getProject.mockRejectedValueOnce(new Error("offline"));
    const failed = renderHook(() => useLocalShellCwd());
    await waitFor(() => expect(mocks.getProject).toHaveBeenCalledTimes(2));
    expect(failed.result.current).toBeNull();
  });
});
