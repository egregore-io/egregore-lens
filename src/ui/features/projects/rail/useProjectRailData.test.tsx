// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BackendTimeoutError } from "@/lib/backendTimeout";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useProjectRailData } from "./useProjectRailData";

const port = vi.hoisted(() => ({ listSessions: vi.fn(async () => []), listProjects: vi.fn() }));
vi.mock("@/stores/session/sessionArchive", () => ({ useSessionArchivePort: () => port }));
vi.mock("@/lib/useSubscribe", () => ({ useSubscribe: () => undefined }));
afterEach(cleanup);

it("re-reads the project list when the global bridge announces an archive or restore", async () => {
  port.listProjects.mockResolvedValueOnce([{ id: "p", status: "active" }])
    .mockResolvedValueOnce([{ id: "p", status: "archived" }])
    .mockResolvedValueOnce([{ id: "p", status: "active" }]);
  const { result } = renderHook(() => useProjectRailData(true));
  await waitFor(() => expect(result.current.projects[0]?.status).toBe("active"));
  act(() => window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p" } })));
  await waitFor(() => expect(result.current.projects[0]?.status).toBe("archived"));
  act(() => window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p" } })));
  await waitFor(() => expect(result.current.projects[0]?.status).toBe("active"));
});

it("marks projectsInventoryWitness non-current while a project list refresh is pending or failed", async () => {
  let resolvePending!: (rows: Array<{ id: string; status: string }>) => void;
  port.listProjects
    .mockResolvedValueOnce([{ id: "p1", status: "active" }])
    .mockImplementationOnce(() => new Promise((resolve) => { resolvePending = resolve; }))
    .mockRejectedValueOnce(new Error("Projects unavailable"));

  const { result } = renderHook(() => useProjectRailData(true));
  await waitFor(() => expect(result.current.projectsInventoryWitness.current).toBe(true));
  expect(result.current.projectsInventoryWitness.isCurrent?.()).toBe(true);

  act(() => window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p2" } })));
  expect(result.current.projectsInventoryWitness.current).toBe(false);
  expect(result.current.projectsInventoryWitness.isCurrent?.()).toBe(false);

  await act(async () => resolvePending([{ id: "p1", status: "active" }, { id: "p2", status: "active" }]));
  await waitFor(() => expect(result.current.projectsInventoryWitness.current).toBe(true));
  expect(result.current.projectsInventoryWitness.isCurrent?.()).toBe(true);

  act(() => window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p2" } })));
  await waitFor(() => expect(result.current.projectsError).toContain("Projects unavailable"));
  expect(result.current.projectsInventoryWitness.current).toBe(false);
  expect(result.current.projectsInventoryWitness.isCurrent?.()).toBe(false);
});

it("keeps an older epoch inventory witness permanently non-current once a newer refresh starts and settles", async () => {
  let resolveRestore!: (rows: Array<{ id: string; status: string }>) => void;
  port.listProjects
    .mockResolvedValueOnce([{ id: "p1", status: "active" }, { id: "p2", status: "archived" }])
    .mockImplementationOnce(() => new Promise((resolve) => { resolveRestore = resolve; }));

  const { result } = renderHook(() => useProjectRailData(true));
  await waitFor(() => expect(result.current.projectsInventoryWitness.current).toBe(true));
  const epoch1Witness = result.current.projectsInventoryWitness;
  expect(epoch1Witness.isCurrent?.()).toBe(true);

  act(() => window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p2" } })));
  expect(epoch1Witness.isCurrent?.()).toBe(false);

  await act(async () => resolveRestore([{ id: "p1", status: "active" }, { id: "p2", status: "active" }]));
  await waitFor(() => expect(result.current.projectsInventoryWitness.current).toBe(true));
  expect(result.current.projectsInventoryWitness.isCurrent?.()).toBe(true);
  expect(epoch1Witness.isCurrent?.()).toBe(false);
});

it("keeps a quiet loading state and retries automatically on bridge timeout, surfacing errors only on real bridge failure", async () => {
  vi.useFakeTimers();
  try {
    port.listSessions.mockResolvedValue([]);
    port.listProjects
      .mockRejectedValueOnce(new BackendTimeoutError("projects.list_projects", 3000))
      .mockResolvedValueOnce([{ id: "p-ready", name: "Alpha", status: "active" }]);

    const { result, unmount } = renderHook(() => useProjectRailData(true));
    await act(async () => {
      await Promise.resolve();
    });

    // After timeout: no error banner, still quietly loading, inventory not yet current.
    expect(result.current.projectsError).toBeNull();
    expect(result.current.projectsLoading).toBe(true);
    expect(result.current.projectsInventoryWitness.current).toBe(false);

    // Retry fires after backoff and resolves cleanly.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(result.current.projects).toHaveLength(1);
    expect(result.current.projects[0]?.id).toBe("p-ready");
    expect(result.current.projectsError).toBeNull();
    expect(result.current.projectsLoading).toBe(false);
    expect(result.current.projectsInventoryWitness.current).toBe(true);

    // Unmount during a pending timeout retry cancels any further listProjects call.
    port.listProjects.mockRejectedValueOnce(new BackendTimeoutError("projects.list_projects", 3000));
    const callsBefore = port.listProjects.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p-ready" } }));
      await Promise.resolve();
    });
    expect(port.listProjects).toHaveBeenCalledTimes(callsBefore + 1);
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(port.listProjects).toHaveBeenCalledTimes(callsBefore + 1);
  } finally {
    vi.useRealTimers();
  }
});

it("does not reread Projects or retire a healthy inventory witness during Sessions-only timeout retries", async () => {
  vi.useFakeTimers();
  try {
    port.listProjects.mockReset();
    port.listSessions.mockReset();
    port.listProjects.mockResolvedValueOnce([{ id: "p-healthy", name: "Healthy", status: "active" }]);
    port.listSessions
      .mockRejectedValueOnce(new BackendTimeoutError("list_sessions", 3000))
      .mockRejectedValueOnce(new BackendTimeoutError("list_sessions", 3000))
      .mockResolvedValueOnce([]);

    const { result } = renderHook(() => useProjectRailData(true));
    await act(async () => {
      await Promise.resolve();
    });

    expect(port.listProjects).toHaveBeenCalledTimes(1);
    expect(result.current.projects).toHaveLength(1);
    expect(result.current.projectsLoading).toBe(false);
    expect(result.current.projectsInventoryWitness.current).toBe(true);
    expect(result.current.projectsInventoryWitness.isCurrent?.()).toBe(true);
    expect(result.current.sessionsLoading).toBe(true);
    expect(result.current.sessionsError).toBeNull();

    const witnessBeforeRetry = result.current.projectsInventoryWitness;

    // First and second Sessions retries must NOT re-invoke listProjects or retire Projects inventory.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(port.listProjects).toHaveBeenCalledTimes(1);
    expect(witnessBeforeRetry.isCurrent?.()).toBe(true);
    expect(result.current.projectsInventoryWitness.current).toBe(true);
    expect(result.current.projectsLoading).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(port.listProjects).toHaveBeenCalledTimes(1);
    expect(witnessBeforeRetry.isCurrent?.()).toBe(true);
    expect(result.current.sessionsLoading).toBe(false);
    expect(result.current.sessionsError).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("preserves a genuine Projects error while unrelated Sessions retries run", async () => {
  vi.useFakeTimers();
  try {
    port.listProjects.mockReset();
    port.listSessions.mockReset();
    port.listProjects.mockRejectedValueOnce(new Error("Projects database unavailable"));
    port.listSessions
      .mockRejectedValueOnce(new BackendTimeoutError("list_sessions", 3000))
      .mockResolvedValueOnce([]);

    const { result } = renderHook(() => useProjectRailData(true));
    await act(async () => {
      await Promise.resolve();
    });

    expect(port.listProjects).toHaveBeenCalledTimes(1);
    expect(result.current.projectsError).toContain("Projects database unavailable");
    expect(result.current.projectsLoading).toBe(false);
    expect(result.current.sessionsLoading).toBe(true);

    // Sessions retry runs, resolves Sessions, and leaves the genuine Projects error untouched.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(port.listProjects).toHaveBeenCalledTimes(1);
    expect(result.current.projectsError).toContain("Projects database unavailable");
    expect(result.current.projectsLoading).toBe(false);
    expect(result.current.sessionsLoading).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("coalesces a burst while retiring the inventory witness immediately", async () => {
  port.listProjects.mockReset();
  let finish!: (value: { id: string }[]) => void;
  port.listProjects.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue([{ id: "latest" }]);
  const { result, rerender } = renderHook(ready => useProjectRailData(ready), { initialProps: false });
  rerender(true);
  act(() => {
    for (let i = 0; i < 5; i++) window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT));
  });
  expect(port.listProjects).toHaveBeenCalledTimes(1);
  expect(result.current.projectsInventoryWitness.current).toBe(false);
  await act(async () => finish([{ id: "obsolete" }]));
  await waitFor(() => expect(result.current.projects[0]?.id).toBe("latest"));
  expect(port.listProjects).toHaveBeenCalledTimes(2);
});

it("humanizes bridge queue overflow errors in the projects rail", async () => {
  port.listProjects.mockReset();
  port.listProjects.mockRejectedValueOnce(new Error("Electron bridge is busy (invoke queue capacity exceeded)"));
  const { result } = renderHook(() => useProjectRailData(true));
  await waitFor(() =>
    expect(result.current.projectsError).toBe("Lens is busy right now. Please try again in a moment."),
  );
});
