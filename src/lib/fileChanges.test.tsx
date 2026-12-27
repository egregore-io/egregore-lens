// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { useCleanFilePreviewRefresh } from "@/ui/features/explorer/useCleanFilePreviewRefresh";
import { useFileLooks } from "./fileChanges";

let heard: Set<(event: { path: string }) => void>;
const watchFile = vi.fn();
const change = (path: string) => act(() => { for (const each of [...heard]) each({ path }); });

beforeEach(() => {
  vi.useFakeTimers();
  heard = new Set();
  watchFile.mockClear();
  (window as { lensElectron?: unknown }).lensElectron = {
    watchFile,
    on: (_event: string, handler: (event: { path: string }) => void) => { heard.add(handler); return () => heard.delete(handler); },
  };
});
afterEach(() => {
  cleanup();
  delete (window as { lensElectron?: unknown }).lensElectron;
  vi.useRealTimers();
});

it("asks nothing by itself, looks once at a change and once when the person comes back", async () => {
  const look = vi.fn();
  renderHook(() => useFileLooks("/a.md", true, look));
  await vi.advanceTimersByTimeAsync(600_000);
  expect(look).not.toHaveBeenCalled();
  change("/a.md");
  change("/b.md");
  expect(look).toHaveBeenCalledTimes(1);
  act(() => { window.dispatchEvent(new Event("focus")); });
  expect(look).toHaveBeenCalledTimes(2);
});

it("neither watches nor looks at a file that nobody can see, and looks once when it can be seen again", () => {
  const look = vi.fn();
  const view = renderHook(({ onScreen }) => useFileLooks("/a.md", onScreen, look), { initialProps: { onScreen: true } });
  view.rerender({ onScreen: false });
  expect(watchFile.mock.calls).toEqual([["/a.md", true], ["/a.md", false]]);
  change("/a.md");
  act(() => { window.dispatchEvent(new Event("focus")); });
  expect(look).not.toHaveBeenCalled();
  view.rerender({ onScreen: true });
  expect(look).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(watchFile).toHaveBeenLastCalledWith("/a.md", false);
});

const file = (stamp: string) => ({ path: "/a.md", contents: stamp, file_stamp: stamp }) as WorkspaceFileReadResult;

it("reads a change that comes during a read once more, from the text that was just shown", async () => {
  const done: (() => void)[] = [];
  const refresh = vi.fn((_file: WorkspaceFileReadResult, _still: () => boolean) => new Promise<void>((end) => done.push(end)));
  const view = renderHook(({ shown }) => useCleanFilePreviewRefresh(shown, refresh, true), { initialProps: { shown: file("one") } });
  change("/a.md");
  change("/a.md");
  change("/a.md");
  expect(refresh).toHaveBeenCalledTimes(1);
  await act(async () => { view.rerender({ shown: file("two") }); done[0]!(); });
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(refresh.mock.calls[1]![0].file_stamp).toBe("two");
  await act(async () => { done[1]!(); });
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("never touches a file that is being written in, and looks when that is over", async () => {
  const refresh = vi.fn(async (_file: WorkspaceFileReadResult, _still: () => boolean) => undefined);
  const view = renderHook(({ enabled }) => useCleanFilePreviewRefresh(file("one"), refresh, enabled), { initialProps: { enabled: true } });
  await act(async () => { change("/a.md"); });
  const still = refresh.mock.calls[0]![1];
  view.rerender({ enabled: false });
  expect(still()).toBe(false);
  await act(async () => { change("/a.md"); window.dispatchEvent(new Event("focus")); });
  expect(refresh).toHaveBeenCalledTimes(1);
  await act(async () => { view.rerender({ enabled: true }); });
  expect(refresh).toHaveBeenCalledTimes(2);
});
