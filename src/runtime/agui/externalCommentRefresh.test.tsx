// @vitest-environment jsdom
import { OUT_OF_PROCESS_SAFETY_POLL_MS } from "@/runtime/lanes/boardLane";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { CommentThreads, TaskDiscussionMark, TaskDiscussionSummaries } from "@/ui/features/comments";
import { useCommentThreads } from "@/ui/features/comments/useCommentThreads";
import { LensRuntimeProvider } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import { createFakeActionItemsBackend, domainCommentsRuntime } from "./__tests__/fakeActionItemsBackend";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.lensElectron;
});

it("refreshes the open thread and card after an external append, sharing one visible poll", async () => {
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
  const reads = () => backend.state.calls.filter((call) => call.command === "comments.threads_list").length;
  // T-1170 B3: the probe is the named slow safety poll for out-of-process writers.
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(OUT_OF_PROCESS_SAFETY_POLL_MS); });

  const reply = (body: string) => backend.comments.storeEntry(thread.id, {
    kind: "reply", author: { type: "agent", id: "Alpha", label: "Alpha" }, body, source: "local_script",
  });
  // The script writes SQLite without delivering an AG-UI event. It can
  // finish between the initial page read and our first poll.
  reply("Ready for review");
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(pollCount()).toBe(0);                         // the 3 s poll is retired
  await tick();
  expect(screen.getByText("Ready for review")).toBeTruthy();
  expect(screen.getByRole("img", { name: /2 messages.*Last from Ada/ })).toBeTruthy();
  expect(pollCount()).toBe(1);
  const firstReads = reads();
  await tick();
  expect(pollCount()).toBe(2);
  expect(reads()).toBe(firstReads);

  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  reply("One more detail");
  await tick();
  expect(pollCount()).toBe(2);
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(screen.getByText("One more detail")).toBeTruthy();
  expect(screen.getByRole("img", { name: /3 messages.*Last from Ada/ })).toBeTruthy();

  view.unmount();
  const pollsAtUnmount = pollCount();
  await tick();
  expect(pollCount()).toBe(pollsAtUnmount);
});

it("keeps one probe in flight and ignores a late response after the last subscriber leaves", async () => {
  vi.useFakeTimers();
  let finish!: (id: string) => void;
  const runtime = domainCommentsRuntime();
  runtime.latestEntryId = vi.fn()
    .mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }))
    .mockResolvedValue("new-entry");
  const port = createRuntimeCommentsPort(runtime);
  const oldListener = vi.fn();
  const stop = port.subscribe(oldListener);
  await vi.advanceTimersByTimeAsync(3 * OUT_OF_PROCESS_SAFETY_POLL_MS);   // three ticks, one probe in flight
  expect(runtime.latestEntryId).toHaveBeenCalledTimes(1);
  stop();
  const newListener = vi.fn();
  const stopNew = port.subscribe(newListener);
  finish("old-entry");
  await Promise.resolve();
  expect(oldListener).not.toHaveBeenCalled();
  expect(newListener).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(OUT_OF_PROCESS_SAFETY_POLL_MS);
  expect(newListener).toHaveBeenCalledOnce();
  stopNew();
});

it("refreshes a thread already on screen beyond the store's 50-thread read limit", async () => {
  vi.useFakeTimers();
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
    kind: "reply", source: "local_script", author: { type: "agent", id: "Alpha", label: "Alpha" }, body: "Reviewed",
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(OUT_OF_PROCESS_SAFETY_POLL_MS); });
  expect(result.current.state.threads.at(-1)?.entries.at(-1)?.body).toBe("Reviewed");
  expect(result.current.state.threads).toHaveLength(55);
});
