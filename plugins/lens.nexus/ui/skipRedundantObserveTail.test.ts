// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { PluginContext } from "./plugin-api";
import { NexusUi, type NexusSessionLaneAuthority } from "./runtime";

const GATEWAY = "http://127.0.0.1:4100";
const AUTHORITY: NexusSessionLaneAuthority = {
  agentId: "a_planner",
  sessionId: "s_planner",
};

describe("skip redundant observe_tail during healthy live streaming", () => {
  const instances: NexusUi[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    instances.splice(0).forEach((ui) => ui.dispose());
    vi.useRealTimers();
  });

  function setupHarness() {
    const listeners = new Map<string, (payload: unknown) => void>();
    const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}): Promise<unknown> => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: GATEWAY,
          recordingMode: "gateway",
          localOperatorName: "Supervisor",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [{ name: "planner", ...AUTHORITY, agent: "claude", presence: "online" }],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "queue_snapshot") return { sessionId: args.sessionId, commands: [] };
      if (verb === "observe_tail") {
        return {
          events: [],
          turnActive: true,
          activityLive: true,
          live: true,
          tailRevision: "rev-1",
          submissions: { dismissed: [], open: 0 },
        };
      }
      if (verb === "session_transcript") {
        return {
          events: [],
          head: { root_id: "root-1", revision: 1 },
          cursors: {},
          has_before: false,
          has_after: false,
          recording_warning: null,
        };
      }
      return {};
    });
    const ctx = {
      backend: { invoke },
      fail: vi.fn(),
      events: {
        on: (stream: string, listener: (payload: unknown) => void) => {
          listeners.set(stream, listener);
          return () => {
            listeners.delete(stream);
          };
        },
      },
      storage: { get: (_k: string, fallback: unknown) => fallback, set: async () => {} },
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    instances.push(ui);
    const emit = (payload: unknown) => listeners.get("session-stream")?.(payload);
    const callsOf = (verb: string) => invoke.mock.calls.filter(([v]) => v === verb).length;
    return { ui, emit, callsOf };
  }

  it("keeps session_transcript active while skipping redundant observe_tail on healthy live pushes, and resumes observe_tail on cursor_reset or stream_error", async () => {
    const { ui, emit, callsOf } = setupHarness();
    await ui.store.refresh();
    const release = ui.retainSessionObserver("planner", AUTHORITY.sessionId, AUTHORITY);
    await ui.bootstrapSession("planner", AUTHORITY.sessionId, true, AUTHORITY);
    expect(callsOf("session_transcript")).toBe(1);
    expect(callsOf("observe_tail")).toBe(1);

    const base = {
      session: "planner",
      gateway: GATEWAY,
      agentId: AUTHORITY.agentId,
      runtimeSessionId: AUTHORITY.sessionId,
    };

    // Ordered live mutation marks the lane as actively receiving live events.
    emit({
      ...base,
      op: "upsert",
      sourceSeq: "b1:10",
      row: { id: "r1", role: "agent", text: "Hello", when: 1000 },
    });
    await vi.advanceTimersByTimeAsync(20);

    // Durable transcript_updated push runs session_transcript for PACT integrity
    // but skips the redundant observe_tail RPC.
    emit({ ...base, op: "transcript_updated", latestSeq: 10 });
    await vi.advanceTimersByTimeAsync(50);
    expect(callsOf("session_transcript")).toBe(2);
    expect(callsOf("observe_tail")).toBe(1);

    // cursor_reset forces a full observe_tail + session_transcript recovery.
    emit({ ...base, op: "cursor_reset" });
    await vi.advanceTimersByTimeAsync(50);
    expect(callsOf("session_transcript")).toBe(3);
    expect(callsOf("observe_tail")).toBe(2);

    // After re-receiving live events, stream_error disables skipping until healthy again.
    emit({
      ...base,
      op: "upsert",
      sourceSeq: "b1:11",
      row: { id: "r1", role: "agent", text: "Hello world", when: 1100 },
    });
    await vi.advanceTimersByTimeAsync(20);
    emit({ ...base, op: "stream_error", active: true, closeCode: 1006, closeReason: "drop", count: 1 });
    await vi.advanceTimersByTimeAsync(20);
    emit({ ...base, op: "transcript_updated", latestSeq: 11 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(callsOf("session_transcript")).toBe(4);
    expect(callsOf("observe_tail")).toBe(3);

    release();
  });

  it("never skips observe_tail after a mixed batch of cursor_reset, ordered upsert, and positive transcript_updated, or across seq drift", async () => {
    const { ui, emit, callsOf } = setupHarness();
    await ui.store.refresh();
    const release = ui.retainSessionObserver("planner", AUTHORITY.sessionId, AUTHORITY);
    await ui.bootstrapSession("planner", AUTHORITY.sessionId, true, AUTHORITY);
    expect(callsOf("observe_tail")).toBe(1);

    const base = {
      session: "planner",
      gateway: GATEWAY,
      agentId: AUTHORITY.agentId,
      runtimeSessionId: AUTHORITY.sessionId,
    };

    // Unsequenced live upsert does NOT count as ordered live evidence.
    emit({
      ...base,
      op: "upsert",
      row: { id: "r0", role: "agent", text: "Unsequenced", when: 900 },
    });
    await vi.advanceTimersByTimeAsync(20);
    emit({ ...base, op: "transcript_updated", latestSeq: 5 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(callsOf("observe_tail")).toBe(2);

    // Mixed batch: cursor_reset + ordered upsert + positive transcript_updated MUST run observe_tail.
    emit({ ...base, op: "cursor_reset" });
    emit({
      ...base,
      op: "upsert",
      sourceSeq: "b1:10",
      row: { id: "r1", role: "agent", text: "After reset", when: 1000 },
    });
    emit({ ...base, op: "transcript_updated", latestSeq: 10 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(callsOf("observe_tail")).toBe(3);

    // Seed ordered evidence after recovery, then emit seq drift followed by another row + push.
    emit({
      ...base,
      op: "upsert",
      sourceSeq: "b1:11",
      row: { id: "r2", role: "agent", text: "Healthy", when: 1100 },
    });
    await vi.advanceTimersByTimeAsync(20);
    emit({ ...base, op: "transcript_updated", latestSeq: 11 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(callsOf("observe_tail")).toBe(3);

    emit({
      ...base,
      op: "upsert",
      sourceSeq: "b2:1",
      row: { id: "r3", role: "agent", text: "Boot drift", when: 1200 },
    });
    emit({
      ...base,
      op: "upsert",
      sourceSeq: "b2:2",
      row: { id: "r4", role: "agent", text: "Following row", when: 1300 },
    });
    emit({ ...base, op: "transcript_updated", latestSeq: 12 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(callsOf("observe_tail")).toBe(4);

    release();
  });

  it("does not clear a newer cursor_reset when an older in-flight observe_tail resolves while session_transcript is held open", async () => {
    const listeners = new Map<string, (payload: unknown) => void>();
    let transcriptCalls = 0;
    let observeCalls = 0;
    let resolveHeldTranscript!: (value: unknown) => void;
    let resolvePreResetTail!: (value: unknown) => void;
    const heldTranscript = new Promise<unknown>((resolve) => {
      resolveHeldTranscript = resolve;
    });
    const preResetTail = new Promise<unknown>((resolve) => {
      resolvePreResetTail = resolve;
    });
    const emptyPage = {
      events: [],
      head: { root_id: "root-1", revision: 1 },
      cursors: {},
      has_before: false,
      has_after: false,
      recording_warning: null,
    };
    const okTail = {
      events: [],
      turnActive: true,
      activityLive: true,
      live: true,
      tailRevision: "rev-1",
      submissions: { dismissed: [], open: 0 },
    };

    const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}): Promise<unknown> => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: GATEWAY,
          recordingMode: "gateway",
          localOperatorName: "Supervisor",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [{ name: "planner", ...AUTHORITY, agent: "claude", presence: "online" }],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "queue_snapshot") return { sessionId: args.sessionId, commands: [] };
      if (verb === "observe_tail") {
        observeCalls += 1;
        if (observeCalls === 2) return preResetTail;
        return okTail;
      }
      if (verb === "session_transcript") {
        transcriptCalls += 1;
        if (transcriptCalls === 2) return heldTranscript;
        return emptyPage;
      }
      return {};
    });

    const ctx = {
      backend: { invoke },
      fail: vi.fn(),
      events: {
        on: (stream: string, listener: (payload: unknown) => void) => {
          listeners.set(stream, listener);
          return () => listeners.delete(stream);
        },
      },
      storage: { get: (_k: string, fallback: unknown) => fallback, set: async () => {} },
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    instances.push(ui);
    const emit = (payload: unknown) => listeners.get("session-stream")?.(payload);

    await ui.store.refresh();
    const release = ui.retainSessionObserver("planner", AUTHORITY.sessionId, AUTHORITY);
    await ui.bootstrapSession("planner", AUTHORITY.sessionId, true, AUTHORITY);
    expect(observeCalls).toBe(1);
    expect(transcriptCalls).toBe(1);

    const base = {
      session: "planner",
      gateway: GATEWAY,
      agentId: AUTHORITY.agentId,
      runtimeSessionId: AUTHORITY.sessionId,
    };

    // Start a real recovery read whose session_transcript stays open.
    emit({ ...base, op: "transcript_updated", latestSeq: 20 });
    await vi.advanceTimersByTimeAsync(20);
    expect(transcriptCalls).toBe(2);
    expect(observeCalls).toBe(2);

    // While transcript #2 is held open, a newer cursor_reset arrives.
    emit({ ...base, op: "cursor_reset" });
    await vi.advanceTimersByTimeAsync(20);

    // The pre-reset observe_tail #2 resolves NOW — must NOT clear the newer cursor_reset.
    resolvePreResetTail(okTail);
    await Promise.resolve();
    await Promise.resolve();

    // Emit an ordered live row and positive transcript_updated before releasing transcript #2.
    emit({
      ...base,
      op: "upsert",
      sourceSeq: "b1:21",
      row: { id: "r21", role: "agent", text: "After reset", when: 2100 },
    });
    emit({ ...base, op: "transcript_updated", latestSeq: 21 });
    await vi.advanceTimersByTimeAsync(20);

    // Now release the held transcript #2; the queued recovery read MUST still call observe_tail #3.
    resolveHeldTranscript(emptyPage);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(transcriptCalls).toBe(3);
    expect(observeCalls).toBe(3);

    release();
  });
});
