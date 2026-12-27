// @vitest-environment jsdom
import { LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { CommentThreads, TaskDiscussionMark, TaskDiscussionSummaries } from "@/ui/features/comments";
import { useCommentThreads } from "@/ui/features/comments/useCommentThreads";
import { LensRuntimeProvider } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import { commentsOverNexus } from "./__tests__/fakeCommentsStore";
import { createFakeActionItemsBackend, domainCommentsRuntime } from "./__tests__/fakeActionItemsBackend";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.lensElectron;
});

// The shared store has one change feed, and nothing is asked for when a window comes back.
const formerStore = it.skipIf(commentsOverNexus.use);

formerStore("refreshes the open thread and card via bus events and visibilitychange with zero background polling", async () => {
  vi.useFakeTimers();
  const backend = createFakeActionItemsBackend();
  backend.install();
  const task = { id: "a1", ref: "T-1", title: "Review", egregoreProjectId: "p1" } as PersistedActionItem;
  backend.table.set(task.id, task);
  const comments = domainCommentsRuntime();
  const thread = await comments.openThread({ kind: "task", v: 1, taskId: task.id });
  await comments.append(thread.id, { kind: "note", body: "Please review" });
  const view = render(
    <LensRuntimeProvider runtime={createTestRuntime({ comments })}>
      <CommentThreads subject={{ kind: "task", taskId: task.id }} />
      <TaskDiscussionSummaries tasks={[task]}><TaskDiscussionMark taskId={task.id} /></TaskDiscussionSummaries>
    </LensRuntimeProvider>,
  );
  await act(async () => {});
  expect(screen.getByText("Please review")).toBeTruthy();
  const pollCount = () => backend.state.calls.filter((call) => call.command === "comments.latest_entry_id").length;

  const reply = (body: string) => backend.comments.storeEntry(thread.id, {
    kind: "reply", author: { type: "agent", id: "Ace", label: "Ace" }, body, source: "local_script",
  });
  // No interval polling runs in the background.
  reply("Ready for review");
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(pollCount()).toBe(0);

  // Bus event (from live reply.sock or nudged CLI write) refreshes immediately.
  await act(async () => {
    window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT, {
      detail: { threadId: thread.id, subjectKind: "task", subjectKey: task.id, change: "appended" },
    }));
  });
  expect(screen.getByText("Ready for review")).toBeTruthy();
  expect(screen.getByRole("img", { name: /2 messages.*Last from Ace/ })).toBeTruthy();

  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  reply("One more detail");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(pollCount()).toBe(0);
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(pollCount()).toBe(1);
  expect(screen.getByText("One more detail")).toBeTruthy();
  expect(screen.getByRole("img", { name: /3 messages.*Last from Ace/ })).toBeTruthy();

  view.unmount();
  const pollsAtUnmount = pollCount();
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(pollCount()).toBe(pollsAtUnmount);
});

formerStore("keeps one visibility probe in flight and ignores a late response after the last subscriber leaves", async () => {
  let finish!: (id: string) => void;
  const runtime = domainCommentsRuntime();
  runtime.latestEntryId = vi.fn()
    .mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }))
    .mockResolvedValue("new-entry");
  const port = createRuntimeCommentsPort(runtime);
  const oldListener = vi.fn();
  const stop = port.subscribe(oldListener);
  document.dispatchEvent(new Event("visibilitychange"));
  document.dispatchEvent(new Event("visibilitychange"));
  document.dispatchEvent(new Event("visibilitychange"));
  expect(runtime.latestEntryId).toHaveBeenCalledTimes(1);
  stop();
  const newListener = vi.fn();
  const stopNew = port.subscribe(newListener);
  finish("old-entry");
  await Promise.resolve();
  expect(oldListener).not.toHaveBeenCalled();
  expect(newListener).not.toHaveBeenCalled();
  document.dispatchEvent(new Event("visibilitychange"));
  await Promise.resolve();
  await Promise.resolve();
  expect(newListener).toHaveBeenCalledOnce();
  stopNew();
});

it("refreshes a thread already on screen beyond the store's 50-thread read limit", async () => {
  const backend = createFakeActionItemsBackend();
  backend.install();
  backend.table.set("a1", { id: "a1", ref: "T-1", egregoreProjectId: "p1" } as PersistedActionItem);
  const port = createRuntimeCommentsPort(domainCommentsRuntime());
  const subject = { kind: "task", taskId: "a1" } as const;
  const oldest = await port.openThread(subject);
  for (let i = 1; i < 55; i++) await port.openThread(subject);
  const { result } = renderHook(() => useCommentThreads(port, subject));
  await act(async () => {});
  for (let i = 0; i < 5; i++) await act(() => result.current.loadOlderThreads());
  expect(result.current.state.threads.at(-1)?.thread.id).toBe(oldest.id);
  backend.comments.storeEntry(oldest.id, {
    kind: "reply", source: "local_script", author: { type: "agent", id: "Ace", label: "Ace" }, body: "Reviewed",
  });
  await act(async () => {
    window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT, {
      detail: { threadId: oldest.id, subjectKind: "task", subjectKey: "a1", change: "appended" },
    }));
  });
  expect(result.current.state.threads.at(-1)?.entries.at(-1)?.body).toBe("Reviewed");
  expect(result.current.state.threads).toHaveLength(55);
});
