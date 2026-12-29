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
});
