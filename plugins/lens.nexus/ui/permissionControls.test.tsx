// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "@/ui/features/chat/chatContractContext";
import { AuxiliaryChatBar } from "@/ui/features/chat/composer/AuxiliaryChatBar";
import { HookRequestStore, type LaneHookRequest } from "./hookRequests";
import type { PluginContext } from "./plugin-api";
import type { NexusSnapshot } from "./store";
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

it("projects rich permission details, tones, shortcuts, and quiet settled notices", () => {
  const lane = { gatewayUrl: "http://test", agentId: "a", sessionId: "s" };
  const pendingReq: LaneHookRequest = {
    ...lane,
    offerSeq: 0,
    streamIncarnation: "inc",
    runtimeId: "rt",
    requestId: "edit1",
    harness: "agy",
    createdAtMs: 1000,
    deadlineMs: 60_000,
    deadlineAtMs: 61_000,
    submitting: false,
    method: "session/request_permission",
    toolCall: {
      toolCallId: "call",
      kind: "Edit",
      title: "Patch agy.rs",
      rawInput: { path: "src/agy.rs", old_string: "old()", new_string: "new()" },
    },
    options: [
      { optionId: "once", kind: "allow_once", name: "Allow once" },
      { optionId: "deny", kind: "reject_once", name: "Reject once" },
      { optionId: "never", kind: "reject_always", name: "Always reject" },
    ],
    state: "pending",
  };
  let rows: LaneHookRequest[] = [pendingReq];
  const store = {
    watchLane: () => () => {},
    subscribe: () => () => {},
    forLane: () => rows,
    reply: vi.fn(),
    alwaysAllow: vi.fn(),
  };
  const mounted = renderHook(() => usePermissionControls(store, lane, "Von", true));
  const [ctrl] = mounted.result.current!.requests;
  expect(ctrl.presentation?.kicker).toBe("Von · agy");
  expect(ctrl.presentation?.title).toBe("Edit: Patch agy.rs");
  expect(ctrl.presentation?.deadlineAtMs).toBe(61_000);
  expect(ctrl.presentation?.actionTones).toMatchObject({ once: "primary", deny: "danger", never: "danger" });
  expect(ctrl.presentation?.actionShortcuts).toEqual({ once: "1", deny: "2", never: "3" });
  expect(ctrl.presentation?.details?.path).toBeUndefined();
  expect(ctrl.presentation?.details?.diffLines).toBeUndefined();
  expect(ctrl.presentation?.details?.previewLine).toBe("src/agy.rs  - old()");
  expect(JSON.parse(ctrl.presentation!.details!.formattedArgs!)).toEqual({
    path: "src/agy.rs",
    old_string: "old()",
    new_string: "new()",
  });
  expect(mounted.result.current!.settledNotice).toBeNull();

  // Unknown settlement produces "Check the terminal" notice when no pending requests remain.
  rows = [{ ...pendingReq, state: "delivery_unknown", resolvedBy: "lens", settledAtMs: 2000, toolCall: { toolCallId: "call", title: "Tool approval" }, options: [] }];
  mounted.rerender();
  expect(mounted.result.current!.requests).toHaveLength(0);
  expect(mounted.result.current!.settledNotice).toMatchObject({
    state: "unknown",
    summary: "Outcome unknown",
    detail: "Check the terminal",
  });

  // 503 request_detached and persistence_failed surface distinct user-facing "Check the terminal" notices.
  rows = [{ ...pendingReq, state: "delivery_unknown", resolvedBy: "lens", settledAtMs: 2001, error: "request_detached", toolCall: { toolCallId: "call", title: "Tool approval" }, options: [] }];
  mounted.rerender();
  expect(mounted.result.current!.settledNotice).toMatchObject({
    state: "unknown",
    summary: "Request detached",
    detail: "Check the terminal",
  });

  rows = [{ ...pendingReq, state: "delivery_unknown", resolvedBy: "lens", settledAtMs: 2002, error: "persistence_failed", toolCall: { toolCallId: "call", title: "Tool approval" }, options: [] }];
  mounted.rerender();
  expect(mounted.result.current!.settledNotice).toMatchObject({
    state: "unknown",
    summary: "Could not save response",
    detail: "Check the terminal",
  });
  mounted.unmount();
});

it("handles mixed structured diff, string patch, non-string oldText/newText, and rawInput+content safely without crashing", () => {
  const lane = { gatewayUrl: "http://test", agentId: "a", sessionId: "s" };
  const makePermission = (requestId: string, rawInput: unknown, extraToolFields?: Record<string, unknown>): LaneHookRequest => ({
    ...lane,
    offerSeq: 0,
    streamIncarnation: "inc",
    runtimeId: "rt",
    requestId,
    harness: "agy",
    createdAtMs: 1000,
    deadlineMs: 60_000,
    deadlineAtMs: 61_000,
    submitting: false,
    method: "session/request_permission",
    toolCall: {
      toolCallId: `call-${requestId}`,
      kind: "Edit",
      title: `Patch ${requestId}`,
      rawInput,
      ...(extraToolFields ?? {}),
    } as Extract<LaneHookRequest, { method: "session/request_permission" }>["toolCall"],
    options: [
      { optionId: "once", kind: "allow_once", name: "Allow once" },
      { optionId: "deny", kind: "reject_once", name: "Reject once" },
    ],
    state: "pending",
  });

  const rows: LaneHookRequest[] = [
    // Mixed structured diff object + string patch (crashed via (record.diff ?? record.patch) as string)
    makePermission("mixed-obj-patch", {
      path: "src/a.ts",
      diff: { oldText: "before()", newText: "after()" },
      patch: "- before()\n+ after()",
    }),
    // Mixed malformed diff object + string patch fallback
    makePermission("malformed-diff-string-patch", {
      path: "src/b.ts",
      diff: { invalid: 123 },
      patch: "- legacy()\n+ modern()",
    }),
    // Diff array with mixed structured entries, raw strings, null, numbers, and malformed objects
    makePermission("mixed-diff-array", {
      path: "src/c.ts",
      diff: [
        { type: "diff", path: "src/c.ts", oldText: "one", newText: "two" },
        "- three\n+ four",
        null,
        42,
        { type: "diff", oldText: 99, newText: { bad: true } },
        { noDiffFields: true },
      ],
    }),
    // Non-string old_string/new_string alongside valid string oldText/newText (crashed via ?? cast)
    makePermission("non-string-old-new-aliases", {
      path: "src/d.ts",
      old_string: { nested: true },
      oldText: "oldVal",
      new_string: 123,
      newText: "newVal",
    }),
    // Non-string oldText/newText with no valid string fallback -> falls back cleanly to formattedArgs
    makePermission("all-non-string-old-new", {
      path: "src/e.ts",
      oldText: 123,
      newText: { nested: true },
    }),
    // Mixed patch string in rawInput + structured diff array in content simultaneously
    makePermission(
      "raw-patch-plus-content",
      {
        patch: "- rawOld\n+ rawNew",
        content: [{ type: "diff", path: "src/f.ts", oldText: "cOld", newText: "cNew" }, null, 7],
      },
      { content: [{ type: "diff", path: "src/f.ts", oldText: "toolOld", newText: "toolNew" }] },
    ),
  ];

  const store = {
    watchLane: () => () => {},
    subscribe: () => () => {},
    forLane: () => rows,
    reply: vi.fn(),
    alwaysAllow: vi.fn(),
  };

  const mounted = renderHook(() => usePermissionControls(store, lane, "Von", true));
  const controls = mounted.result.current!.requests;
  expect(controls).toHaveLength(rows.length);

  expect(controls[0].presentation?.details?.diffLines).toBeUndefined();
  expect(controls[0].presentation?.details?.previewLine).toBe("src/a.ts  - before()");
  expect(controls[0].presentation?.details?.formattedArgs).toContain("after()");
  expect(controls[1].presentation?.details?.diffLines).toBeUndefined();
  expect(controls[1].presentation?.details?.formattedArgs).toContain("invalid");
  expect(controls[1].presentation?.details?.formattedArgs).toContain("modern()");
  expect(controls[2].presentation?.details?.path).toBeUndefined();
  expect(controls[2].presentation?.details?.diffLines).toBeUndefined();
  expect(controls[2].presentation?.details?.formattedArgs).toContain("src/c.ts");
  expect(controls[2].presentation?.details?.formattedArgs).toContain("two");
  expect(controls[2].presentation?.details?.formattedArgs).toContain("four");
  expect(controls[2].presentation?.details?.formattedArgs).toContain("noDiffFields");
  expect(controls[3].presentation?.details?.diffLines).toBeUndefined();
  expect(controls[3].presentation?.details?.formattedArgs).toContain("oldVal");
  expect(controls[3].presentation?.details?.formattedArgs).toContain("newVal");
  expect(controls[3].presentation?.details?.formattedArgs).toContain("nested");
  expect(controls[4].presentation?.details?.diffLines).toBeUndefined();
  expect(controls[4].presentation?.details?.formattedArgs).toContain("nested");
  expect(controls[5].presentation?.details?.path).toBeUndefined();
  expect(controls[5].presentation?.details?.diffLines).toBeUndefined();
  expect(controls[5].presentation?.details?.formattedArgs).toContain("rawNew");
  expect(controls[5].presentation?.details?.formattedArgs).toContain("cNew");
  expect(controls[5].presentation?.details?.formattedArgs).toContain("toolNew");
  expect(controls[5].presentation?.details?.previewLine).toBe("src/f.ts (+other edits)");
  mounted.unmount();
});

it("falls back to faithful full arguments instead of misattributing multi-file or ambiguous diffs to the first filename", () => {
  const lane = { gatewayUrl: "http://test", agentId: "a", sessionId: "s" };
  const makePermission = (
    requestId: string,
    rawInput: unknown,
    extraToolFields?: Record<string, unknown>,
  ): LaneHookRequest => ({
    ...lane,
    offerSeq: 0,
    streamIncarnation: "inc",
    runtimeId: "rt",
    requestId,
    harness: "agy",
    createdAtMs: 1000,
    deadlineMs: 60_000,
    deadlineAtMs: 61_000,
    submitting: false,
    method: "session/request_permission",
    toolCall: {
      toolCallId: `call-${requestId}`,
      kind: "Edit",
      title: `Patch ${requestId}`,
      rawInput,
      ...(extraToolFields ?? {}),
    } as Extract<LaneHookRequest, { method: "session/request_permission" }>["toolCall"],
    options: [
      { optionId: "once", kind: "allow_once", name: "Allow once" },
      { optionId: "deny", kind: "reject_once", name: "Reject once" },
    ],
    state: "pending",
  });

  const rows: LaneHookRequest[] = [
    // Two-file diff in toolCall.content
    makePermission("two-file-content", undefined, {
      content: [
        { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
        { type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" },
      ],
    }),
    // Two-file diff in rawInput.edits
    makePermission("two-file-edits", {
      edits: [
        { path: "src/a.ts", oldText: "a1", newText: "a2" },
        { path: "src/b.ts", oldText: "b1", newText: "b2" },
      ],
    }),
    // Mixed top-level rawInput.path + diff entry targeting a different file
    makePermission("mixed-top-and-entry-path", {
      path: "src/a.ts",
      diff: [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }],
    }),
    // Two-file unified patch string
    makePermission("two-file-unified-patch", {
      patch: [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1 +1 @@",
        "-a1",
        "+a2",
        "diff --git a/src/b.ts b/src/b.ts",
        "--- a/src/b.ts",
        "+++ b/src/b.ts",
        "@@ -1 +1 @@",
        "-b1",
        "+b2",
      ].join("\n"),
    }),
    // Ambiguous ownership: one entry has path, another omits path
    makePermission("ambiguous-missing-path", {
      diff: [
        { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
        { type: "diff", oldText: "b1", newText: "b2" },
      ],
    }),
    // Genuine single-file multi-hunk diff keeps crisp single-file rendering
    makePermission("single-file-multi-hunk", undefined, {
      content: [
        { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
        { type: "diff", path: "src/a.ts", oldText: "a3", newText: "a4" },
      ],
    }),
    // Combined single-file sources: rawInput.edits [A] + toolCall.content [B]
    makePermission(
      "combined-edits-plus-content",
      { edits: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }] },
      { content: [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }] },
    ),
    // Combined single-file sources: rawInput.diff [A] + rawInput.edits [B]
    makePermission("combined-diff-plus-edits", {
      diff: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }],
      edits: [{ path: "src/b.ts", oldText: "b1", newText: "b2" }],
    }),
    // Combined single-file sources: rawInput.patch [A] + rawInput.edits [B]
    makePermission("combined-patch-plus-edits", {
      patch: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n-a1\n+a2",
      edits: [{ path: "src/b.ts", oldText: "b1", newText: "b2" }],
    }),
    // Combined single-file sources: direct old_string/new_string [A] + toolCall.content [B]
    makePermission(
      "combined-direct-plus-content",
      { path: "src/a.ts", old_string: "a1", new_string: "a2" },
      { content: [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }] },
    ),
    // Same-file two distinct sources across sibling keys never hides hunk2
    makePermission("same-file-distinct-sources", {
      diff: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }],
      edits: [{ path: "src/a.ts", oldText: "a3", newText: "a4" }],
    }),
    // Positive control: single-file direct rawInput with identical mirror in toolCall.content
    makePermission(
      "single-file-identical-mirror",
      { path: "src/a.ts", old_string: "a1", new_string: "a2" },
      { content: [{ type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" }] },
    ),
  ];

  const store = {
    watchLane: () => () => {},
    subscribe: () => () => {},
    forLane: () => rows,
    reply: vi.fn(),
    alwaysAllow: vi.fn(),
  };

  const mounted = renderHook(() => usePermissionControls(store, lane, "Von", true));
  const controls = mounted.result.current!.requests;
  expect(controls).toHaveLength(rows.length);

  for (const idx of [0, 1, 2, 3, 6, 7, 8, 9]) {
    const details = controls[idx].presentation?.details;
    expect(details?.path).toBeUndefined();
    expect(details?.diffLines).toBeUndefined();
    expect(details?.formattedArgs).toContain("src/a.ts");
    expect(details?.formattedArgs).toContain("src/b.ts");
    expect(details?.formattedArgs).toContain("b2");
    expect(details?.previewLine).toBe("src/a.ts (+1 file)");
  }

  const ambiguous = controls[4].presentation?.details;
  expect(ambiguous?.path).toBeUndefined();
  expect(ambiguous?.diffLines).toBeUndefined();
  expect(ambiguous?.formattedArgs).toContain("src/a.ts");
  expect(ambiguous?.formattedArgs).toContain("a2");
  expect(ambiguous?.formattedArgs).toContain("b2");
  expect(ambiguous?.previewLine).not.toBe("src/a.ts");

  const singleFile = controls[5].presentation?.details;
  expect(singleFile?.path).toBeUndefined();
  expect(singleFile?.diffLines).toBeUndefined();
  expect(singleFile?.previewLine).toBe("src/a.ts  - a1");
  expect(singleFile?.formattedArgs).toContain("a2");
  expect(singleFile?.formattedArgs).toContain("a4");

  const sameFileDistinct = controls[10].presentation?.details;
  expect(sameFileDistinct?.path).toBeUndefined();
  expect(sameFileDistinct?.diffLines).toBeUndefined();
  expect(sameFileDistinct?.formattedArgs).toContain("src/a.ts");
  expect(sameFileDistinct?.formattedArgs).toContain("a2");
  expect(sameFileDistinct?.formattedArgs).toContain("a4");
  expect(sameFileDistinct?.previewLine).toBe("src/a.ts (+other edits)");

  const identicalMirror = controls[11].presentation?.details;
  expect(identicalMirror?.path).toBeUndefined();
  expect(identicalMirror?.diffLines).toBeUndefined();
  expect(identicalMirror?.previewLine).toBe("src/a.ts  - a1");
  expect(identicalMirror?.formattedArgs).toContain("src/a.ts");
  expect(identicalMirror?.formattedArgs).toContain("a2");
  mounted.unmount();
});

it("never hides extra content or depth-limited subtrees under command or single-file diff views", () => {
  const lane = { gatewayUrl: "http://test", agentId: "a", sessionId: "s" };
  const makePermission = (
    requestId: string,
    rawInput: unknown,
    extraToolFields?: Record<string, unknown>,
  ): LaneHookRequest => ({
    ...lane,
    offerSeq: 0,
    streamIncarnation: "inc",
    runtimeId: "rt",
    requestId,
    harness: "agy",
    createdAtMs: 1000,
    deadlineMs: 60_000,
    deadlineAtMs: 61_000,
    submitting: false,
    method: "session/request_permission",
    toolCall: {
      toolCallId: `call-${requestId}`,
      kind: "Bash",
      title: `Action ${requestId}`,
      rawInput,
      ...(extraToolFields ?? {}),
    } as Extract<LaneHookRequest, { method: "session/request_permission" }>["toolCall"],
    options: [
      { optionId: "once", kind: "allow_once", name: "Allow once" },
      { optionId: "deny", kind: "reject_once", name: "Reject once" },
    ],
    state: "pending",
  });

  const rows: LaneHookRequest[] = [
    // 1a. command + diff toolCall.content
    makePermission(
      "command-plus-diff-content",
      { command: "npm test" },
      { content: [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }] },
    ),
    // 1b. command + text toolCall.content
    makePermission(
      "command-plus-text-content",
      { command: "npm test" },
      { content: [{ type: "text", text: "extra B" }] },
    ),
    // 2a. shallow diff A + depth-limited B in rawInput
    makePermission("shallow-plus-deep-raw", {
      edits: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }],
      nested: { l1: { l2: { l3: { l4: { l5: { path: "src/b.ts", oldText: "b1", newText: "b2" } } } } } },
    }),
    // 2b. shallow diff A + depth-limited B in toolCall.content
    makePermission(
      "shallow-plus-deep-content",
      { edits: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }] },
      { content: [[[[[{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }]]]]] },
    ),
    // 3. single-file diff A + non-diff toolCall.content
    makePermission(
      "diff-plus-text-content",
      { path: "src/a.ts", old_string: "a1", new_string: "a2" },
      { content: [{ type: "text", text: "extra note B" }] },
    ),
    // 4. positive control: pure command
    makePermission("pure-command", { command: "npm test" }),
  ];

  const store = {
    watchLane: () => () => {},
    subscribe: () => () => {},
    forLane: () => rows,
    reply: vi.fn(),
    alwaysAllow: vi.fn(),
  };

  const mounted = renderHook(() => usePermissionControls(store, lane, "Von", true));
  const controls = mounted.result.current!.requests;
  expect(controls).toHaveLength(rows.length);

  const cmdDiff = controls[0].presentation?.details;
  expect(cmdDiff?.command).toBeUndefined();
  expect(cmdDiff?.path).toBeUndefined();
  expect(cmdDiff?.diffLines).toBeUndefined();
  expect(cmdDiff?.formattedArgs).toContain("npm test");
  expect(cmdDiff?.formattedArgs).toContain("src/b.ts");
  expect(cmdDiff?.formattedArgs).toContain("b2");

  const cmdText = controls[1].presentation?.details;
  expect(cmdText?.command).toBeUndefined();
  expect(cmdText?.formattedArgs).toContain("npm test");
  expect(cmdText?.formattedArgs).toContain("extra B");

  for (const idx of [2, 3]) {
    const deep = controls[idx].presentation?.details;
    expect(deep?.path).toBeUndefined();
    expect(deep?.diffLines).toBeUndefined();
    expect(deep?.command).toBeUndefined();
    expect(deep?.formattedArgs).toContain("src/a.ts");
    expect(deep?.formattedArgs).toContain("a2");
    expect(deep?.formattedArgs).toContain("src/b.ts");
    expect(deep?.formattedArgs).toContain("b2");
  }

  const diffText = controls[4].presentation?.details;
  expect(diffText?.path).toBeUndefined();
  expect(diffText?.diffLines).toBeUndefined();
  expect(diffText?.formattedArgs).toContain("src/a.ts");
  expect(diffText?.formattedArgs).toContain("a2");
  expect(diffText?.formattedArgs).toContain("extra note B");

  const pureCmd = controls[5].presentation?.details;
  expect(pureCmd?.command).toBeUndefined();
  expect(pureCmd?.previewLine).toBe("npm test");
  expect(JSON.parse(pureCmd!.formattedArgs!)).toEqual({ command: "npm test" });
  mounted.unmount();
});

it("fails closed to combined details when unconsumed scalar fields accompany diffs or commands", () => {
  const lane = { gatewayUrl: "http://test", agentId: "a", sessionId: "s" };
  const makePermission = (
    requestId: string,
    rawInput: unknown,
    extraToolFields?: Record<string, unknown>,
  ): LaneHookRequest => ({
    ...lane,
    offerSeq: 0,
    streamIncarnation: "inc",
    runtimeId: "rt",
    requestId,
    harness: "agy",
    createdAtMs: 1000,
    deadlineMs: 60_000,
    deadlineAtMs: 61_000,
    submitting: false,
    method: "session/request_permission",
    toolCall: {
      toolCallId: `call-${requestId}`,
      kind: "Edit",
      title: `Action ${requestId}`,
      rawInput,
      ...(extraToolFields ?? {}),
    } as Extract<LaneHookRequest, { method: "session/request_permission" }>["toolCall"],
    options: [
      { optionId: "once", kind: "allow_once", name: "Allow once" },
      { optionId: "deny", kind: "reject_once", name: "Reject once" },
    ],
    state: "pending",
  });

  const rows: LaneHookRequest[] = [
    makePermission(
      "replace-all-plus-content-diff",
      { replace_all: true },
      { content: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }] },
    ),
    makePermission("inline-replace-all", {
      path: "notes.md",
      old_string: "a",
      new_string: "b",
      replace_all: true,
    }),
    makePermission("inline-line-zero", {
      path: "notes.md",
      old_string: "a",
      new_string: "b",
      line: 0,
    }),
    makePermission("cmd-recursive", {
      command: "rm file",
      recursive: true,
    }),
    makePermission("pure-edit", {
      path: "notes.md",
      old_string: "a",
      new_string: "b",
    }),
  ];

  const store = {
    watchLane: () => () => {},
    subscribe: () => () => {},
    forLane: () => rows,
    reply: vi.fn(),
    alwaysAllow: vi.fn(),
  };

  const mounted = renderHook(() => usePermissionControls(store, lane, "Von", true));
  const controls = mounted.result.current!.requests;
  expect(controls).toHaveLength(rows.length);

  for (const [idx, expectedField] of [
    [0, '"replace_all": true'],
    [1, '"replace_all": true'],
    [2, '"line": 0'],
  ] as const) {
    const details = controls[idx].presentation?.details;
    expect(details?.path).toBeUndefined();
    expect(details?.diffLines).toBeUndefined();
    expect(details?.command).toBeUndefined();
    expect(details?.formattedArgs).toContain(expectedField);
    expect(details?.formattedArgs).toContain("notes.md");
  }

  const cmdRecursive = controls[3].presentation?.details;
  expect(cmdRecursive?.command).toBeUndefined();
  expect(cmdRecursive?.path).toBeUndefined();
  expect(cmdRecursive?.diffLines).toBeUndefined();
  expect(cmdRecursive?.formattedArgs).toContain("rm file");
  expect(cmdRecursive?.formattedArgs).toContain('"recursive": true');

  const pureEdit = controls[4].presentation?.details;
  expect(pureEdit?.path).toBeUndefined();
  expect(pureEdit?.diffLines).toBeUndefined();
  expect(pureEdit?.previewLine).toBe("notes.md  - a");
  expect(JSON.parse(pureEdit!.formattedArgs!)).toEqual({
    path: "notes.md",
    old_string: "a",
    new_string: "b",
  });
  mounted.unmount();
});

it("fails closed to combined details for unconsumed positional array elements in rawInput or toolCall.content", () => {
  const lane = { gatewayUrl: "http://test", agentId: "a", sessionId: "s" };
  const makePermission = (
    requestId: string,
    rawInput: unknown,
    extraToolFields?: Record<string, unknown>,
  ): LaneHookRequest => ({
    ...lane,
    offerSeq: 0,
    streamIncarnation: "inc",
    runtimeId: "rt",
    requestId,
    harness: "agy",
    createdAtMs: 1000,
    deadlineMs: 60_000,
    deadlineAtMs: 61_000,
    submitting: false,
    method: "session/request_permission",
    toolCall: {
      toolCallId: `call-${requestId}`,
      kind: "Edit",
      title: `Action ${requestId}`,
      rawInput,
      ...(extraToolFields ?? {}),
    } as Extract<LaneHookRequest, { method: "session/request_permission" }>["toolCall"],
    options: [
      { optionId: "once", kind: "allow_once", name: "Allow once" },
      { optionId: "deny", kind: "reject_once", name: "Reject once" },
    ],
    state: "pending",
  });

  const rows: LaneHookRequest[] = [
    makePermission(
      "args-false",
      { arguments: [false] },
      { content: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }] },
    ),
    makePermission(
      "args-zero",
      { arguments: [0] },
      { content: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }] },
    ),
    makePermission(
      "args-seven",
      { arguments: [7] },
      { content: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }] },
    ),
    makePermission(
      "extra-true",
      { path: "notes.md", old_string: "a", new_string: "b" },
      { content: [true] },
    ),
    makePermission(
      "extra-zero",
      { path: "notes.md", old_string: "a", new_string: "b" },
      { content: [0] },
    ),
    makePermission(
      "extra-false",
      { path: "notes.md", old_string: "a", new_string: "b" },
      { content: [false] },
    ),
    makePermission(
      "extra-null",
      { path: "notes.md", old_string: "a", new_string: "b" },
      { content: [null] },
    ),
    makePermission(
      "pure-edit-empty-content",
      { path: "notes.md", old_string: "a", new_string: "b" },
      { content: [] },
    ),
  ];

  const store = {
    watchLane: () => () => {},
    subscribe: () => () => {},
    forLane: () => rows,
    reply: vi.fn(),
    alwaysAllow: vi.fn(),
  };

  const mounted = renderHook(() => usePermissionControls(store, lane, "Von", true));
  const controls = mounted.result.current!.requests;
  expect(controls).toHaveLength(rows.length);

  for (const [idx, expected] of [
    [0, "false"],
    [1, "0"],
    [2, "7"],
    [3, "true"],
    [4, "0"],
    [5, "false"],
    [6, "null"],
  ] as const) {
    const details = controls[idx].presentation?.details;
    expect(details?.path).toBeUndefined();
    expect(details?.diffLines).toBeUndefined();
    expect(details?.command).toBeUndefined();
    expect(details?.formattedArgs).toContain("notes.md");
    expect(details?.formattedArgs).toContain(expected);
  }

  const pureEdit = controls[7].presentation?.details;
  expect(pureEdit?.path).toBeUndefined();
  expect(pureEdit?.diffLines).toBeUndefined();
  expect(pureEdit?.previewLine).toBe("notes.md  - a");
  expect(JSON.parse(pureEdit!.formattedArgs!)).toEqual({
    rawInput: {
      path: "notes.md",
      old_string: "a",
      new_string: "b",
    },
    content: [],
  });
  mounted.unmount();
});

it("preserves toolCall.content end-to-end through snapshot and live ingress into mounted expanded JSON, and scrubs on settlement", async () => {
  const lane = { gatewayUrl: "http://gateway", agentId: "a_ing", sessionId: "s_ing" };
  const binding = { agentId: lane.agentId, sessionId: lane.sessionId, runtimeId: "rt_ing" };
  const invoke = vi.fn().mockResolvedValue({ ok: true });
  let onHookEvent: (e: unknown) => void = () => {
    throw new Error("listener missing");
  };
  let markReady!: () => void;
  const off = Object.assign(vi.fn(), {
    ready: new Promise<void>((resolve) => {
      markReady = resolve;
    }),
  });
  const ctx = {
    events: {
      on: vi.fn((_stream, handler) => {
        onHookEvent = handler;
        return off;
      }),
    },
    backend: { invoke },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const store = new HookRequestStore(ctx);

  function MountedPermissionBar() {
    const perms = usePermissionControls(store, lane, "Coordinator", true);
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "mounted-ingress", scope: "primary", sessionId: lane.sessionId },
      transcript: { messages: [], rows: [] },
      composer: { submit: vi.fn() },
      addOns: {
        controlRequests: {
          requests: perms?.requests ?? [],
          ...(perms?.settledNotice ? { settledNotice: perms.settledNotice } : {}),
        },
      },
    });
    return (
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar />
      </ChatContractProvider>
    );
  }

  const snapshot: NexusSnapshot = {
    sourceEpoch: 1,
    rosterEpoch: 1,
    status: { configured: true, connected: true, gatewayUrl: lane.gatewayUrl, writeAuthenticated: true },
    members: [
      {
        agentId: lane.agentId,
        sessionId: lane.sessionId,
        agent: "agy",
        name: "coordinator",
        role: null,
        currentWork: null,
        presence: "busy",
      },
    ],
    threads: [],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };

  const view = render(<MountedPermissionBar />);
  try {
    store.reconcile(snapshot);
    markReady();
    await waitFor(() =>
      expect(invoke.mock.calls.filter(([verb]) => verb === "hook_requests_watch")).toHaveLength(1),
    );
    const watch = invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")![1];
    const emit = (frame: unknown) => act(() => onHookEvent({ ...watch, kind: "frame", frame }));

    const combinedRawInput = { command: "npm test", arguments: [false, 0, 7] };
    const combinedContent = [{ type: "diff", path: "second.md", oldText: "old_b", newText: "new_b" }];
    const contentOnlyBlocks = [{ type: "diff", path: "content-only.md", oldText: "c_old", newText: "c_new" }];

    const makeWirePermission = (requestId: string, toolCall: Record<string, unknown>) => ({
      ...binding,
      requestId,
      harness: "agy",
      method: "session/request_permission",
      createdAtMs: Date.now(),
      deadlineMs: 30_000,
      deadlineAtMs: Date.now() + 30_000,
      params: {
        sessionId: lane.sessionId,
        toolCall,
        options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
      },
    });

    // 1. Snapshot ingress: combined { rawInput, content } + content-only
    emit({
      t: "acp.requests.snapshot",
      ...binding,
      streamIncarnation: "inc-1",
      seq: 0,
      items: [
        makeWirePermission("snap-combined", {
          toolCallId: "tc-1",
          title: "Snapshot combined",
          rawInput: combinedRawInput,
          content: combinedContent,
        }),
        makeWirePermission("snap-content-only", {
          toolCallId: "tc-2",
          title: "Snapshot content only",
          content: contentOnlyBlocks,
        }),
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: "Expand details" }));
    expect(view.container.querySelector(".lens-composer-auxbar-perm-path")).toBeNull();
    expect(
      JSON.parse(view.container.querySelector(".lens-composer-auxbar-perm-pre")!.textContent!),
    ).toEqual({ rawInput: combinedRawInput, content: combinedContent });

    // Page to second snapshot request (content-only) and verify parsed expanded JSON equals contentOnlyBlocks.
    fireEvent.click(screen.getByRole("button", { name: "Next request" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand details" }));
    expect(
      JSON.parse(view.container.querySelector(".lens-composer-auxbar-perm-pre")!.textContent!),
    ).toEqual(contentOnlyBlocks);

    // Settle both snapshot requests and verify store rows are scrubbed.
    emit({
      t: "acp.request.settled",
      ...binding,
      streamIncarnation: "inc-1",
      seq: 1,
      requestId: "snap-combined",
      state: "settled",
      resolvedBy: "tui",
      settledAtMs: Date.now(),
    });
    emit({
      t: "acp.request.settled",
      ...binding,
      streamIncarnation: "inc-1",
      seq: 2,
      requestId: "snap-content-only",
      state: "settled",
      resolvedBy: "tui",
      settledAtMs: Date.now(),
    });
    expect(JSON.stringify(store.forLane(lane))).not.toMatch(/second\.md|content-only\.md|old_b|c_old|npm test/);

    // 2. Live acp.request ingress: combined { rawInput, content } + content-only
    emit({
      t: "acp.request",
      ...makeWirePermission("live-combined", {
        toolCallId: "tc-3",
        title: "Live combined",
        rawInput: combinedRawInput,
        content: combinedContent,
      }),
      streamIncarnation: "inc-1",
      seq: 3,
    });
    fireEvent.click(screen.getByRole("button", { name: "Expand details" }));
    expect(
      JSON.parse(view.container.querySelector(".lens-composer-auxbar-perm-pre")!.textContent!),
    ).toEqual({ rawInput: combinedRawInput, content: combinedContent });

    emit({
      t: "acp.request",
      ...makeWirePermission("live-content-only", {
        toolCallId: "tc-4",
        title: "Live content only",
        content: contentOnlyBlocks,
      }),
      streamIncarnation: "inc-1",
      seq: 4,
    });
    fireEvent.click(screen.getByRole("button", { name: "Next request" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand details" }));
    expect(
      JSON.parse(view.container.querySelector(".lens-composer-auxbar-perm-pre")!.textContent!),
    ).toEqual(contentOnlyBlocks);

    // Settle live requests and confirm scrubbing.
    emit({
      t: "acp.request.settled",
      ...binding,
      streamIncarnation: "inc-1",
      seq: 5,
      requestId: "live-combined",
      state: "settled",
      resolvedBy: "tui",
      settledAtMs: Date.now(),
    });
    emit({
      t: "acp.request.settled",
      ...binding,
      streamIncarnation: "inc-1",
      seq: 6,
      requestId: "live-content-only",
      state: "settled",
      resolvedBy: "tui",
      settledAtMs: Date.now(),
    });
    expect(JSON.stringify(store.forLane(lane))).not.toMatch(/second\.md|content-only\.md|old_b|c_old|npm test/);

    // 3. Explicit empty/null fields preserved on snapshot and live opens without inventing absent keys
    emit({
      t: "acp.request",
      ...makeWirePermission("live-cmd-empty-content", {
        toolCallId: "tc-5",
        title: "Run ls",
        rawInput: { command: "ls" },
        content: [],
      }),
      streamIncarnation: "inc-1",
      seq: 7,
    });
    fireEvent.click(screen.getByRole("button", { name: "Expand details" }));
    expect(
      JSON.parse(view.container.querySelector(".lens-composer-auxbar-perm-pre")!.textContent!),
    ).toEqual({ rawInput: { command: "ls" }, content: [] });

    emit({
      t: "acp.request",
      ...makeWirePermission("live-null-raw-plus-content", {
        toolCallId: "tc-6",
        title: "Edit second.md",
        rawInput: null,
        content: combinedContent,
      }),
      streamIncarnation: "inc-1",
      seq: 8,
    });
    fireEvent.click(screen.getByRole("button", { name: "Next request" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand details" }));
    expect(
      JSON.parse(view.container.querySelector(".lens-composer-auxbar-perm-pre")!.textContent!),
    ).toEqual({ rawInput: null, content: combinedContent });

    emit({
      t: "acp.request",
      ...makeWirePermission("live-empty-obj-null-content", {
        toolCallId: "tc-7",
        title: "Empty obj and null content",
        rawInput: {},
        content: null,
      }),
      streamIncarnation: "inc-1",
      seq: 9,
    });
    fireEvent.click(screen.getByRole("button", { name: "Next request" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand details" }));
    expect(
      JSON.parse(view.container.querySelector(".lens-composer-auxbar-perm-pre")!.textContent!),
    ).toEqual({ rawInput: {}, content: null });
  } finally {
    view.unmount();
    cleanup();
    store.dispose();
  }
});

it("projects Claude form questions (single oneOf + _other, multi items.anyOf + _other, text, MCP types, exotic fallback) and quiet settled notices", async () => {
  const lane = { gatewayUrl: "http://test", agentId: "a_claude", sessionId: "s_claude" };
  const claudeFormSchema = {
    type: "object",
    title: "Architecture choices",
    properties: {
      question_0: {
        type: "string",
        title: "Database",
        description: "Which database should store session state?",
        oneOf: [
          { const: "PostgreSQL", title: "PostgreSQL", _meta: { description: "ACID relational store" } },
          { const: "SQLite", title: "SQLite", description: "Embedded single-file store" },
        ],
      },
      question_0_other: {
        type: "string",
        title: "Database (Other)",
        description: "Custom answer for: Which database should store session state?",
      },
      question_1: {
        type: "array",
        title: "Middleware",
        description: "Which middleware layers should be enabled?",
        items: {
          anyOf: [
            { const: "Auth", title: "Auth", _meta: { description: "JWT & bearer verification" } },
            { const: "Logging", title: "Logging", description: "Structured JSON logs" },
          ],
        },
      },
      question_1_other: {
        type: "string",
        title: "Middleware (Other)",
        description: "Custom answer for: Which middleware layers should be enabled?",
      },
      question_2: {
        type: "string",
        title: "Rollout notes",
        description: "Any extra constraints for rollout?",
      },
    },
  };
  const mcpSchema = {
    type: "object",
    required: ["env", "retries", "confirm"],
    properties: {
      env: { type: "string", title: "Environment", enum: ["staging", "prod"], enumNames: ["Staging", "Production"], default: "staging" },
      tags: { type: "array", title: "Tags", items: { enum: ["fast", "safe"] } },
      retries: { type: "integer", title: "Retries", default: 2 },
      confirm: { type: "boolean", title: "Confirm deploy" },
      exotic: { type: "object", title: "Extra config", description: "Raw JSON object" },
    },
  };
  const q1: LaneHookRequest = {
    ...lane,
    offerSeq: 0,
    streamIncarnation: "inc",
    runtimeId: "rt_claude",
    requestId: "q_slice2c",
    harness: "claude",
    createdAtMs: 1000,
    deadlineMs: 60_000,
    deadlineAtMs: 61_000,
    submitting: false,
    method: "elicitation/create",
    mode: "form",
    message: "Architecture choices",
    requestedSchema: claudeFormSchema,
    state: "pending",
  };
  const q2: LaneHookRequest = {
    ...q1,
    requestId: "q_mcp",
    message: "Deploy settings",
    requestedSchema: mcpSchema,
  };
  const urlReq: LaneHookRequest = {
    ...lane,
    offerSeq: 1,
    streamIncarnation: "inc",
    runtimeId: "rt_claude",
    requestId: "u_oauth",
    harness: "claude",
    createdAtMs: 1001,
    deadlineMs: 60_000,
    deadlineAtMs: 61_001,
    submitting: false,
    method: "elicitation/create",
    mode: "url",
    message: "Authorize OAuth",
    url: "https://example.test/auth",
    state: "pending",
  };

  let rows: LaneHookRequest[] = [q1, q2, urlReq];
  const store = {
    watchLane: () => () => {},
    subscribe: () => () => {},
    forLane: () => rows,
    reply: vi.fn().mockResolvedValue(undefined),
    alwaysAllow: vi.fn(),
  };

  const mounted = renderHook(({ canAnswer }) => usePermissionControls(store, lane, "Maintainer", canAnswer), {
    initialProps: { canAnswer: true },
  });
  const controls = mounted.result.current!.requests;
  expect(controls).toHaveLength(3);

  const [c1, c2, signIn] = controls;
  expect(signIn.presentation).toMatchObject({
    kind: "sign-in",
    signInUrl: "https://example.test/auth",
    actionLabels: { accept: "I signed in", decline: "Decline" },
  });
  await signIn.respond("accept");
  expect(store.reply).toHaveBeenLastCalledWith(urlReq, { action: "accept" });
  await signIn.respond("decline");
  expect(store.reply).toHaveBeenLastCalledWith(urlReq, { action: "decline" });
  expect(c1.purpose).toBe("elicitation_form");
  expect(c1.presentation?.kind).toBe("form");
  expect(c1.presentation?.kicker).toBe("Maintainer · claude");
  expect(c1.presentation?.title).toBe("Architecture choices");
  expect(c1.presentation?.actionShortcuts).toBeUndefined();
  expect(c1.allowedActions).toEqual(["accept", "decline"]);
  expect(c1.presentation?.formPrompt?.layout).toBe("questions");
  const f1 = c1.presentation?.formPrompt?.fields ?? [];
  expect(f1).toHaveLength(3);
  expect(f1[0]).toMatchObject({
    id: "question_0",
    label: "Database",
    description: "Which database should store session state?",
    type: "single",
    options: [
      { value: "PostgreSQL", label: "PostgreSQL", description: "ACID relational store" },
      { value: "SQLite", label: "SQLite", description: "Embedded single-file store" },
    ],
    otherField: {
      id: "question_0_other",
      label: "Database (Other)",
      description: "Custom answer for: Which database should store session state?",
    },
  });
  expect(f1[1]).toMatchObject({
    id: "question_1",
    label: "Middleware",
    description: "Which middleware layers should be enabled?",
    type: "multi",
    options: [
      { value: "Auth", label: "Auth", description: "JWT & bearer verification" },
      { value: "Logging", label: "Logging", description: "Structured JSON logs" },
    ],
    otherField: {
      id: "question_1_other",
      label: "Middleware (Other)",
      description: "Custom answer for: Which middleware layers should be enabled?",
    },
  });
  expect(f1[2]).toMatchObject({
    id: "question_2",
    label: "Rollout notes",
    description: "Any extra constraints for rollout?",
    type: "text",
  });

  // MCP form types + exotic property fallback preserves every property + raw schema detail.
  expect(c2.presentation?.formPrompt?.layout).toBe("form");
  const f2 = c2.presentation?.formPrompt?.fields ?? [];
  expect(f2.map((f) => [f.id, f.type, Boolean(f.required)])).toEqual([
    ["env", "single", true],
    ["tags", "multi", false],
    ["retries", "number", true],
    ["confirm", "bool", true],
    ["exotic", "text", false],
  ]);
  expect(c2.presentation?.formPrompt?.initialValues).toEqual({ env: "staging", retries: 2 });
  expect(c2.presentation?.details?.formattedArgs).toContain('"exotic"');

  // Respond wiring for accept, decline, cancel.
  await c1.respond("accept", { question_0: "PostgreSQL", question_1: ["Auth"], question_1_other: "Rate limiting" });
  expect(store.reply).toHaveBeenLastCalledWith(q1, {
    action: "accept",
    content: { question_0: "PostgreSQL", question_1: ["Auth"], question_1_other: "Rate limiting" },
  });
  await c1.respond("decline");
  expect(store.reply).toHaveBeenLastCalledWith(q1, { action: "decline" });
  await c1.respond("cancel");
  expect(store.reply).toHaveBeenLastCalledWith(q1, { action: "cancel" });

  // Read-only / lane switch revokes captured respond handler.
  mounted.rerender({ canAnswer: false });
  await expect(c1.respond("accept", { question_0: "SQLite" })).rejects.toThrow();

  // Settled form question yields quiet settled notice with scrubbed detail.
  rows = [
    {
      ...q1,
      state: "settled",
      resolvedBy: "lens",
      settledAtMs: 3000,
      message: "Request",
      requestedSchema: undefined,
    },
  ];
  mounted.rerender({ canAnswer: true });
  expect(mounted.result.current!.requests).toHaveLength(0);
  expect(mounted.result.current!.settledNotice).toMatchObject({
    state: "lens",
    summary: "Answered in Lens",
    detail: "Request",
  });
  mounted.unmount();
});

it("a replacement offer cannot receive the old draft or held accept", async () => {
  const lane = { gatewayUrl: "http://gateway", agentId: "a_cl", sessionId: "s_cl" };
  const binding = { agentId: lane.agentId, sessionId: lane.sessionId, runtimeId: "rt_cl" };
  const invoke = vi.fn().mockResolvedValue({ ok: true });
  let onHookEvent: (e: unknown) => void = () => {
    throw new Error("listener missing");
  };
  let markReady!: () => void;
  const off = Object.assign(vi.fn(), {
    ready: new Promise<void>((resolve) => {
      markReady = resolve;
    }),
  });
  const ctx = {
    events: {
      on: vi.fn((_stream, handler) => {
        onHookEvent = handler;
        return off;
      }),
    },
    backend: { invoke },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const store = new HookRequestStore(ctx);

  function MountedClaudeBar() {
    const perms = usePermissionControls(store, lane, "Maintainer", true);
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "mounted-claude", scope: "primary", sessionId: lane.sessionId },
      transcript: { messages: [], rows: [] },
      composer: { submit: vi.fn() },
      addOns: {
        controlRequests: {
          requests: perms?.requests ?? [],
          ...(perms?.settledNotice ? { settledNotice: perms.settledNotice } : {}),
        },
      },
    });
    return (
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar />
      </ChatContractProvider>
    );
  }

  const snapshot: NexusSnapshot = {
    sourceEpoch: 1,
    rosterEpoch: 1,
    status: { configured: true, connected: true, gatewayUrl: lane.gatewayUrl, writeAuthenticated: true },
    members: [
      {
        agentId: lane.agentId,
        sessionId: lane.sessionId,
        agent: "claude",
        name: "maintainer",
        role: null,
        currentWork: null,
        presence: "online",
      },
    ],
    threads: [],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };

  const view = render(<MountedClaudeBar />);
  try {
    store.reconcile(snapshot);
    markReady();
    await waitFor(() =>
      expect(invoke.mock.calls.filter(([verb]) => verb === "hook_requests_watch")).toHaveLength(1),
    );
    const watch = invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")![1];

    const snap = (inc: string, msg: string) => ({ t:"acp.requests.snapshot", ...binding, streamIncarnation:inc, seq:0,
      items:[{...binding,requestId:"same",harness:"claude",method:"elicitation/create",
      createdAtMs:Date.now(),deadlineMs:60000,deadlineAtMs:Date.now()+60000,
      params:{mode:"form",message:msg,requestedSchema:{type:"object",properties:{q:{type:"string",title:"Answer"}},required:["q"]}}}]});
    act(()=>onHookEvent({...watch, kind:"frame",frame:snap("A","First question")}));
    fireEvent.change(screen.getByRole("textbox",{name:"Answer"}),{target:{value:"First answer only"}});
    fireEvent.pointerDown(screen.getByRole("button",{name:"Accept"}));
    act(()=>{
      onHookEvent({...watch,kind:"disconnected"});
      onHookEvent({...watch,kind:"frame",frame:snap("B","Different question")});
    });
    expect(screen.getByText("Different question")).toBeTruthy();
    const box=screen.getByRole("textbox",{name:"Answer"}) as HTMLInputElement;
    expect.soft(box.value).toBe("");
    fireEvent.click(screen.getByRole("button",{name:"Accept"}));
    expect(invoke.mock.calls.filter(([verb])=>verb==="hook_request_reply")).toEqual([]);
  } finally {view.unmount();cleanup();store.dispose();}
});

it("fences a prefilled replacement offer that reuses requestId across reconnect against held Space/mouse Accept", async () => {
  const lane = { gatewayUrl: "http://gateway", agentId: "a_cl2", sessionId: "s_cl2" };
  const binding = { agentId: lane.agentId, sessionId: lane.sessionId, runtimeId: "rt_cl2" };
  const invoke = vi.fn().mockResolvedValue({ ok: true });
  let onHookEvent: (e: unknown) => void = () => {
    throw new Error("listener missing");
  };
  let markReady!: () => void;
  const off = Object.assign(vi.fn(), {
    ready: new Promise<void>((resolve) => {
      markReady = resolve;
    }),
  });
  const ctx = {
    events: {
      on: vi.fn((_stream, handler) => {
        onHookEvent = handler;
        return off;
      }),
    },
    backend: { invoke },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const store = new HookRequestStore(ctx);

  function MountedClaudeBar() {
    const perms = usePermissionControls(store, lane, "Maintainer", true);
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "mounted-claude-2", scope: "primary", sessionId: lane.sessionId },
      transcript: { messages: [], rows: [] },
      composer: { submit: vi.fn() },
      addOns: {
        controlRequests: {
          requests: perms?.requests ?? [],
          ...(perms?.settledNotice ? { settledNotice: perms.settledNotice } : {}),
        },
      },
    });
    return (
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar />
      </ChatContractProvider>
    );
  }

  const snapshot: NexusSnapshot = {
    sourceEpoch: 1,
    rosterEpoch: 1,
    status: { configured: true, connected: true, gatewayUrl: lane.gatewayUrl, writeAuthenticated: true },
    members: [
      {
        agentId: lane.agentId,
        sessionId: lane.sessionId,
        agent: "claude",
        name: "maintainer",
        role: null,
        currentWork: null,
        presence: "online",
      },
    ],
    threads: [],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };

  const view = render(<MountedClaudeBar />);
  try {
    store.reconcile(snapshot);
    markReady();
    await waitFor(() =>
      expect(invoke.mock.calls.filter(([verb]) => verb === "hook_requests_watch")).toHaveLength(1),
    );
    const watch = invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")![1];
    const snap = (inc: string, msg: string, def: string) => ({
      t: "acp.requests.snapshot",
      ...binding,
      streamIncarnation: inc,
      seq: 0,
      items: [
        {
          ...binding,
          requestId: "same",
          harness: "claude",
          method: "elicitation/create",
          createdAtMs: Date.now(),
          deadlineMs: 60_000,
          deadlineAtMs: Date.now() + 60_000,
          params: {
            mode: "form",
            message: msg,
            requestedSchema: {
              type: "object",
              properties: { q: { type: "string", title: "Answer", default: def } },
              required: ["q"],
            },
          },
        },
      ],
    });

    act(() => onHookEvent({ ...watch, kind: "frame", frame: snap("inc-1", "Q1", "d1") }));
    const accept1 = screen.getByRole("button", { name: "Accept" });
    accept1.focus();
    fireEvent.keyDown(accept1, { key: " " });
    act(() => {
      onHookEvent({ ...watch, kind: "disconnected" });
      onHookEvent({ ...watch, kind: "frame", frame: snap("inc-2", "Q2", "d2") });
    });
    expect((screen.getByRole("textbox", { name: "Answer" }) as HTMLInputElement).value).toBe("d2");
    const accept2 = screen.getByRole("button", { name: "Accept" }) as HTMLButtonElement;
    expect(accept2.disabled).toBe(false);
    fireEvent.keyUp(accept2, { key: " " });
    fireEvent.click(accept2);
    expect(invoke.mock.calls.filter(([verb]) => verb === "hook_request_reply")).toEqual([]);
  } finally {
    view.unmount();
    cleanup();
    store.dispose();
  }
});

it("keeps a replacement same-ID question mounted and answerable when an in-flight older reply settles late as delivery_unknown", async () => {
  const lane = { gatewayUrl: "http://gateway", agentId: "a_cl3", sessionId: "s_cl3" };
  const binding = { agentId: lane.agentId, sessionId: lane.sessionId, runtimeId: "rt_cl3" };
  let resolveA!: (value: unknown) => void;
  const invoke = vi.fn((verb: string, _args?: Record<string, unknown>) => {
    if (verb === "hook_request_reply") {
      if (!resolveA) {
        return new Promise((res) => {
          resolveA = res;
        });
      }
      return Promise.resolve({
        requestId: "same",
        state: "settled",
        resolvedBy: "lens",
        settledAtMs: Date.now(),
      });
    }
    return Promise.resolve({ ok: true });
  });
  let onHookEvent: (e: unknown) => void = () => {
    throw new Error("listener missing");
  };
  let markReady!: () => void;
  const off = Object.assign(vi.fn(), {
    ready: new Promise<void>((resolve) => {
      markReady = resolve;
    }),
  });
  const ctx = {
    events: {
      on: vi.fn((_stream, handler) => {
        onHookEvent = handler;
        return off;
      }),
    },
    backend: { invoke },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const store = new HookRequestStore(ctx);

  function MountedClaudeBar() {
    const perms = usePermissionControls(store, lane, "Maintainer", true);
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "mounted-claude-3", scope: "primary", sessionId: lane.sessionId },
      transcript: { messages: [], rows: [] },
      composer: { submit: vi.fn() },
      addOns: {
        controlRequests: {
          requests: perms?.requests ?? [],
          ...(perms?.settledNotice ? { settledNotice: perms.settledNotice } : {}),
        },
      },
    });
    return (
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar />
      </ChatContractProvider>
    );
  }

  const snapshot: NexusSnapshot = {
    sourceEpoch: 1,
    rosterEpoch: 1,
    status: { configured: true, connected: true, gatewayUrl: lane.gatewayUrl, writeAuthenticated: true },
    members: [
      {
        agentId: lane.agentId,
        sessionId: lane.sessionId,
        agent: "claude",
        name: "maintainer",
        role: null,
        currentWork: null,
        presence: "online",
      },
    ],
    threads: [],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };

  const view = render(<MountedClaudeBar />);
  try {
    store.reconcile(snapshot);
    markReady();
    await waitFor(() =>
      expect(invoke.mock.calls.filter(([verb]) => verb === "hook_requests_watch")).toHaveLength(1),
    );
    const watch = invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")![1];
    const snap = (inc: string, msg: string) => ({
      t: "acp.requests.snapshot",
      ...binding,
      streamIncarnation: inc,
      seq: 0,
      items: [
        {
          ...binding,
          requestId: "same",
          harness: "claude",
          method: "elicitation/create",
          createdAtMs: Date.now(),
          deadlineMs: 60_000,
          deadlineAtMs: Date.now() + 60_000,
          params: {
            mode: "form",
            message: msg,
            requestedSchema: {
              type: "object",
              properties: { q: { type: "string", title: "Answer" } },
              required: ["q"],
            },
          },
        },
      ],
    });

    act(() => onHookEvent({ ...watch, kind: "frame", frame: snap("inc-A", "Question A") }));
    fireEvent.change(screen.getByRole("textbox", { name: "Answer" }), { target: { value: "Answer A" } });
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "hook_request_reply",
        expect.objectContaining({
          requestId: "same",
          streamIncarnation: "inc-A",
          offerSeq: 0,
          content: { q: "Answer A" },
        }),
      ),
    );

    // Resnapshot B replaces A while A's reply is still in flight; then A returns late 503 delivery_unknown.
    act(() => {
      onHookEvent({ ...watch, kind: "disconnected" });
      onHookEvent({ ...watch, kind: "frame", frame: snap("inc-B", "Question B") });
    });
    await act(async () => {
      resolveA({
        requestId: "same",
        state: "delivery_unknown",
        resolvedBy: "lens",
        settledAtMs: Date.now(),
        error: "request_detached",
      });
      await Promise.resolve();
    });

    // Fresh Question B must remain live, clean, and answerable.
    expect(screen.getByText("Question B")).toBeTruthy();
    expect(screen.queryByText("Request detached")).toBeNull();
    const boxB = screen.getByRole("textbox", { name: "Answer" }) as HTMLInputElement;
    expect(boxB.value).toBe("");
    fireEvent.change(boxB, { target: { value: "Answer B" } });
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenLastCalledWith(
        "hook_request_reply",
        expect.objectContaining({
          requestId: "same",
          streamIncarnation: "inc-B",
          offerSeq: 0,
          content: { q: "Answer B" },
        }),
      ),
    );
    await waitFor(() => expect(screen.getByText("Answered in Lens")).toBeTruthy());
  } finally {
    view.unmount();
    cleanup();
    store.dispose();
  }
});

it("auto-watches a claude lane end-to-end into AuxiliaryChatBar, answers a Claude form question, and scrubs on settlement", async () => {
  const lane = { gatewayUrl: "http://gateway", agentId: "a_cl", sessionId: "s_cl" };
  const binding = { agentId: lane.agentId, sessionId: lane.sessionId, runtimeId: "rt_cl" };
  const invoke = vi.fn().mockResolvedValue({ ok: true });
  let onHookEvent: (e: unknown) => void = () => {
    throw new Error("listener missing");
  };
  let markReady!: () => void;
  const off = Object.assign(vi.fn(), {
    ready: new Promise<void>((resolve) => {
      markReady = resolve;
    }),
  });
  const ctx = {
    events: {
      on: vi.fn((_stream, handler) => {
        onHookEvent = handler;
        return off;
      }),
    },
    backend: { invoke },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const store = new HookRequestStore(ctx);

  function MountedClaudeBar() {
    const perms = usePermissionControls(store, lane, "Maintainer", true);
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "mounted-claude", scope: "primary", sessionId: lane.sessionId },
      transcript: { messages: [], rows: [] },
      composer: { submit: vi.fn() },
      addOns: {
        controlRequests: {
          requests: perms?.requests ?? [],
          ...(perms?.settledNotice ? { settledNotice: perms.settledNotice } : {}),
        },
      },
    });
    return (
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar />
      </ChatContractProvider>
    );
  }

  const snapshot: NexusSnapshot = {
    sourceEpoch: 1,
    rosterEpoch: 1,
    status: { configured: true, connected: true, gatewayUrl: lane.gatewayUrl, writeAuthenticated: true },
    members: [
      {
        agentId: lane.agentId,
        sessionId: lane.sessionId,
        agent: "claude",
        name: "maintainer",
        role: null,
        currentWork: null,
        presence: "online",
      },
    ],
    threads: [],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };

  const view = render(<MountedClaudeBar />);
  try {
    store.reconcile(snapshot);
    markReady();
    await waitFor(() =>
      expect(invoke.mock.calls.filter(([verb]) => verb === "hook_requests_watch")).toHaveLength(1),
    );
    const watch = invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")![1];
    const emit = (frame: unknown) => act(() => onHookEvent({ ...watch, kind: "frame", frame }));

    emit({
      t: "acp.requests.snapshot",
      ...binding,
      streamIncarnation: "inc-cl",
      seq: 0,
      items: [
        {
          ...binding,
          requestId: "cl-q1",
          harness: "claude",
          method: "elicitation/create",
          createdAtMs: Date.now(),
          deadlineMs: 60_000,
          deadlineAtMs: Date.now() + 60_000,
          params: {
            mode: "form",
            message: "Pick database and middleware",
            requestedSchema: {
              type: "object",
              properties: {
                question_0: {
                  type: "string",
                  title: "Database",
                  description: "Which database should we use?",
                  oneOf: [
                    { const: "PostgreSQL", title: "PostgreSQL", _meta: { description: "ACID relational store" } },
                    { const: "SQLite", title: "SQLite", description: "Embedded file store" },
                  ],
                },
                question_0_other: {
                  type: "string",
                  title: "Database (Other)",
                  description: "Custom answer for: Which database should we use?",
                },
                question_1: {
                  type: "array",
                  title: "Features",
                  description: "Which features should be enabled?",
                  items: {
                    anyOf: [
                      { const: "Auth", title: "Auth", _meta: { description: "Bearer auth" } },
                      { const: "Logging", title: "Logging", description: "Structured logs" },
                    ],
                  },
                },
                question_1_other: {
                  type: "string",
                  title: "Features (Other)",
                  description: "Custom answer for: Which features should be enabled?",
                },
                question_2: {
                  type: "string",
                  title: "Notes",
                  description: "Any rollout notes?",
                },
              },
            },
          },
        },
      ],
    });

    expect(screen.getByText("Maintainer · claude")).toBeTruthy();
    expect(screen.getByText("Which database should we use?")).toBeTruthy();
    expect(screen.getByText("ACID relational store")).toBeTruthy();
    expect(screen.getByText("Embedded file store")).toBeTruthy();
    expect(screen.getByText("1/3")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "PostgreSQL" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("2/3")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Auth" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Logging" }));
    fireEvent.change(screen.getByLabelText("Features (Other)"), { target: { value: "Rate limiting" } });
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("3/3")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
    const acceptBtn = screen.getByRole("button", { name: "Accept" }) as HTMLButtonElement;
    expect(acceptBtn.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Ship today" } });
    expect(acceptBtn.disabled).toBe(false);

    invoke.mockResolvedValue({
      requestId: "cl-q1",
      state: "settled",
      resolvedBy: "lens",
      settledAtMs: Date.now(),
    });
    fireEvent.click(acceptBtn);

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "hook_request_reply",
        expect.objectContaining({
          requestId: "cl-q1",
          method: "elicitation/create",
          action: "accept",
          content: {
            question_0: "PostgreSQL",
            question_1: ["Auth", "Logging"],
            question_1_other: "Rate limiting",
            question_2: "Ship today",
          },
        }),
      ),
    );
    await waitFor(() => expect(screen.getByText("Answered in Lens")).toBeTruthy());
    expect(JSON.stringify(store.forLane(lane))).not.toMatch(/PostgreSQL|Rate limiting|Ship today|Which database/);
  } finally {
    view.unmount();
    cleanup();
    store.dispose();
  }
});
