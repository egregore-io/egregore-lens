// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useInteractiveSender } from "./useInteractiveSender";

it("a handler loses permission on source replacement, mode change, and unmount", async () => {
  const a = vi.fn(async (_: string) => {});
  const b = vi.fn(async (_: string) => {});
  const hook = renderHook(({ send }: { send?: (text: string) => Promise<void> }) => useInteractiveSender(send),
    { initialProps: { send: a } as { send?: (text: string) => Promise<void> } });
  const oldA = hook.result.current;
  hook.rerender({ send: b });
  await expect(oldA("late")).rejects.toThrow();
  const oldB = hook.result.current;
  hook.rerender({});
  hook.rerender({ send: b });
  await expect(oldB("late")).rejects.toThrow();
  const current = hook.result.current;
  await current("current");
  hook.unmount();
  await expect(current("late")).rejects.toThrow();
  expect(a).not.toHaveBeenCalled();
  expect(b.mock.calls).toEqual([["current"]]);
});
