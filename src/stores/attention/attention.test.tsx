// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { WaitingAgentRequest } from "@/ports/attention";
import { registerWaitingAgentSource, useWaitingAgentRequests } from "./index";

function request(key: string, openedAtMs: number): WaitingAgentRequest {
  return {
    key,
    openedAtMs,
    kind: "command",
    title: "Run tests",
    agent: { name: "Nia", harnessLabel: "Claude Code" },
    projectId: null,
    control: {
      id: key,
      key,
      purpose: "tool_permission",
      targetId: "agent",
      sessionId: "session",
      audience: "user",
      instructions: "",
      allowedActions: ["once"],
      metadata: {},
      placement: "dock",
      resolution: null,
      respond: vi.fn(),
    },
  };
}

const dispose: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const unregister of dispose.splice(0)) unregister();
});

function provider(initial: readonly WaitingAgentRequest[]) {
  let pending = initial;
  let notify = () => {};
  const unsubscribe = vi.fn();
  const unregister = registerWaitingAgentSource({
    getSnapshot: () => pending,
    subscribe(listener) {
      notify = listener;
      return unsubscribe;
    },
  });
  dispose.push(unregister);
  return {
    publish(requests: readonly WaitingAgentRequest[]) {
      pending = requests;
      notify();
    },
    unregister,
    unsubscribe,
  };
}

it("shares deduplicated, oldest-first pending offers without any lane mounted", () => {
  const newest = request("new", 2);
  const oldest = request("old", 1);
  const source = provider([newest, oldest]);
  const toast = renderHook(useWaitingAgentRequests);
  const queue = renderHook(useWaitingAgentRequests);
  const initial = toast.result.current;
  expect(initial.map((request) => request.key)).toEqual([oldest.key, newest.key]);
  expect(queue.result.current).toBe(initial);

  act(() => source.publish([oldest, newest, newest]));
  expect(toast.result.current).toBe(initial);

  act(() => source.publish([newest]));
  expect(toast.result.current).toEqual([initial[1]]);
  expect(queue.result.current).toBe(toast.result.current);

  act(() => source.publish([]));
  expect(toast.result.current).toEqual([]);
  expect(queue.result.current).toBe(toast.result.current);
});

it("retires an unregistered source and ignores retained answers and late notifications", async () => {
  const open = { ...request("open", 1), openLane: vi.fn() };
  const source = provider([open]);
  const consumer = renderHook(useWaitingAgentRequests);
  const [retained] = consumer.result.current;
  expect(retained.key).toBe(open.key);
  retained.openLane?.("linked-project");
  expect(open.openLane).toHaveBeenCalledExactlyOnceWith("linked-project");

  act(() => source.unregister());
  expect(source.unsubscribe).toHaveBeenCalledTimes(1);
  expect(consumer.result.current).toEqual([]);
  await expect(retained.control.respond("once")).rejects.toThrow("no longer answerable");
  expect(open.control.respond).not.toHaveBeenCalled();
  retained.openLane?.("linked-project");
  expect(open.openLane).toHaveBeenCalledTimes(1);

  act(() => source.publish([request("late", 2)]));
  expect(consumer.result.current).toEqual([]);
});
