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
  await review.sendEntry(path, thread, version, "entry-exact");
  await review.keep(path, thread, version);
  await review.remove(path, thread);
  await review.recordSave({
    path,
    author: "You",
    summary: "Quick save",
    kind: "manual",
    mergeWindowSec: 120,
    expectedSha256: "abc123",
    acceptedSuggestionIds: ["SUG-1234abcd"],
  });
  await review.suggestionCreate({
    path,
    threadId: thread,
    author: "Builder",
    summary: "Fix typo",
    kind: "text_replace",
    page: 1,
    rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.05 },
    beforeText: "teh",
    afterText: "the",
    anchorKey: "p1:span0",
    payload: { confidence: 0.9 },
  });
  await review.suggestionSetStatus({
    path,
    suggestionId: "SUG-1234abcd",
    status: "accepted",
  });
  await review.restoreVersion(path, version);
  expect(vi.mocked(invokeBackend).mock.calls).toEqual([
    ["comments.review_open", { path }],
    ["comments.review_content", { path, version }],
    ["comments.review_note", note],
    ["comments.review_edit", { path, version, edits: [] }],
    ["comments.review_send_entry", { path, thread_id: thread }],
    ["comments.review_send_entry", { path, thread_id: thread, version, entry_id: "entry-exact" }],
    ["comments.review_keep", { path, thread_id: thread, version }],
    ["comments.review_remove", { path, thread_id: thread }],
    [
      "comments.review_record_save",
      {
        path,
        author: "You",
        summary: "Quick save",
        kind: "manual",
        merge_window_sec: 120,
        expected_sha256: "abc123",
        accepted_suggestion_ids: ["SUG-1234abcd"],
      },
    ],
    [
      "comments.review_suggestion_create",
      {
        path,
        thread_id: thread,
        author: "Builder",
        summary: "Fix typo",
        kind: "text_replace",
        page: 1,
        rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.05 },
        before_text: "teh",
        after_text: "the",
        anchor_key: "p1:span0",
        payload: { confidence: 0.9 },
      },
    ],
    [
      "comments.review_suggestion_set_status",
      { path, suggestion_id: "SUG-1234abcd", status: "accepted" },
    ],
    ["comments.review_restore_version", { path, version }],
  ]);
});
