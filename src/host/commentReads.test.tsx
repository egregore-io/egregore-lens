// @vitest-environment jsdom
// What one comment on a file asks of Nexus, with the screens that a person has open. The host, the port and the
// hooks are the real ones; the store is a stand-in that counts.
import { writeFileSync } from "node:fs";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useCommentThreads } from "@/ui/features/comments/useCommentThreads";
import { useFileComments } from "@/ui/features/comments/useFileComments";
import { useFileOwnership } from "@/ui/features/comments/useFileOwnership";
import { hostWorld, running, sleep, stopAll } from "./__tests__/hostWorld";

afterEach(stopAll);

/** The file open with its margin, its owner bar and `panels` panels, as the Files view has them. */
function screens(port: ReturnType<typeof createRuntimeCommentsPort>, file: string, panels: number) {
  const at = { kind: "file" as const, path: file, placement: { startLine: 3, endLine: 3, block: "paragraph" as const, anchor: "Check the totals" } };
  const margin = renderHook(() => {
    const comments = useFileComments(port, file);
    return { comments, owner: useFileOwnership({ port, path: file, marks: comments.marks, delivery: null, lastSent: comments.lastSent }) };
  });
  const shown = Array.from({ length: panels }, () => renderHook(() => useCommentThreads(port, at)));
  running.add(() => { margin.unmount(); shown.forEach(({ unmount }) => unmount()); });
  return { margin, shown };
}

async function readsOfOneComment(panels: number, others: number) {
  const { host, file, reads, most, reset } = hostWorld();
  await waitFor(() => expect(host.visit()).not.toBeNull(), { timeout: 8000 });
  const port = createRuntimeCommentsPort(host.comments);
  for (let i = 0; i < others; i++) {
    const { id } = await port.openThread({ kind: "file", path: file, placement: { startLine: 1, endLine: 1, block: "heading", anchor: "# Notes" } });
    await port.appendComment(id, "Earlier");
  }
  const { shown, margin } = screens(port, file, panels);
  await act(() => sleep(1500));
  reset();
  expect(await act(() => shown[0].result.current.startThread("Do they add up?"))).toMatchObject({ ok: true });
  await act(() => sleep(2000));
  for (const { result } of shown) expect(result.current.state.threads.flatMap(({ entries }) => entries.map(({ body }) => body))).toContain("Do they add up?");
  expect(margin.result.current.comments.marks).toHaveLength(others + 1);
  return { reads: reads().length, atOnce: most() };
}

// Before, one panel and no other discussion took 299 reads, 14 of them at once.
it.each([[1, 0], [1, 10], [1, 49], [3, 49]])("asks little for one comment with %i panels and %i other discussions", async (panels, others) => {
  const { reads, atOnce } = await readsOfOneComment(panels, others);
  expect(atOnce).toBeLessThanOrEqual(4);
  expect(reads).toBeLessThanOrEqual(panels === 1 ? 40 : 52);
}, 60_000);

it("asks nothing while the file is open and nothing happens, and looks at the file when the person comes back", async () => {
  const { host, nexus, file, reads, reset } = hostWorld();
  await waitFor(() => expect(host.visit()).not.toBeNull(), { timeout: 8000 });
  const port = createRuntimeCommentsPort(host.comments);
  const placement = { startLine: 3, endLine: 3, block: "paragraph" as const, anchor: "Check the totals" };
  const { id } = await port.openThread({ kind: "file", path: file, placement });
  await port.appendComment(id, "Do they add up?");
  const { margin } = screens(port, file, 1);
  await act(() => sleep(1500));
  reset();
  // Longer than any wait for changes, which is the only thing that goes on.
  await act(() => sleep(12_000));
  expect(reads()).toEqual([]);
  expect(nexus.calls.every(({ method }) => method === "changes")).toBe(true);
  expect(nexus.calls.length).toBeLessThanOrEqual(3);

  writeFileSync(file, "# Notes\n\nA new line\n\nCheck the totals\n");
  window.dispatchEvent(new Event("focus"));
  await waitFor(() => expect(margin.result.current.comments.marks[0]?.thread.location).toMatchObject({ startLine: 5 }), { timeout: 5000 });
}, 40_000);
