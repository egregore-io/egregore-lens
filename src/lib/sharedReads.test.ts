import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { joinRead, type Answer } from "./sharedReads";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const settle = () => vi.advanceTimersByTimeAsync(0);

function reading() {
  const owner = {};
  const waiting: ((value: string) => void)[] = [];
  const read = vi.fn(() => new Promise<string>((done) => { waiting.push(done); }));
  let tell = () => {};
  const stop = vi.fn();
  const join = (everyMs: number | null, got: (answer: Answer<string>) => void = () => {}) =>
    joinRead(owner, "file", { read, changes: (changed) => { tell = changed; return stop; } }, { everyMs, got });
  return { read, join, stop, tell: () => tell(), answer: async (value: string) => { waiting.shift()!(value); await settle(); } };
}

it("asks once more after a read that a change came into", async () => {
  const { read, join, tell, answer } = reading();
  const got = vi.fn();
  join(null, got);
  tell();
  tell();
  expect(read).toHaveBeenCalledTimes(1);
  await answer("before");
  expect(read).toHaveBeenCalledTimes(2);
  await answer("after");
  expect(got.mock.calls).toEqual([[{ value: "before" }], [{ value: "after" }]]);
  expect(read).toHaveBeenCalledTimes(2);
});

it("lets no older answer take back what one place changed, and tells the others", async () => {
  const { join, answer } = reading();
  const [mine, other] = [vi.fn(), vi.fn()];
  const place = join(1000, mine);
  join(1000, other);
  place.put("changed");
  await answer("from before the change");
  expect(mine).not.toHaveBeenCalled();
  expect(other.mock.calls).toEqual([[{ value: "changed" }]]);
});

it("repeats as often as the most eager place wants, and ends with the last one", async () => {
  const { read, join, stop, answer } = reading();
  const byEvent = join(null);
  await answer("a");
  const shown = join(1000);
  await vi.advanceTimersByTimeAsync(1000);
  expect(read).toHaveBeenCalledTimes(2);
  // A read that takes long is not asked for twice.
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).toHaveBeenCalledTimes(2);
  await answer("b");
  shown.leave();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(stop).not.toHaveBeenCalled();
  byEvent.leave();
  expect(stop).toHaveBeenCalledTimes(1);
});

it("lets a place that left change nothing any more, and answers it at once", async () => {
  const { read, join, answer } = reading();
  const [gone, stays] = [vi.fn(), vi.fn()];
  const left = join(null, gone);
  const place = join(null, stays);
  await answer("a");
  left.leave();
  place.put("newer");
  stays.mockClear();
  gone.mockClear();
  left.put("late");
  await left.fresh();
  expect(read).toHaveBeenCalledTimes(1);
  expect(stays).not.toHaveBeenCalled();
  const next = vi.fn();
  join(null, next);
  expect(next.mock.calls).toEqual([[{ value: "newer" }]]);
  expect(gone).not.toHaveBeenCalled();
});

it("reads once for all when the thing itself may be another one, and only while a place shows that thing", async () => {
  let look: (() => void) | null = null;
  const read = vi.fn(async () => 1);
  const source = { read, moments: (tell: () => void) => { look = tell; return () => { look = null; }; } };
  const owner = {};
  const notes = joinRead(owner, "file", source, { everyMs: null, got: () => undefined });
  expect(look).toBeNull();
  const one = joinRead(owner, "file", source, { everyMs: null, looks: true, got: () => undefined });
  const two = joinRead(owner, "file", source, { everyMs: null, looks: true, got: () => undefined });
  await Promise.resolve(); await Promise.resolve();
  read.mockClear();
  look!();
  expect(read).toHaveBeenCalledTimes(1);
  one.leave();
  expect(look).not.toBeNull();
  two.leave();
  expect(look).toBeNull();
  notes.leave();
});
