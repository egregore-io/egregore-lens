// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let loading: typeof import("./phoneLoading");
beforeEach(async () => { vi.resetModules(); vi.useFakeTimers(); loading = await import("./phoneLoading"); });
afterEach(() => vi.useRealTimers());

it("says after a while that something still loads, and stops with it", () => {
  const heard = vi.fn();
  loading.subscribePhoneLoading(heard);
  const done = loading.phoneLoading();
  vi.advanceTimersByTime(loading.SLOW_LOADING_MS - 1);
  expect(loading.phoneLoadsSlowly()).toBe(false);
  vi.advanceTimersByTime(1);
  expect(loading.phoneLoadsSlowly()).toBe(true);
  done();
  vi.advanceTimersByTime(0);
  expect(loading.phoneLoadsSlowly()).toBe(false);
  expect(heard).toHaveBeenCalledTimes(2);
});

it("counts the plugin and then its chat as one wait, but not what opened quickly long before", () => {
  const plugin = loading.phoneLoading();
  vi.advanceTimersByTime(5000);
  plugin();
  vi.advanceTimersByTime(200);
  const chat = loading.phoneLoading();
  vi.advanceTimersByTime(2800);
  expect(loading.phoneLoadsSlowly()).toBe(true);
  chat();
  vi.advanceTimersByTime(60_000);
  loading.phoneLoading();
  vi.advanceTimersByTime(loading.SLOW_LOADING_MS - 1);
  expect(loading.phoneLoadsSlowly()).toBe(false);
});
