import { afterEach, expect, it, vi } from "vitest";
import { discussionChanges } from "./discussionChanges";
import { ipcLensStore, LensStoreError, pairedLensStore } from "./storage/transport";

afterEach(() => vi.useRealTimers());
const event = { subject: "task:a", mutationId: "m", seq: 9, revision: 2, operation: "append", committedAtMs: 12 };
const page = { gap: false, reason: null, events: [], nextSeq: 8, latestSeq: 8, currentRevision: 3, bootEpoch: "a" };

it("omits subject across both transports while scoped watches still reject foreign events", async () => {
  const changed = { ...page, events: [event], latestSeq: 10, nextSeq: 9 };
  const request = vi.fn().mockResolvedValue({ status: 200, body: changed });
  const invoke = vi.fn().mockResolvedValue(changed);
  for (const api of [ipcLensStore(invoke), pairedLensStore(request)]) {
    await expect(api.changes({ afterSeq: 8 })).resolves.toEqual(changed);
    await expect(api.changes({ subject: "task:b", afterSeq: 8 })).rejects.toMatchObject({ kind: "invalid_response" });
  }
  expect(request.mock.calls[0][0].path).toBe("/api/v1/lens/store/changes?afterSeq=8");
  expect(invoke.mock.calls[0]).toEqual(["lens.store.changes", { afterSeq: 8 }]);
});

it("shares one cursor, skips backlog, coalesces changes, and never exposes event data", async () => {
  vi.useFakeTimers();
  let visit = 1;
  const changes = vi.fn().mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, events: [event], latestSeq: 22, nextSeq: 9 })
    .mockResolvedValueOnce({ ...page, gap: true, bootEpoch: "b", latestSeq: 1 })
    .mockImplementationOnce(async () => { visit++; return { ...page, events: [event] }; });
  const subscribe = discussionChanges({ changes }, () => visit);
  const first = vi.fn(), second = vi.fn();
  const leave = subscribe(first);
  const stop = subscribe(second);
  await vi.advanceTimersByTimeAsync(0);
  expect(changes.mock.calls.map(([r]) => r.afterSeq)).toEqual([0, 8, 22, 1]);
  expect(changes.mock.calls[3][0].expectedBootEpoch).toBe("b");
  expect(first.mock.calls).toEqual([[], [], []]);
  expect(second.mock.calls.every(args => !args.length)).toBe(true);
  expect(() => subscribe(first)).toThrow("source changed");
  leave();
  stop();
});

it("backs off, refreshes after reconnect, and stops on refusal or last unsubscribe", async () => {
  vi.useFakeTimers();
  const changes = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(page)
    .mockRejectedValueOnce(new LensStoreError("forbidden", "denied")).mockRejectedValue(new Error("offline"));
  const subscribe = discussionChanges({ changes }, () => 1);
  const refresh = vi.fn();
  const stop = subscribe(refresh);
  await vi.advanceTimersByTimeAsync(1999);
  expect(changes).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(changes).toHaveBeenCalledTimes(3);
  expect(refresh).toHaveBeenCalledTimes(3);
  stop();
  const leave = subscribe(refresh);
  await vi.advanceTimersByTimeAsync(1);
  leave();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(changes).toHaveBeenCalledTimes(4);
});
