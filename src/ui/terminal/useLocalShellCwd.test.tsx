// @vitest-environment jsdom
// the user's own Shell starts in the active project's folder (Coding Mode's rule:
// primary repo, else the first linked repo/folder), never the agent's runtime cwd, and falls
// back to the home folder (null → host default) only when there is no project, no folder or
// the read failed — a read still in flight is "pending", never home.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultLayout, createIdFactory, type SurfaceInstance } from "@/ui/workbench/protocol";
import { useSessionStore as useSessionSliceStore } from "@/stores/session/store/sessionStore";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useLocalShellCwd, useOperatorShellCwd } from "./useLocalShellCwd";

const mocks = vi.hoisted(() => {
  const getProject = vi.fn();
  const makeRuntime = () => ({ projects: { get: (id: string) => getProject(id) } });
  return { layout: null as unknown, getProject, makeRuntime, runtime: makeRuntime() };
});

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPortOptional: () => mocks.layout,
}));

// The runtime is a stable context value in the app; it only changes when a test replaces it.
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => mocks.runtime }));

function layoutWithMain(surface: SurfaceInstance | null) {
  const baseline = createDefaultLayout(createIdFactory());
  return {
    state: {
      ...baseline,
      surfaces: surface ? { [surface.id]: surface } : {},
      regions: {
        ...baseline.regions,
        main: { ...baseline.regions.main, activeSurfaceId: surface?.id ?? null },
        right: { ...baseline.regions.right, activeSurfaceId: null },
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
  title: "ace",
  closePolicy: "locked",
  regionAffinity: "main",
  extensionId: "lens.nexus",
  extensionSurfaceId: "nexus-conversation",
  params: {
    projectId: "p1",
    target: "ace",
    // The agent's own runtime folder must NOT become the shell's cwd.
    cwd: "/home/u/.nexus/agents/a_1/sessions/s_1",
  },
} as unknown as SurfaceInstance;

const ready = (cwd: string | null) => ({ status: "ready", cwd });
const pending = { status: "pending" };

describe("useLocalShellCwd", () => {
  beforeEach(() => {
    mocks.getProject.mockReset();
    mocks.runtime = mocks.makeRuntime();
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

  it("A→B→A never reuses A's earlier folder: pending until A's fresh read settles", async () => {
    const laneB = { ...nexusLane, id: "lane-2", params: { projectId: "p2", target: "builder" } } as SurfaceInstance;
    mocks.layout = layoutWithMain(nexusLane);
    mocks.getProject.mockResolvedValueOnce({ resources: [resource("old", "/home/u/Projects/a-old")] });
    const { result, rerender } = renderHook(() => useLocalShellCwd());
    await waitFor(() => expect(result.current).toEqual(ready("/home/u/Projects/a-old")));

    // B's read never settles while we are there.
    mocks.getProject.mockReturnValueOnce(new Promise(() => {}));
    mocks.layout = layoutWithMain(laneB);
    rerender();
    expect(result.current).toEqual(pending);
    // A's folders change while B is shown (B's listener ignores it).
    act(() => {
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p1" } }));
    });

    let releaseA!: (detail: unknown) => void;
    mocks.getProject.mockReturnValueOnce(new Promise((resolve) => { releaseA = resolve; }));
    mocks.layout = layoutWithMain(nexusLane);
    rerender();
    // Back on A: the first render already refuses the settled result of the earlier visit.
    expect(result.current).toEqual(pending);
    await waitFor(() => expect(mocks.getProject).toHaveBeenCalledTimes(3));
    expect(result.current).toEqual(pending);
    await act(async () => {
      releaseA({ resources: [resource("new", "/home/u/Projects/a-new", { role: "primary" })] });
    });
    expect(result.current).toEqual(ready("/home/u/Projects/a-new"));
  });

  it("a replaced runtime on the same project is pending until its own read settles", async () => {
    mocks.layout = layoutWithMain(nexusLane);
    mocks.getProject.mockResolvedValueOnce({ resources: [resource("old", "/home/u/Projects/old")] });
    const { result, rerender } = renderHook(() => useLocalShellCwd());
    await waitFor(() => expect(result.current).toEqual(ready("/home/u/Projects/old")));

    let release!: (detail: unknown) => void;
    mocks.getProject.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    mocks.runtime = mocks.makeRuntime();
    rerender();
    expect(result.current).toEqual(pending);
    await act(async () => {
      release({ resources: [resource("new", "/home/u/Projects/new")] });
    });
    expect(result.current).toEqual(ready("/home/u/Projects/new"));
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

  it("Run cannot arm on a failed or unproved project read, but can retry for the exact folder", async () => {
    const retryDetails = vi.fn();
    mocks.getProject.mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ project: { id: "different-project" }, resources: [] })
      .mockResolvedValueOnce({
        project: { id: "p1" }, resources: [resource("wrong", "/wrong", { project_id: "p2" })],
      })
      .mockResolvedValueOnce({
        project: { id: "p1" }, resources: [resource("repo", "/home/u/Projects/proved")],
      });
    const { result } = renderHook(() =>
      useOperatorShellCwd(null, "p1", "/home/u/.nexus/agents/a_1/sessions/s_1", retryDetails));
    expect(result.current).toEqual(pending);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await waitFor(() => expect(result.current.status).toBe("failed"));
      if (result.current.status !== "failed") throw new Error("Expected retryable project read failure");
      act(result.current.retry);
      expect(result.current).toEqual(pending);
    }
    await waitFor(() => expect(result.current).toMatchObject(ready("/home/u/Projects/proved")));
    expect(mocks.getProject.mock.calls).toEqual([["p1"], ["p1"], ["p1"], ["p1"]]);
    expect(retryDetails).not.toHaveBeenCalled();
  });

  it("an explicitly projectless session keeps its own folder, never the active pane's project", () => {
    const folder = "/home/u/.nexus/agents/a_1/sessions/s_1";
    const { result, rerender } = renderHook(
      ({ cwd }: { cwd?: string }) => useOperatorShellCwd(layoutWithMain(nexusLane), null, cwd),
      { initialProps: { cwd: folder } },
    );
    expect(result.current).toMatchObject(ready(folder));
    const saved = result.current;
    rerender({ cwd: "/home/u/.nexus/agents/a_1/sessions/s_2" });
    expect(result.current).toMatchObject(ready("/home/u/.nexus/agents/a_1/sessions/s_2"));
    expect(saved.status === "ready" && saved.isCurrent()).toBe(false);
    expect(mocks.getProject).not.toHaveBeenCalled();
  });

  it("no verified session folder or unknown project cannot arm an operator Shell", () => {
    const unproved = renderHook(() => useOperatorShellCwd(layoutWithMain(nexusLane), undefined, "/session"));
    expect(unproved.result.current.status).toBe("failed");
    const noFolder = renderHook(() => useOperatorShellCwd(null, null));
    expect(noFolder.result.current.status).toBe("failed");
    const relative = renderHook(() => useOperatorShellCwd(null, null, "../not-local"));
    expect(relative.result.current.status).toBe("failed");
    expect(mocks.getProject).not.toHaveBeenCalled();
  });

  it("a linked project folder as Windows writes it is the Shell's folder", async () => {
    const folder = "C:\\Users\\Ana\\My Projects\\shop";
    mocks.getProject.mockResolvedValueOnce({ project: { id: "p1" }, resources: [resource("shop", folder)] });
    const { result } = renderHook(() => useOperatorShellCwd(null, "p1"));
    await waitFor(() => expect(result.current).toMatchObject(ready(folder)));
  });

  it("only a proved project with no linked folder can use the exact-session fallback", async () => {
    mocks.getProject.mockResolvedValueOnce({ project: { id: "p1" }, resources: [] });
    const empty = renderHook(() => useOperatorShellCwd(null, "p1", "/session"));
    expect(empty.result.current).toEqual(pending);
    await waitFor(() => expect(empty.result.current).toMatchObject(ready("/session")));
    mocks.getProject.mockResolvedValueOnce({ project: { id: "p1" }, resources: [] });
    const noFallback = renderHook(() => useOperatorShellCwd(null, "p1"));
    expect(noFallback.result.current).toEqual(pending);
    await waitFor(() => expect(noFallback.result.current.status).toBe("failed"));
  });

  it("a rendered Run folder proof is retired at the project event, before repaint", async () => {
    mocks.getProject.mockResolvedValueOnce({
      project: { id: "p1" }, resources: [resource("old", "/home/u/Projects/old")],
    });
    const { result } = renderHook(() => useOperatorShellCwd(null, "p1"));
    await waitFor(() => expect(result.current).toMatchObject(ready("/home/u/Projects/old")));
    const old = result.current;
    if (old.status !== "ready") throw new Error("Expected live folder proof");
    expect(old.isCurrent()).toBe(true);
    mocks.getProject.mockReturnValueOnce(new Promise(() => {}));
    act(() => {
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p1" } }));
      expect(old.isCurrent()).toBe(false);
    });
    expect(result.current).toEqual(pending);
  });
});
