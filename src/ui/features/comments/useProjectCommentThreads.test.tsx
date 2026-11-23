// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CommentsChange, ProjectTaskCommentThread } from "@/ports/comments/CommentsPort";
import { TaskDiscussionSummaries } from "./index";

const port = vi.hoisted(() => ({
  listTaskCommentThreads: vi.fn(),
  subscribe: vi.fn(),
}));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({ useRuntimeCommentsPort: () => port }));

const commentThread = (state: "open" | "closed"): ProjectTaskCommentThread => ({
  taskId: "task", threadId: "discussion", state, createdAt: 1, count: 0, latest: null,
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("refreshes the project badge and list together after a close, a reopen, or an external reply", async () => {
  let signal!: (change: CommentsChange) => void;
  const stop = vi.fn();
  port.subscribe.mockImplementation((listener) => { signal = listener; return stop; });
  port.listTaskCommentThreads.mockResolvedValue([commentThread("open")]);
  const hook = renderHook(() => TaskDiscussionSummaries.useProject("project", [{ id: "task" }, { id: "other" }]));
  await waitFor(() => expect(hook.result.current.threads?.[0]?.state).toBe("open"));
  expect(port.listTaskCommentThreads).toHaveBeenCalledWith(["other", "task"]);
  act(() => signal({ subjectKey: "elsewhere", threadId: "foreign", subjectKind: "task", change: "opened" }));
  expect(port.listTaskCommentThreads).toHaveBeenCalledTimes(1);
  for (const [change, state] of [["closed", "closed"], ["reopened", "open"]] as const) {
    port.listTaskCommentThreads.mockResolvedValue([commentThread(state)]);
    act(() => signal({ subjectKey: "task", threadId: "discussion", subjectKind: "task", change }));
    await waitFor(() => expect(hook.result.current.threads?.[0]?.state).toBe(state));
    expect(port.listTaskCommentThreads).toHaveBeenLastCalledWith(["task"]);
  }
  port.listTaskCommentThreads.mockResolvedValue([{ ...commentThread("open"), count: 1 }]);
  act(() => signal({ subjectKey: null, threadId: null, subjectKind: null, change: null }));
  await waitFor(() => expect(hook.result.current.threads?.[0]?.count).toBe(1));
  hook.unmount();
  expect(stop).toHaveBeenCalledOnce();
});

it("does not publish a previous project's late result or claim an empty project on failure", async () => {
  let complete!: (rows: ProjectTaskCommentThread[]) => void;
  port.subscribe.mockReturnValue(() => {});
  port.listTaskCommentThreads.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }))
    .mockRejectedValueOnce(new Error("Store unavailable"));
  const hook = renderHook(({ id }) => TaskDiscussionSummaries.useProject(id, [{ id: "task" }]), { initialProps: { id: "first" } });
  hook.rerender({ id: "second" });
  await waitFor(() => expect(hook.result.current.unavailable).toBe(true));
  await act(async () => complete([commentThread("open")]));
  expect(hook.result.current.threads).toBeNull();
});

it("does not query a project from the Projects home", () => {
  renderHook(() => TaskDiscussionSummaries.useProject(null, []));
  expect(port.listTaskCommentThreads).not.toHaveBeenCalled();
  expect(port.subscribe).not.toHaveBeenCalled();
});
