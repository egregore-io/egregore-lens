// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import type { LensChangesRequest, LensStoreTransport } from "@/threads/storage/transport";
import { pluginEvents } from "./pluginEvents";

const waiting = { afterSeq: 0, expectedBootEpoch: "a", waitMs: 5000 };
const write = { subject: "s", mutationId: "m", expectedRevision: 0,
  operations: [{ op: "insert" as const, table: "t", row: { id: "1" } }] };
function fixture(offline = false) {
  const lifetime = new AbortController();
  let position = 0;
  let boot = "a";
  let emit: (position: number | null) => void = () => {};
  const leave = vi.fn();
  const changes = vi.fn(async (request: LensChangesRequest) => {
    const gap = request.expectedBootEpoch !== undefined && request.expectedBootEpoch !== boot;
    const events = position > request.afterSeq ? [{ seq: position, revision: position, subject: "s", mutationId: "m",
      operation: "insert", committedAtMs: 0 }] : [];
    return { gap, reason: gap ? "restart" : null, events, latestSeq: position,
      nextSeq: position, currentRevision: position, bootEpoch: boot };
  });
  const raw: LensStoreTransport = {
    changes,
    async batch() {
      position++;
      return { subject: "s", mutationId: "m", revision: position, seq: position, operationChanges: [1],
        committedAtMs: 0, queueWaitMs: 0, elapsedMs: 0, bootEpoch: boot };
    },
    async read() { return { rows: [], truncated: false, revision: position, seq: position, bootEpoch: boot, elapsedMs: 0 }; },
    async receipt() { return { found: false, receipt: null, bootEpoch: boot }; },
  };
  const store = pluginEvents(raw, lifetime.signal, offline ? undefined : notify => { emit = notify; return leave; });
  return { store, raw, lifetime, leave, changes, emit: (n: number | null) => emit(n),
    advance: () => ++position, restart: () => { boot = "b"; position = 0; emit(null); } };
}
afterEach(() => { vi.useRealTimers(); });

it("waits in Electron with no timer, then wakes all listeners on a local write even without hooks", async () => {
  vi.useFakeTimers();
  const f = fixture(true);
  await f.store.changes({ afterSeq: 0, waitMs: 0 });
  const a = f.store.changes(waiting);
  const b = f.store.changes({ ...waiting, subject: "s" });
  await vi.advanceTimersByTimeAsync(120000);
  expect(f.changes).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  await f.store.batch(write);
  for (const page of await Promise.all([a, b])) expect(page.events[0].seq).toBe(1);
  expect(f.changes.mock.calls.every(([request]) => !request.waitMs)).toBe(true);
});

it("retains a notice that crosses the first changes answer and another before the next wait", async () => {
  const f = fixture();
  const snapshot = f.changes.getMockImplementation()!;
  f.changes.mockImplementationOnce(async request => {
    const old = await snapshot(request);
    f.emit(f.advance());
    return old;
  });
  expect((await f.store.changes(waiting)).latestSeq).toBe(1);
  f.emit(f.advance());
  expect((await f.store.changes({ ...waiting, afterSeq: 1 })).latestSeq).toBe(2);
  expect(f.changes).toHaveBeenCalledTimes(3);
});

it("catches up after a lost reply and a reconnect, including a new boot with a lower position", async () => {
  const f = fixture();
  await f.store.changes({ afterSeq: 0 });
  const first = f.store.changes(waiting);
  f.advance();
  f.advance();
  f.emit(null);
  expect((await first).latestSeq).toBe(2);
  const next = f.store.changes({ ...waiting, afterSeq: 2 });
  f.restart();
  expect(await next).toMatchObject({ gap: true, bootEpoch: "b", latestSeq: 0 });
  const again = f.store.changes({ ...waiting, expectedBootEpoch: "b" });
  f.emit(f.advance());
  expect((await again).latestSeq).toBe(1);
});

it("does not hide a commit when its own reply is lost", async () => {
  const f = fixture(true);
  await f.store.changes({ afterSeq: 0 });
  const first = f.store.changes(waiting);
  f.raw.batch = async () => { f.advance(); throw new Error("reply lost"); };
  await expect(f.store.batch(write)).rejects.toThrow("reply lost");
  expect((await first).events[0].seq).toBe(1);
});

it("cancels one reader independently, then disconnects exactly once and fences later calls", async () => {
  const f = fixture();
  await f.store.changes({ afterSeq: 0 });
  const reader = new AbortController();
  const a = f.store.changes(waiting, reader.signal);
  const b = f.store.changes(waiting);
  reader.abort();
  await expect(a).rejects.toMatchObject({ kind: "unavailable" });
  expect(f.leave).not.toHaveBeenCalled();
  f.lifetime.abort();
  await expect(b).rejects.toMatchObject({ kind: "unavailable" });
  expect(f.leave).toHaveBeenCalledTimes(1);
  f.emit(1);
  await expect(f.store.changes({ afterSeq: 0 })).rejects.toMatchObject({ kind: "unavailable" });
  expect(f.changes).toHaveBeenCalledTimes(1);
});

it("cancels during a read even if the wire cannot cancel it, and ignores that late reply", async () => {
  const f = fixture();
  const reader = new AbortController();
  let release = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  const snapshot = f.changes.getMockImplementation()!;
  f.changes.mockImplementationOnce(async request => {
    const old = await snapshot(request);
    await hold;
    return old;
  });
  const lost = f.store.changes(waiting, reader.signal);
  reader.abort();
  await expect(lost).rejects.toMatchObject({ kind: "unavailable" });
  f.emit(f.advance());
  expect((await f.store.changes(waiting)).latestSeq).toBe(1);
  release();
  const live = f.store.changes({ ...waiting, afterSeq: 1 });
  f.emit(1);
  await Promise.resolve();
  expect(f.changes).toHaveBeenCalledTimes(2);
  f.emit(f.advance());
  expect((await live).latestSeq).toBe(2);
});
