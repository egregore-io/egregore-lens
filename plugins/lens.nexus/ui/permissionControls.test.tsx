// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { LaneHookRequest } from "./hookRequests";
import { usePermissionControls } from "./permissionControls";

it("revokes captured handlers on lane switches, sign-out and unmount", async () => {
  const lane = { gatewayUrl: "http://gateway", agentId: "first", sessionId: "one" };
  const request: LaneHookRequest = {
    ...lane, offerSeq:0, streamIncarnation:"inc", method: "session/request_permission", requestId: "p", runtimeId: "runtime", harness: "agy",
    state: "pending", submitting: false, createdAtMs: 1, deadlineMs: 30_000, deadlineAtMs: 30_001,
    toolCall: { toolCallId: "t", title: "Show status", rawInput: { command: ["echo", "a b"] } },
    options: [
      { optionId: "__proto__", name: "Allow once", kind: "allow_once" },
      { optionId: "persist", name: "Always allow", kind: "allow_always" },
    ],
  };
  const pending = [request];
  const none: LaneHookRequest[] = [];
  const store = {
    watchLane: () => () => {},
    subscribe: () => () => {},
    forLane: (source: typeof lane) => source === lane ? pending : none,
    reply: vi.fn().mockResolvedValue(undefined),
    alwaysAllow: vi.fn(),
  };
  const mounted = renderHook(({ source, canAnswer }) =>
    usePermissionControls(store, source, "agent", canAnswer),
    { initialProps: { source: lane, canAnswer: true } });
  const initial = mounted.result.current!.requests[0];
  expect(initial.presentation?.detail).toBe('["echo","a b"]');
  expect(Object.prototype.hasOwnProperty.call(initial.presentation?.actionLabels, "__proto__")).toBe(true);
  expect(initial.allowedActions).not.toContain("persist");
  await expect(initial.respond("persist")).rejects.toThrow();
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

it("exposes scoped rule confirmation and only proven automatic settlements to the lane", async () => {
  const lane = { gatewayUrl: "http://test", agentId: "a", sessionId: "s" };
  const request: LaneHookRequest = {
    ...lane,
    offerSeq: 0,
    streamIncarnation: "inc",
    runtimeId: "rt",
    requestId: "ask",
    harness: "agy",
    createdAtMs: 1,
    deadlineAtMs: 31,
    deadlineMs: 30,
    submitting: false,
    method: "session/request_permission",
    toolCall: { toolCallId: "call", title: "Confirm" },
    options: [{ optionId: "once", kind: "allow_once", name: "Allow once" }],
    state: "pending",
    ruleOffer: {
      projectId: "project",
      toolId: "test-tool",
      actionDigest: "ef".repeat(32),
      commandLabel: "Get status",
      onceOptionId: "once",
    },
  };
  const rows: LaneHookRequest[] = [
    request,
    {
      ...request,
      requestId: "automatic",
      state: "settled",
      resolvedBy: "lens",
      ruleOffer: undefined,
      approvalRuleId: "rule1",
    },
    { ...request, requestId: "manual", state: "settled", resolvedBy: "lens", ruleOffer: undefined },
  ];
  const store = {
    watchLane: () => () => {},
    subscribe: () => () => {},
    forLane: () => rows,
    reply: vi.fn(),
    alwaysAllow: vi.fn().mockResolvedValue({ status: "answered", ruleSaved: true, ruleId: "rule2" }),
  };
  const mounted = renderHook(({ canAnswer }) => usePermissionControls(store, lane, "operator", canAnswer), {
    initialProps: { canAnswer: true },
  });
  const result = mounted.result.current!;
  expect(result.ruleSettlements).toEqual([{ requestId: "automatic", ruleId: "rule1" }]);
  const [offer] = result.ruleOffers;
  expect(offer).toMatchObject({
    requestId: "ask",
    projectId: "project",
    toolId: "test-tool",
    commandLabel: "Get status",
  });
  await expect(offer.confirm()).resolves.toMatchObject({ ruleSaved: true });
  expect(store.alwaysAllow).toHaveBeenCalledWith(request);
  mounted.rerender({ canAnswer: false });
  expect(mounted.result.current!.ruleOffers).toEqual([]);
  await expect(offer.confirm()).rejects.toThrow();
  mounted.unmount();
});
