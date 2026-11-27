// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT, LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import type { ProjectActivityListInput, ProjectActivityListResult } from "@/ui/extensions/host";
import { useProjectActivity } from "./useProjectActivity";

afterEach(cleanup);

function page(ids: number[], cursor: string | null = null): ProjectActivityListResult {
  return {
    items: ids.map(id => ({
      id: String(id), created_at: id, kind: "review", source_kind: "action_item_update", auto: false,
      actor: "Owner", summary: String(id), target_kind: "ticket", target_id: String(id),
      target_ref: null, ticket_id: String(id), ticket_ref: null,
    })),
    actors: ["Owner"], kinds: ["review"], has_more: !!cursor, next_cursor: cursor,
  };
}

function deferredPage() {
  let resolve!: (page: ProjectActivityListResult) => void;
  const promise = new Promise<ProjectActivityListResult>(done => { resolve = done; });
  return { promise, resolve };
}

it("keeps the expanded evidence visible until a quiet refresh reads through the previous boundary", async () => {
  const second = deferredPage();
  const fetcher = vi.fn<(input: ProjectActivityListInput) => Promise<ProjectActivityListResult>>()
    .mockResolvedValueOnce(page([5, 4], "old:4"))
    .mockResolvedValueOnce(page([3, 2], "old:2"))
    .mockResolvedValueOnce(page([6, 5], "new:5"))
    .mockReturnValueOnce(second.promise)
    .mockResolvedValueOnce(page([2, 1]));
  const { result } = renderHook(() => useProjectActivity("alpha", { limit: 2, overview: "key", fetcher }));
  await waitFor(() => expect(result.current.items).toHaveLength(2));
  await act(() => result.current.loadOlder());
  act(() => { window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT)); });
  await waitFor(() => expect(fetcher).toHaveBeenCalledWith(expect.objectContaining({ before_cursor: "new:5" })));
  expect(result.current.items.map(row => row.id)).toEqual(["5", "4", "3", "2"]);
  await act(async () => second.resolve(page([4, 3], "new:3")));
  await waitFor(() => expect(result.current.items.map(row => row.id)).toEqual(["6", "5", "4", "3", "2", "1"]));
  expect(result.current.hasMore).toBe(false);
});

it("skips changes explicitly scoped to another project and refreshes for unscoped and same-project changes", async () => {
  const fetcher = vi.fn(async () => page([4]));
  const { result } = renderHook(() => useProjectActivity("alpha", { fetcher }));
  await waitFor(() => expect(result.current.loading).toBe(false));
  await act(async () => {
    window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { projectId: "beta", kind: "decision" } }));
    window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { projectScope: "beta", kind: "column" } }));
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => { window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT, { detail: { subjectKind: "task", subjectKey: "t1" } })); });
  await act(async () => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { projectId: "alpha" } })); });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("preserves a pending Load older across refresh and resumes with the refreshed cursor", async () => {
  const older = deferredPage();
  const fetcher = vi.fn<(input: ProjectActivityListInput) => Promise<ProjectActivityListResult>>()
    .mockResolvedValueOnce(page([5], "old:5"))
    .mockReturnValueOnce(older.promise)
    .mockResolvedValueOnce(page([5], "new:5"))
    .mockResolvedValueOnce(page([4], "new:4"))
    .mockResolvedValueOnce(page([3]));
  const { result } = renderHook(() => useProjectActivity("alpha", { limit: 1, fetcher }));
  await waitFor(() => expect(result.current.items).toHaveLength(1));
  act(() => { void result.current.loadOlder(); });
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  act(() => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT)); });
  await act(async () => older.resolve(page([4], "old:4")));
  await waitFor(() => expect(fetcher).toHaveBeenCalledWith(expect.objectContaining({ before_cursor: "new:5" })));
  expect(result.current.items.map(row => row.id)).toEqual(["5", "4"]);
  await act(() => result.current.loadOlder());
  expect(fetcher).toHaveBeenLastCalledWith(expect.objectContaining({ before_cursor: "new:4" }));
  expect(result.current.items.map(row => row.id)).toEqual(["5", "4", "3"]);
});

it.each(["project", "filter"] as const)("clears evidence and discards a late page after a %s change", async change => {
  const older = deferredPage();
  const next = deferredPage();
  const fetcher = vi.fn<(input: ProjectActivityListInput) => Promise<ProjectActivityListResult>>()
    .mockResolvedValueOnce(page([5], "old:5")).mockReturnValueOnce(older.promise).mockReturnValueOnce(next.promise);
  const { result, rerender } = renderHook(({ id, actor }) => useProjectActivity(id, { actor, fetcher }), {
    initialProps: { id: "alpha", actor: "" },
  });
  await waitFor(() => expect(result.current.items).toHaveLength(1));
  act(() => { void result.current.loadOlder(); });
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  rerender(change === "project" ? { id: "beta", actor: "" } : { id: "alpha", actor: "Owner" });
  expect(result.current.items).toEqual([]);
  expect(result.current.loading).toBe(true);
  await act(async () => next.resolve(page([9])));
  await act(async () => older.resolve(page([4], "old:4")));
  expect(result.current.items.map(row => row.id)).toEqual(["9"]);
  expect(result.current.hasMore).toBe(false);
});
