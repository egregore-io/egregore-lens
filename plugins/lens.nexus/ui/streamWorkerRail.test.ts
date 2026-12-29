// @vitest-environment jsdom
import { renderHook, act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useCurrentStepFact } from "./agentSessionSelectors";
import { LiveStreamClient } from "./liveStreamClient";
import {
  adaptSessionStreamMutation,
  admitsRawStreamMutation,
  applyLiveStreamEvent,
  createLiveStreamState,
  flushLiveStreamPatches,
  setLiveStreamAuthority,
} from "./liveStreamReducer";
import type { NexusUi } from "./runtime";
import { STREAM_WORKER_MODE_STORAGE_KEY, readStreamWorkerMode } from "./streamWorkerMode";

describe("streamWorkerMode", () => {
  afterEach(() => {
    window.localStorage.clear();
  });

  it("defaults to legacy and disallows shadow mode", () => {
    expect(readStreamWorkerMode()).toBe("legacy");
    window.localStorage.setItem(STREAM_WORKER_MODE_STORAGE_KEY, "shadow");
    expect(readStreamWorkerMode()).toBe("legacy");
    window.localStorage.setItem(STREAM_WORKER_MODE_STORAGE_KEY, "worker");
    expect(readStreamWorkerMode()).toBe("worker");
  });
});

describe("adaptSessionStreamMutation exact observe.py payloads", () => {
  const base = {
    session: "planner",
    gateway: "http://127.0.0.1:4100",
    agentId: "a_planner",
    runtimeSessionId: "s_planner",
  };
  const expectedLane = JSON.stringify([base.gateway, base.agentId, base.runtimeSessionId]);

  it("derives canonical JSON lane key when laneKey is absent and skips text_preview", () => {
    expect(
      adaptSessionStreamMutation({ ...base, op: "text_preview", preview: { id: "p1", offset: 0, delta: "Hi" } }),
    ).toEqual([]);

    expect(
      adaptSessionStreamMutation({ ...base, op: "turn_active", turnActive: true }),
    ).toEqual([
      {
        type: "stream_event",
        laneKey: expectedLane,
        agentId: "a_planner",
        op: "turn_active",
        turnActive: true,
      },
    ]);
  });

  it("treats turn_failure with turnError: null as a clear and turn_active false + turnFailed: true as a failure", () => {
    const state = createLiveStreamState();

    // RUN_ERROR payload from observe.py:6075-6088
    const runErrorEvents = adaptSessionStreamMutation({
      ...base,
      op: "turn_active",
      turnActive: false,
      turnFailed: true,
      turnError: "provider exploded",
    });
    expect(runErrorEvents).toEqual([
      { type: "stream_event", laneKey: expectedLane, agentId: "a_planner", op: "turn_active", turnActive: false },
      { type: "stream_event", laneKey: expectedLane, agentId: "a_planner", op: "turn_failure", turnFailed: true },
    ]);
    for (const ev of runErrorEvents) applyLiveStreamEvent(state, ev);
    const b1 = flushLiveStreamPatches(state, 100);
    expect(b1?.rail[0]).toMatchObject({ working: false, turnFailed: true });

    // Clear payload from observe.py:6070
    const clearEvents = adaptSessionStreamMutation({
      ...base,
      op: "turn_failure",
      turnError: null,
    });
    expect(clearEvents).toEqual([
      { type: "stream_event", laneKey: expectedLane, agentId: "a_planner", op: "turn_failure", turnFailed: false },
    ]);
    for (const ev of clearEvents) applyLiveStreamEvent(state, ev);
    const b2 = flushLiveStreamPatches(state, 200);
    expect(b2?.rail[0]).toMatchObject({ working: false, turnFailed: false });

    // Explicit failure payload with empty error message still marks turnFailed: true
    const emptyErr = adaptSessionStreamMutation({ ...base, op: "turn_failure", turnError: "" });
    expect(emptyErr).toEqual([
      { type: "stream_event", laneKey: expectedLane, agentId: "a_planner", op: "turn_failure", turnFailed: true },
    ]);
  });

  it("drops malformed payloads without identity", () => {
    expect(adaptSessionStreamMutation(null)).toEqual([]);
    expect(adaptSessionStreamMutation({})).toEqual([]);
    expect(adaptSessionStreamMutation({ op: "turn_active", turnActive: true })).toEqual([]);
  });

  it("emits rail summaries on closed-lane state transitions only when rail state changes", () => {
    const state = createLiveStreamState();
    for (const ev of adaptSessionStreamMutation({ ...base, op: "turn_active", turnActive: true })) {
      applyLiveStreamEvent(state, ev);
    }
    const b1 = flushLiveStreamPatches(state, 100);
    expect(b1?.chats).toEqual([]);
    expect(b1?.rail).toEqual([
      {
        agentId: "a_planner",
        laneKey: expectedLane,
        working: true,
        waiting: false,
        turnFailed: false,
        unread: 0,
        currentStep: null,
      },
    ]);

    for (const ev of adaptSessionStreamMutation({ ...base, op: "turn_active", turnActive: true })) {
      applyLiveStreamEvent(state, ev);
    }
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "upsert",
      row: { id: "r1", role: "agent", text: "working...", when: 1200 },
    })) {
      applyLiveStreamEvent(state, ev);
    }
    expect(flushLiveStreamPatches(state, 200)).toBeNull();

    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "upsert",
      row: { id: "r1", role: "agent", text: "done", when: 1300, settled: true },
    })) {
      applyLiveStreamEvent(state, ev);
    }
    const b2 = flushLiveStreamPatches(state, 300);
    expect(b2?.chats).toEqual([]);
    expect(b2?.rail[0]).toMatchObject({ working: false, turnFailed: false });
  });
});

describe("authority fencing and viewer/generation resets", () => {
  it("rejects delayed generation A events after replacement by generation B on the same lane and preserves same-gen events on viewer switch", () => {
    const state = createLiveStreamState();
    const laneKey = JSON.stringify(["http://127.0.0.1:4100", "a_planner", "s_planner"]);
    setLiveStreamAuthority(state, {
      gateway: "http://127.0.0.1:4100",
      sourceGeneration: "gen-A",
      viewer: "viewer-1",
      awaitingProof: false,
    });
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey,
      agentId: "a_planner",
      op: "step",
      currentStep: "Old step A",
    });
    expect(flushLiveStreamPatches(state, 100)?.rail[0]?.currentStep).toBe("Old step A");

    // Rotate generation A -> B on the same lane
    const reset = setLiveStreamAuthority(state, {
      gateway: "http://127.0.0.1:4100",
      sourceGeneration: "gen-B",
      viewer: "viewer-1",
      awaitingProof: false,
    });
    expect(reset).toBe(true);
    expect(state.lanes.size).toBe(0);
    expect(
      admitsRawStreamMutation(state, {
        gateway: "http://127.0.0.1:4100",
        sourceGeneration: "gen-A",
        op: "step",
        currentStep: "Delayed A",
      }),
    ).toBe(false);
    expect(
      admitsRawStreamMutation(state, {
        gateway: "http://127.0.0.1:4100",
        sourceGeneration: "gen-B",
        op: "step",
        currentStep: "Fresh B",
      }),
    ).toBe(true);

    // Viewer-only switch clears lanes without fencing the still-current generation B
    const viewerReset = setLiveStreamAuthority(state, {
      gateway: "http://127.0.0.1:4100",
      sourceGeneration: "gen-B",
      viewer: "viewer-2",
      awaitingProof: false,
    });
    expect(viewerReset).toBe(true);
    expect(
      admitsRawStreamMutation(state, {
        gateway: "http://127.0.0.1:4100",
        sourceGeneration: "gen-B",
        op: "step",
        currentStep: "Viewer 2 step",
      }),
    ).toBe(true);

    // While awaiting generation proof, incoming events are dropped
    setLiveStreamAuthority(state, {
      gateway: "http://127.0.0.1:4100",
      sourceGeneration: "gen-B",
      viewer: "viewer-2",
      awaitingProof: true,
    });
    expect(
      admitsRawStreamMutation(state, {
        gateway: "http://127.0.0.1:4100",
        sourceGeneration: "gen-B",
        op: "step",
      }),
    ).toBe(false);
  });

  it("clears client rail cache and notifies useCurrentStepFact on reset while leaving default-off legacy untouched", () => {
    const laneKey = "lane-1";
    const posted: unknown[] = [];
    const fakeWorker = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as (() => void) | null,
      postMessage: (msg: unknown) => { posted.push(msg); },
      terminate: vi.fn(),
    };
    const client = new LiveStreamClient({
      createWorker: () => fakeWorker as unknown as Worker,
      scheduleFrame: (cb) => {
        cb();
        return 1;
      },
      cancelFrame: () => {},
    });
    client.start();

    const legacySubscribe = vi.fn(() => () => {});
    const workerUi = {
      isStreamWorkerEnabled: () => true,
      getWorkerRailSummary: (k: string) => client.getRailSummary(k),
      subscribeWorkerRail: (k: string, cb: () => void) => client.subscribeRail(k, cb),
      subscribeWorkerRailReset: (cb: () => void) => client.subscribeRailReset(cb),
      sessionStream: {
        subscribe: legacySubscribe,
        getSnapshot: () => ({ revision: 1, rows: new Map() }),
        getTimelineRevision: () => 1,
      },
    } as unknown as NexusUi;

    const { result } = renderHook(() => useCurrentStepFact(workerUi, laneKey));
    expect(result.current).toBeNull();
    expect(legacySubscribe).not.toHaveBeenCalled();

    act(() => {
      fakeWorker.onmessage?.({
        data: {
          type: "patch",
          batch: {
            seq: 1,
            hasMore: false,
            chats: [],
            rail: [
              {
                agentId: "a1",
                laneKey,
                working: true,
                waiting: false,
                turnFailed: false,
                unread: 0,
                currentStep: "Running tests",
              },
            ],
          },
        },
      } as MessageEvent);
    });
    expect(result.current).toBe("Running tests");

    act(() => {
      client.reset();
    });
    expect(result.current).toBeNull();
    expect(posted.some((m) => (m as { type?: string }).type === "reset")).toBe(true);

    // Default-off legacy mode keeps reading sessionStream instead of the worker
    const legacyRows = new Map([
      ["t1", { id: "t1", role: "tool", text: "", when: 1, tool: { id: "c1", name: "shell", status: "running", args: "{}", result: "" } }],
    ]);
    const legacyUi = {
      isStreamWorkerEnabled: () => false,
      getWorkerRailSummary: () => ({ currentStep: "Ignored worker step" }),
      subscribeWorkerRail: () => () => {},
      subscribeWorkerRailReset: () => () => {},
      sessionStream: {
        subscribe: legacySubscribe,
        getSnapshot: () => ({ revision: 2, rows: legacyRows }),
        getTimelineRevision: () => 2,
      },
    } as unknown as NexusUi;
    const legacyHook = renderHook(() => useCurrentStepFact(legacyUi, laneKey));
    expect(legacySubscribe).toHaveBeenCalled();
    expect(legacyHook.result.current).not.toBe("Ignored worker step");

    client.dispose();
  });

  it("derives currentStep from real tool upserts, newer input, and row removals without synthetic op=step", () => {
    const state = createLiveStreamState();
    const base = {
      session: "planner",
      gateway: "http://127.0.0.1:4100",
      agentId: "a_planner",
      runtimeSessionId: "s_planner",
    };

    // Real read_file tool upsert on a closed lane updates rail currentStep.
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "upsert",
      row: {
        id: "t1",
        role: "tool",
        when: 100,
        text: "",
        tool: { id: "c1", name: "read_file", status: "running", args: JSON.stringify({ file_path: "/repo/src/app.ts" }), result: "" },
      },
    })) {
      applyLiveStreamEvent(state, ev);
    }
    expect(flushLiveStreamPatches(state, 100)?.rail[0]?.currentStep).toBe("Reads app.ts");

    // Newer tool summary replaces it.
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "upsert",
      row: {
        id: "t2",
        role: "tool",
        when: 200,
        text: "",
        tool: { id: "c2", name: "shell", status: "running", args: JSON.stringify({ description: "Run unit tests" }), result: "" },
      },
    })) {
      applyLiveStreamEvent(state, ev);
    }
    expect(flushLiveStreamPatches(state, 200)?.rail[0]?.currentStep).toBe("Run unit tests");

    // Removing the newest tool restores the prior tool step.
    for (const ev of adaptSessionStreamMutation({ ...base, op: "remove", rowId: "t2" })) {
      applyLiveStreamEvent(state, ev);
    }
    expect(flushLiveStreamPatches(state, 300)?.rail[0]?.currentStep).toBe("Reads app.ts");

    // Newer operator input clears currentStep back to null.
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "upsert",
      row: { id: "u1", role: "operator", when: 350, text: "Next task" },
    })) {
      applyLiveStreamEvent(state, ev);
    }
    expect(flushLiveStreamPatches(state, 400)?.rail[0]?.currentStep).toBeNull();
  });

  it("derives currentStep from append_tool_args on closed lanes and preserves Map insertion order on equal-timestamp replays", () => {
    const state = createLiveStreamState();
    const base = {
      session: "planner",
      gateway: "http://127.0.0.1:4100",
      agentId: "a_planner",
      runtimeSessionId: "s_planner",
    };

    // Partial read_file tool args -> no step yet.
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "upsert",
      row: {
        id: "t-partial",
        role: "tool",
        when: 100,
        text: "",
        tool: { id: "c1", name: "read_file", status: "running", args: '{"path":"app', result: "" },
      },
    })) {
      applyLiveStreamEvent(state, ev);
    }
    expect(flushLiveStreamPatches(state, 100)).toBeNull();

    // Equal-timestamp B arrives BEFORE A completes via append_tool_args.
    // A's slot was reserved on first upsert, so completing A updates in place
    // and B stays current until B is removed.
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "upsert",
      row: {
        id: "t-b",
        role: "tool",
        when: 100,
        text: "",
        tool: { id: "c2", name: "edit_file", status: "running", args: '{"path":"b.ts"}', result: "" },
      },
    })) {
      applyLiveStreamEvent(state, ev);
    }
    expect(flushLiveStreamPatches(state, 200)?.rail[0]?.currentStep).toBe("Changes b.ts");

    // Completing A updates A in place; B remains current.
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "append_tool_args",
      rowId: "t-partial",
      delta: '.ts"}',
    })) {
      applyLiveStreamEvent(state, ev);
    }
    expect(flushLiveStreamPatches(state, 300)).toBeNull();

    // Replaying complete A must NOT promote A over B.
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "upsert",
      row: {
        id: "t-partial",
        role: "tool",
        when: 100,
        text: "",
        tool: { id: "c1", name: "read_file", status: "running", args: '{"path":"app.ts"}', result: "" },
      },
    })) {
      applyLiveStreamEvent(state, ev);
    }
    expect(flushLiveStreamPatches(state, 400)).toBeNull();

    // Removing B reveals completed A; removing A clears to null.
    for (const ev of adaptSessionStreamMutation({ ...base, op: "remove", rowId: "t-b" })) {
      applyLiveStreamEvent(state, ev);
    }
    expect(flushLiveStreamPatches(state, 500)?.rail[0]?.currentStep).toBe("Reads app.ts");

    for (const ev of adaptSessionStreamMutation({ ...base, op: "remove", rowId: "t-partial" })) {
      applyLiveStreamEvent(state, ev);
    }
    expect(flushLiveStreamPatches(state, 600)?.rail[0]?.currentStep).toBeNull();

    // Replacement with non-tool row clears partial tool args so later append_tool_args is ignored.
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "upsert",
      row: { id: "t-gone", role: "tool", when: 500, text: "", tool: { id: "c3", name: "read_file", status: "running", args: '{"path":"x', result: "" } },
    })) {
      applyLiveStreamEvent(state, ev);
    }
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "upsert",
      row: { id: "t-gone", role: "assistant", when: 500, text: "replaced" },
    })) {
      applyLiveStreamEvent(state, ev);
    }
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "append_tool_args",
      rowId: "t-gone",
      delta: '.ts"}',
    })) {
      applyLiveStreamEvent(state, ev);
    }
    expect(flushLiveStreamPatches(state, 700)).toBeNull();

    // Replacement tool row omitting args clears stale partial args too.
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "upsert",
      row: { id: "t-noargs", role: "tool", when: 600, text: "", tool: { id: "c4", name: "read_file", status: "running", args: '{"path":"stale', result: "" } },
    })) {
      applyLiveStreamEvent(state, ev);
    }
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "upsert",
      row: { id: "t-noargs", role: "tool", when: 600, text: "", tool: { id: "c5", name: "read_file", status: "running" } },
    })) {
      applyLiveStreamEvent(state, ev);
    }
    for (const ev of adaptSessionStreamMutation({
      ...base,
      op: "append_tool_args",
      rowId: "t-noargs",
      delta: '.ts"}',
    })) {
      applyLiveStreamEvent(state, ev);
    }
    expect(flushLiveStreamPatches(state, 800)).toBeNull();
  });

  it("discards queued stale patches across consecutive resets and delayed A after switch to B", () => {
    const laneKey = "lane-1";
    const posted: Array<Record<string, unknown>> = [];
    const fakeWorker = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as (() => void) | null,
      postMessage: (msg: unknown) => { posted.push(msg as Record<string, unknown>); },
      terminate: vi.fn(),
    };
    const client = new LiveStreamClient({
      createWorker: () => fakeWorker as unknown as Worker,
      scheduleFrame: (cb) => {
        cb();
        return 1;
      },
      cancelFrame: () => {},
    });
    client.start();
    client.setAuthority({ gateway: "gw", sourceGeneration: "gen-A", viewer: "v1", awaitingProof: false });

    // Switch A -> B bumps clientEpoch to 1; consecutive reset bumps clientEpoch to 2.
    client.setAuthority({ gateway: "gw", sourceGeneration: "gen-B", viewer: "v1", awaitingProof: false });
    client.reset();
    expect(posted.filter((m) => m.type === "set_authority").at(-1)?.clientEpoch).toBe(1);
    expect(posted.filter((m) => m.type === "reset").at(-1)?.clientEpoch).toBe(2);

    const railSummary = (currentStep: string) => ({
      agentId: "a1",
      laneKey,
      working: true,
      waiting: false,
      turnFailed: false,
      unread: 0,
      currentStep,
    });

    // Delayed batches from epoch 0 (gen A) and epoch 1 (pre-second-reset) are dropped.
    fakeWorker.onmessage?.({
      data: { type: "patch", batch: { seq: 1, authorityEpoch: 0, clientEpoch: 0, hasMore: false, chats: [], rail: [railSummary("Stale A")] } },
    } as MessageEvent);
    fakeWorker.onmessage?.({
      data: { type: "patch", batch: { seq: 2, authorityEpoch: 1, clientEpoch: 1, hasMore: false, chats: [], rail: [railSummary("Stale reset 1")] } },
    } as MessageEvent);
    expect(client.getRailSummary(laneKey)).toBeUndefined();

    // Fresh batch at current epoch 2 is accepted.
    fakeWorker.onmessage?.({
      data: { type: "patch", batch: { seq: 3, authorityEpoch: 1, clientEpoch: 2, hasMore: false, chats: [], rail: [railSummary("Fresh B")] } },
    } as MessageEvent);
    expect(client.getRailSummary(laneKey)?.currentStep).toBe("Fresh B");

    client.dispose();
  });
});
