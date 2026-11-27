import { expect, it, vi } from "vitest";
import { createTauriPythonRuntime } from "./tauriPythonRuntime";
import { invokeBackend } from "../transports/nativeBackend";
vi.mock("../transports/nativeBackend", async (load) => ({
  ...(await load<object>()),
  invokeBackend: vi.fn(),
}));

it("uses the version and thread selected by the Files review for every wire command", async () => {
  const review = createTauriPythonRuntime().comments.review;
  const path = "/tmp/mock.html",
    version = 2,
    thread = "th";
  const note = {
    path,
    version,
    page: 1,
    rect: [0, 0, 1, 1] as [number, number, number, number],
    body: "Change",
  };
  await review.open(path);
  await review.content(path, version);
  await review.note(note);
  await review.edit({ path, version, edits: [] });
  await review.sendEntry(path, thread);
  await review.keep(path, thread, version);
  await review.remove(path, thread);
  expect(vi.mocked(invokeBackend).mock.calls).toEqual([
    ["comments.review_open", { path }],
    ["comments.review_content", { path, version }],
    ["comments.review_note", note],
    ["comments.review_edit", { path, version, edits: [] }],
    ["comments.review_send_entry", { path, thread_id: thread }],
    ["comments.review_keep", { path, thread_id: thread, version }],
    ["comments.review_remove", { path, thread_id: thread }],
  ]);
});
