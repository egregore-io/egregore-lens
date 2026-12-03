// @vitest-environment jsdom
// T-970: the user's own Shell starts in the active project's folder (Coding Mode's rule:
// primary repo, else the first linked repo/folder), never the agent's runtime cwd, and falls
// back to the home folder (null → host default) only when there is no project, no folder or
// the read failed — a read still in flight is "pending", never home.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { useSessionStore as useSessionSliceStore } from "@/stores/session/store/sessionStore";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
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

const ready = (cwd: string | null) => ({ status: "ready", cwd });
const pending = { status: "pending" };

describe("T-970 useLocalShellCwd", () => {
  beforeEach(() => {
    mocks.getProject.mockReset();
    useSessionSliceStore.setState({ sessions: {}, currentSessionId: null });
  });

  afterEach(cleanup);

  it("a Nexus lane in a project is pending while the folder is read, then the primary repo folder", async () => {
    mocks.layout = layoutWithMain(nexusLane);
    let release!: (detail: unknown) => void;
    mocks.getProject.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const { result } = renderHook(() => useLocalShellCwd());
    // Pending is NOT home: the read has not answered yet.
    await waitFor(() => expect(mocks.getProject).toHaveBeenCalledWith("p1"));
    expect(result.current).toEqual(pending);
    await act(async () => {
      release({
        resources: [
          resource("internal", "/home/u/.lens/p1", { role: "internal" }),
          resource("docs", "/home/u/Projects/acme-docs"),
          resource("app", "/home/u/Projects/acme", { kind: "repo", role: "primary" }),
        ],
      });
    });
    expect(result.current).toEqual(ready("/home/u/Projects/acme"));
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
    await waitFor(() => expect(result.current).toEqual(ready("/home/u/Projects/web")));
    expect(mocks.getProject).toHaveBeenCalledWith("p2");
  });

  it("a change to the project re-reads the folder (pending meanwhile); other projects' changes do not", async () => {
    mocks.layout = layoutWithMain(nexusLane);
    mocks.getProject.mockResolvedValueOnce({
      resources: [resource("old", "/home/u/Projects/old")],
    });
    const { result } = renderHook(() => useLocalShellCwd());
    await waitFor(() => expect(result.current).toEqual(ready("/home/u/Projects/old")));

    act(() => {
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "other" } }));
    });
    expect(result.current).toEqual(ready("/home/u/Projects/old"));
    expect(mocks.getProject).toHaveBeenCalledTimes(1);

    let release!: (detail: unknown) => void;
    mocks.getProject.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    act(() => {
      window.dispatchEvent(
        new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p1", resource_added: "r2" } }),
      );
    });
    expect(result.current).toEqual(pending);
    await act(async () => {
      release({
        resources: [
          resource("old", "/home/u/Projects/old"),
          resource("new", "/home/u/Projects/new", { kind: "repo", role: "primary" }),
        ],
      });
    });
    expect(result.current).toEqual(ready("/home/u/Projects/new"));
    expect(mocks.getProject).toHaveBeenCalledTimes(2);
  });

  it("no project, a project with no folder, or a failed read all fall back to home", async () => {
    mocks.layout = layoutWithMain(null);
    const none = renderHook(() => useLocalShellCwd());
    expect(none.result.current).toEqual(ready(null));
    expect(mocks.getProject).not.toHaveBeenCalled();

    mocks.layout = layoutWithMain(nexusLane);
    mocks.getProject.mockResolvedValueOnce({ resources: [] });
    const empty = renderHook(() => useLocalShellCwd());
    await waitFor(() => expect(empty.result.current).toEqual(ready(null)));

    mocks.getProject.mockRejectedValueOnce(new Error("offline"));
    const failed = renderHook(() => useLocalShellCwd());
    expect(failed.result.current).toEqual(pending);
    await waitFor(() => expect(failed.result.current).toEqual(ready(null)));
    expect(mocks.getProject).toHaveBeenCalledTimes(2);
  });
});
