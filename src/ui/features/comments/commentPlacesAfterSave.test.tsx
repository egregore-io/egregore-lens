// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import { useFileComments } from "./useFileComments";

function commentsOn(count: number) {
  const observeFile = vi.fn(async () => ({ changed: true, projectId: null }));
  const threads = Array.from({ length: count }, (_, index) => ({ thread: { id: "thread" + index }, entries: [] }));
  const port = { listThreads: async () => ({ threads, olderThreads: null }), subscribe: () => () => {}, observeFile };
  return { observeFile, port: port as unknown as CommentsPort };
}

it("looks once where the comments are when the shown text changed, and reads the file again for that", async () => {
  const { port, observeFile } = commentsOn(1);
  const reload = vi.fn();
  const view = renderHook(({ text, path }) => useFileComments(port, path, reload, text), { initialProps: { text: "one\n", path: "/work/plan.md" } });
  await waitFor(() => expect(view.result.current.marks).toHaveLength(1));
  await waitFor(() => expect(observeFile).toHaveBeenCalledTimes(1));
  await act(async () => view.rerender({ text: "one\n", path: "/work/plan.md" }));
  expect(observeFile).toHaveBeenCalledTimes(1);
  await act(async () => view.rerender({ text: "zero\none\n", path: "/work/plan.md" }));
  expect(observeFile).toHaveBeenCalledTimes(2);
  expect(reload).toHaveBeenCalledTimes(2);
});

it("does not look when nobody commented on the file", async () => {
  const { port, observeFile } = commentsOn(0);
  const view = renderHook(({ text }) => useFileComments(port, "/work/plan.md", undefined, text), { initialProps: { text: "one\n" } });
  await waitFor(() => expect(view.result.current.loaded).toBe(true));
  await waitFor(() => expect(observeFile).toHaveBeenCalledTimes(1));
  await act(async () => view.rerender({ text: "two\n" }));
  expect(observeFile).toHaveBeenCalledTimes(1);
});
