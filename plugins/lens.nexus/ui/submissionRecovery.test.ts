import { afterEach, expect, it, vi } from "vitest";
import { SubmissionRecoveryLoop } from "./submissionRecovery";

afterEach(() => vi.useRealTimers());

it("a new submission rearms an exhausted lane", async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => true);
  const loop = new SubmissionRecoveryLoop();
  loop.ensure("lane", read);
  await vi.runAllTimersAsync();
  expect(read).toHaveBeenCalledTimes(7);
  loop.wake("lane", read);
  await vi.runAllTimersAsync();
  expect(read).toHaveBeenCalledTimes(14);
  loop.dispose();
});

it("a new submission during an empty in-flight read retains its wakeup", async () => {
  vi.useFakeTimers();
  let release!: (pending: boolean) => void;
  const oldRead = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        release = resolve;
      }),
  );
  const newRead = vi.fn(async () => false);
  const loop = new SubmissionRecoveryLoop();
  loop.ensure("lane", oldRead);
  await vi.advanceTimersByTimeAsync(0);
  loop.wake("lane", newRead);
  expect(newRead).not.toHaveBeenCalled();
  release(false);
  await vi.runAllTimersAsync();
  expect(newRead).toHaveBeenCalledTimes(1);
  loop.dispose();
});

it("bounds read-only retries and restarts inspection on reconnect", async () => {
  vi.useFakeTimers();
  const reads = vi.fn(async () => true);
  const loop = new SubmissionRecoveryLoop();
  loop.ensure("lane", reads);
  loop.ensure("lane", reads);
  await vi.runAllTimersAsync();
  expect(reads).toHaveBeenCalledTimes(7);
  loop.ensure("lane", reads);
  await vi.runAllTimersAsync();
  expect(reads).toHaveBeenCalledTimes(7);
  loop.reconnect();
  await vi.runAllTimersAsync();
  expect(reads).toHaveBeenCalledTimes(14);
  loop.dispose();
});

it("does not overlap held reads and disposal prevents further callbacks", async () => {
  vi.useFakeTimers();
  let release!: (value: boolean) => void;
  const reads = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        release = resolve;
      }),
  );
  const loop = new SubmissionRecoveryLoop();
  loop.ensure("lane", reads);
  await vi.advanceTimersByTimeAsync(0);
  loop.reconnect();
  await vi.advanceTimersByTimeAsync(100_000);
  expect(reads).toHaveBeenCalledTimes(1);
  loop.dispose();
  release(true);
  await vi.runAllTimersAsync();
  expect(reads).toHaveBeenCalledTimes(1);
});

it("confirmed reconciliation ends the loop", async () => {
  vi.useFakeTimers();
  const reads = vi.fn(async () => false);
  const loop = new SubmissionRecoveryLoop();
  loop.ensure("lane", reads);
  await vi.runAllTimersAsync();
  expect(reads).toHaveBeenCalledTimes(1);
  loop.reconnect();
  await vi.runAllTimersAsync();
  expect(reads).toHaveBeenCalledTimes(1);
  loop.dispose();
});
