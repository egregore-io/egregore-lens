// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LENS_COMMENT_THREADS_REFRESH_EVENT, LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { resetNerveIndexForTests, useProjectNerveIndex } from "./nerveIndex";

const list = vi.hoisted(() => vi.fn());
vi.mock("@/ui/extensions/host", () => ({ listProjectDocs: list }));
afterEach(() => { cleanup(); resetNerveIndexForTests(); list.mockReset(); });
function changed(detail: object) {
  act(() => { window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail })); });
}
const empty = (project_id: string, kind: string) => ({ project_id, kind, docs: [] });

it("shares a project read across rail and tab, and marks only changed kinds dirty while hidden", async () => {
  list.mockImplementation(empty);
  const first = renderHook(() => useProjectNerveIndex("a"));
  const second = renderHook(() => useProjectNerveIndex("a"));
  await waitFor(() => expect(first.result.current.total).toBe(0));
  expect(list).toHaveBeenCalledTimes(3);
  first.unmount();
  second.unmount();
  changed({ id: "a", page_read: "/a" });
  changed({ id: "b", doc_kind: "plans" });
  const revisit = renderHook(() => useProjectNerveIndex("a"));
  expect(revisit.result.current.total).toBe(0);
  revisit.unmount();
  changed({ id: "a", doc_kind: "docs" });
  expect(list).toHaveBeenCalledTimes(3);
  list.mockResolvedValueOnce({ ...empty("a", "docs"), docs: [{ slug: "new" }] });
  const stale = renderHook(() => useProjectNerveIndex("a"));
  expect(stale.result.current.total).toBe(0);
  await waitFor(() => expect(stale.result.current.total).toBe(1));
  expect(list).toHaveBeenCalledTimes(4);
  expect(list).toHaveBeenLastCalledWith("a", "docs");
});

it("never admits an older refresh or a snapshot belonging to a previous project", async () => {
  list.mockImplementation(empty);
  const view = renderHook((id: string) => useProjectNerveIndex(id), { initialProps: "a" });
  await waitFor(() => expect(view.result.current.total).toBe(0));
  let release!: (result: unknown) => void;
  list.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  changed({ id: "a", doc_kind: "plans" });
  await waitFor(() => expect(list).toHaveBeenCalledTimes(4));
  list.mockResolvedValueOnce({ ...empty("a", "plans"), docs: [{ slug: "fresh" }] });
  changed({ id: "a", doc_kind: "plans" });
  await waitFor(() => expect(view.result.current.total).toBe(1));
  await act(async () => release(empty("a", "plans")));
  expect(view.result.current.total).toBe(1);
  view.rerender("b");
  expect(view.result.current.total).toBeNull();
  await waitFor(() => expect(view.result.current.total).toBe(0));
});

it("loads only reports for Control Center and reuses them when the full Nerve Center opens", async () => {
  list.mockImplementation(empty);
  const reports = renderHook(() => useProjectNerveIndex("a", 0, undefined, "reports"));
  await waitFor(() => expect(reports.result.current.kinds.find(row => row.kind === "reports")?.docs).toEqual([]));
  changed({ id: "a", doc_kind: "plans" });
  expect(list).toHaveBeenCalledTimes(1);
  const tab = renderHook(() => useProjectNerveIndex("a"));
  await waitFor(() => expect(tab.result.current.total).toBe(0));
  expect(list).toHaveBeenCalledTimes(3);
});

it("refreshes only the folder containing a reassigned page", async () => {
  list.mockImplementation((id, kind) => ({ ...empty(id, kind), docs: [{ path: "/" + kind + "/a.md" }] }));
  const view = renderHook(() => useProjectNerveIndex("a"));
  await waitFor(() => expect(view.result.current.total).toBe(3));
  list.mockClear();
  act(() => {
    window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT, {
      detail: { change: "file_owner_changed", subjectKey: "/plans/a.md" },
    }));
  });
  await waitFor(() => expect(list.mock.calls).toEqual([["a", "plans"]]));
});
