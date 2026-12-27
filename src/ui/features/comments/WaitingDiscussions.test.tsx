// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { WaitingDiscussions } from "./WaitingDiscussions";

const waitingDiscussions = vi.fn();
const listeners = new Set<() => void>();
const subscribeChanges = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
beforeEach(() => {
  vi.useFakeTimers();
  installLensRuntime(createTestRuntime({ projects: { waitingDiscussions } as never, comments: { subscribeChanges } as never }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

it("says in one line that discussions still have to follow, only where it belongs, until they have", async () => {
  waitingDiscussions.mockResolvedValue({ projects: ["p"], decisions: ["d"] });
  render(<><WaitingDiscussions projectId="p" /><WaitingDiscussions projectId="other" /><WaitingDiscussions decisionId="d" /></>);
  expect(screen.queryAllByRole("status")).toHaveLength(0);
  await settle();
  expect(screen.getAllByRole("status").map((line) => line.textContent)).toEqual([
    "Discussions still have to follow an agent's new link. Lens keeps trying.",
    "Its discussions still have to follow this decision. Lens keeps trying.",
  ]);
  waitingDiscussions.mockResolvedValue({ projects: [], decisions: [] });
  const asked = waitingDiscussions.mock.calls.length;
  await settle(60_000);
  expect(waitingDiscussions).toHaveBeenCalledTimes(asked);
  listeners.forEach(run => run());
  await settle();
  expect(screen.queryAllByRole("status")).toHaveLength(0);
});

it("looks again when the Board changed", async () => {
  waitingDiscussions.mockResolvedValue({ projects: [], decisions: [] });
  render(<WaitingDiscussions decisionId="d" />);
  await settle();
  waitingDiscussions.mockResolvedValue({ projects: [], decisions: ["d"] });
  window.dispatchEvent(new Event(LENS_ACTION_ITEMS_REFRESH_EVENT));
  await settle();
  expect(screen.getAllByRole("status")).toHaveLength(1);
});

it("shows nothing where it may not be asked, and asks no more once it is gone", async () => {
  waitingDiscussions.mockRejectedValue(new Error("Not on this device"));
  const { unmount } = render(<WaitingDiscussions projectId="p" />);
  await settle(10_000);
  expect(screen.queryAllByRole("status")).toHaveLength(0);
  unmount();
  const asked = waitingDiscussions.mock.calls.length;
  listeners.forEach(run => run());
  await settle(30_000);
  expect(listeners.size).toBe(0);
  expect(waitingDiscussions).toHaveBeenCalledTimes(asked);
});
