// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { LaneHookRequest } from "./hookRequests";
import { usePermissionControls } from "./permissionControls";

it("revokes captured handlers on lane switches, sign-out and unmount", async () => {
  const lane = { gatewayUrl: "http://gateway", agentId: "first", sessionId: "one" };
  const request: LaneHookRequest = {
    ...lane, method: "session/request_permission", requestId: "p", runtimeId: "runtime", harness: "agy",
    state: "pending", submitting: false, createdAtMs: 1, deadlineMs: 30_000, deadlineAtMs: 30_001,
    toolCall: { toolCallId: "t", title: "Show status", rawInput: { command: ["echo", "a b"] } },
    options: [{ optionId: "__proto__", name: "Allow once", kind: "allow_once" }],
  };
  const pending = [request];
  const none: LaneHookRequest[] = [];
  const store = {
    watchLane: () => () => {},
    subscribe: () => () => {},
    forLane: (source: typeof lane) => source === lane ? pending : none,
    reply: vi.fn().mockResolvedValue(undefined),
  };
  const mounted = renderHook(({ source, canAnswer }) =>
    usePermissionControls(store, source, "agent", canAnswer),
    { initialProps: { source: lane, canAnswer: true } });
  const initial = mounted.result.current!.requests[0];
  expect(initial.presentation?.detail).toBe('["echo","a b"]');
  expect(Object.prototype.hasOwnProperty.call(initial.presentation?.actionLabels, "__proto__")).toBe(true);
  await expect(initial.respond("unoffered")).rejects.toThrow();
  mounted.rerender({ source: { ...lane, gatewayUrl: "http://other" }, canAnswer: true });
  expect(mounted.result.current?.requests).toHaveLength(0);
  await expect(initial.respond("__proto__")).rejects.toThrow();
  mounted.rerender({ source: lane, canAnswer: true });
  const rebound = mounted.result.current!.requests[0];
  mounted.rerender({ source: lane, canAnswer: false });
  expect(mounted.result.current!.requests[0].answering).toBe(true);
  await expect(rebound.respond("__proto__")).rejects.toThrow();
  await expect(mounted.result.current!.requests[0].respond("__proto__")).rejects.toThrow();
  mounted.rerender({ source: lane, canAnswer: true });
  const restored = mounted.result.current!.requests[0];
  mounted.unmount();
  await expect(restored.respond("__proto__")).rejects.toThrow();
  expect(store.reply).not.toHaveBeenCalled();
});
