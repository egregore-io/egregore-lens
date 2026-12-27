// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import type { LensCommentsRuntime } from "../LensRuntimeContract";
import { sharedComments, type DiscussionsBridge } from "./sharedComments";

const former = () => Object.fromEntries(["review", "listThreads", "append", "address", "getFileOwner", "setFileOwner"]
  .map(name => [name, vi.fn()])) as unknown as LensCommentsRuntime;

it("leaves today's comments as they are without the bridge", () => {
  const today = former();
  expect(sharedComments(today, undefined)).toBe(today);
});

it("hands every comment command over, and keeps only file versions", async () => {
  const today = former();
  const stop = vi.fn();
  const bridge = { operations: ["listThreads", "append", "address", "lookup", "getFileOwner", "setFileOwner"], call: vi.fn<DiscussionsBridge["call"]>(async () => ({ ok: true, value: "answer" })), watch: vi.fn(() => stop), boardChanged: vi.fn() };
  const comments = sharedComments(today, bridge);
  expect(await comments.append("thread", { kind: "note", body: "Look" })).toBe("answer");
  expect(bridge.call).toHaveBeenCalledWith("append", ["thread", { kind: "note", body: "Look" }]);
  expect(today.append).not.toHaveBeenCalled();
  expect(comments.review).toBe(today.review);
  await comments.getFileOwner!("/note");
  await comments.setFileOwner!("/note", null);
  expect(bridge.call).toHaveBeenCalledWith("getFileOwner", ["/note"]);
  expect(bridge.call).toHaveBeenCalledWith("setFileOwner", ["/note", null]);
  expect(today.getFileOwner).not.toHaveBeenCalled();
  expect(today.setFileOwner).not.toHaveBeenCalled();
  bridge.call.mockResolvedValueOnce({ ok: false, kind: "stale_revision", message: "Read again" });
  await expect(comments.append("thread", { kind: "note", body: "Look" })).rejects.toMatchObject({ kind: "stale_revision", message: "Read again" });
  bridge.call.mockResolvedValueOnce({ ok: false, kind: null, message: "Failed" });
  await expect(comments.address("entry", [])).rejects.toThrow("Failed");
  expect(await comments.lookup!("TH-1")).toBe("answer");
  const changed = vi.fn();
  expect(comments.subscribeSubject!({ kind: "task", taskId: "a" }, changed)).toBe(stop);
  comments.subscribeChanges!(changed);
  expect(bridge.watch.mock.calls).toEqual([[{ kind: "task", taskId: "a" }, changed], [null, changed]]);
  window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { id: "a" } }));
  window.dispatchEvent(new Event(LENS_ACTION_ITEMS_REFRESH_EVENT));
  expect(bridge.boardChanged.mock.calls).toEqual([["a"], [null]]);
});

it("hands the reviews over by file, and leaves design runs where their folders are", async () => {
  const today = former();
  Object.assign(today, { review: { run: vi.fn(), runScope: vi.fn(), branchRun: vi.fn(), open: vi.fn() } });
  const file = { file_id: "file_1", project_id: "p", path: "/w/pier.html", marks: [], versions: [] };
  const bridge = { operations: ["append", "review.open", "review.note", "review.content"], watch: vi.fn(), boardChanged: vi.fn(),
    call: vi.fn<DiscussionsBridge["call"]>(async (operation) => ({ ok: true, value: operation === "review.content" ? { bytes: new Uint8Array([104, 105]), mimeType: "text/html" } : file })) };
  const comments = sharedComments(today, bridge);
  expect(Object.keys(comments).some(name => name.startsWith("review."))).toBe(false);
  await comments.review.note({ path: "/w/pier.html", version: 1, page: 1, rect: [0, 0, 1, 1], body: "Wider" });
  expect(await comments.review.content("/w/pier.html", 1)).toEqual({ data_url: "data:text/html;base64,aGk=" });
  const ref = { fileId: "file_1", projectId: "p" };
  expect(bridge.call.mock.calls).toEqual([["review.open", [{ path: "/w/pier.html" }]],
    ["review.note", [ref, { version: 1, page: 1, rect: [0, 0, 1, 1], body: "Wider" }]], ["review.content", [ref, 1]]]);
  expect(today.review.open).not.toHaveBeenCalled();
  await comments.review.run("/w/run");
  expect(today.review.run).toHaveBeenCalledWith("/w/run");
});
