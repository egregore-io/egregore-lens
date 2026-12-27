// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { registerRailPageFacts, useRailPageFacts } from "./railPageDoor";

it("asks a page only while the rail shows it, and draws only when it says something new", () => {
  let facts = { count: 3, waiting: false };
  const listeners = new Set<() => void>();
  const stop = vi.fn();
  const source = { read: vi.fn(() => facts), subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); stop(); }; } };
  const release = registerRailPageFacts("extension:test:page", source);
  expect(source.read).not.toHaveBeenCalled();
  const draws = vi.fn();
  const view = renderHook(() => { draws(); return useRailPageFacts().get("extension:test:page"); });
  expect(view.result.current).toEqual({ count: 3, waiting: false });
  const before = draws.mock.calls.length;
  act(() => listeners.forEach((listener) => listener()));
  expect(draws.mock.calls.length).toBe(before);
  facts = { count: 4, waiting: true };
  act(() => listeners.forEach((listener) => listener()));
  expect(view.result.current).toEqual({ count: 4, waiting: true });
  view.unmount();
  expect(stop).toHaveBeenCalled();
  release();
});
