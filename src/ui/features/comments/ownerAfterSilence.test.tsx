// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import { useFileOwnership } from "./useFileOwnership";

afterEach(() => { vi.useRealTimers(); });

it("takes the line about Nexus away once it is told that the connection is back, and asks no more then", async () => {
  vi.useFakeTimers();
  const getFileOwner = vi.fn().mockRejectedValueOnce(new Error("Comments need Nexus, which cannot be reached right now."))
    .mockResolvedValue({ owner: null });
  let changed = (_change: object) => {};
  const port = { getFileOwner, subscribe: (listener: typeof changed) => { changed = listener; return () => undefined; } } as unknown as CommentsPort;
  const { result, unmount } = renderHook(() => useFileOwnership({ port, path: "/work/notes.md", marks: [], delivery: null }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(result.current.error).toContain("cannot be reached");
  // Nobody asks again by the clock.
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(getFileOwner).toHaveBeenCalledTimes(1);
  changed({ subjectKind: null, subjectKey: null, change: null });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(result.current.error).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(getFileOwner).toHaveBeenCalledTimes(2);

  getFileOwner.mockRejectedValue(new Error("Gone"));
  unmount();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(getFileOwner).toHaveBeenCalledTimes(2);
});
