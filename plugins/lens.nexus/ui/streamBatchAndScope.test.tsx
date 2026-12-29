// @vitest-environment jsdom
import { renderHook, act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { PluginContext } from "./plugin-api";
import {
  useChatFilesFact,
  useChatInboxFact,
  useAgentWaitingFact,
  useChatTimelineFact,
  useCurrentStepFact,
} from "./agentSessionSelectors";
import { NexusUi, type NexusSessionLaneAuthority } from "./runtime";
import { makeConversation } from "./components/Conversation";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

describe("narrow sessionStream subscriptions", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  function makeMockUi() {
    const globalSub = vi.fn(() => () => {});
    const laneSub = vi.fn((_lane: string, _fn: () => void) => () => {});
    const snap = {
      revision: 1,
      rows: new Map(),
      rowRevisions: new Map(),
      settledRowRevisions: new Map(),
      openRowIds: new Set<string>(),
      queueCommands: new Map(),
      deliveryEvents: new Map(),
      turnActive: false,
      followingHistory: false,
      streamError: null,
      compaction: { active: null, lastCompleted: null, lastFailed: null },
    };
    const empty: never[] = [];
    const inboxSnap = { items: [], unreadCount: 0 };
    const storeSnap = {
      status: null,
      members: [],
      runtimes: [],
      gatewayOffline: false,
      bridgeOpenQuestions: {},
    };
    const ui = {
      sessionStream: {
        subscribe: globalSub,
        subscribeLane: laneSub,
        getSnapshot: () => snap,
        getArtifactRevision: () => 0,
        getInboxRevision: () => 0,
        getTimelineRevision: () => 0,
      },
      inbox: {
        subscribe: () => () => {},
        get: () => empty,
        getSnapshot: () => inboxSnap,
      },
      hookRequests: {
        subscribe: () => () => {},
        forLane: () => empty,
        listFor: () => empty,
        getForTarget: () => empty,
        getPending: () => empty,
      },
      store: {
        subscribe: () => () => {},
        getSnapshot: () => storeSnap,
      },
    } as unknown as NexusUi;
    return { ui, globalSub, laneSub };
  }

  it("subscribes all five chat/agent selectors to subscribeLane instead of global subscribe", () => {
    const { ui, globalSub, laneSub } = makeMockUi();
    const laneKey = "gw|agent-a|session-1";
    const target = { laneKey, agentId: "agent-a", sessionId: "session-1", gateway: "http://127.0.0.1:7777" };

    act(() => {
      renderHook(() => useChatFilesFact(ui, laneKey, false));
      renderHook(() => useChatInboxFact(ui, target));
      renderHook(() => useAgentWaitingFact(ui, target));
      renderHook(() => useChatTimelineFact(ui, laneKey));
      renderHook(() => useCurrentStepFact(ui, laneKey));
    });

    expect(globalSub).not.toHaveBeenCalled();
    expect(laneSub).toHaveBeenCalledTimes(5);
    for (const call of laneSub.mock.calls) {
      expect(call[0]).toBe(laneKey);
    }
  });

  it("classifies real ingress mutations without laneKey using the canonical bound lane key and preview ID", () => {
    const gateway = "http://127.0.0.1:7777";
    const agentId = "agent-a";
    const sessionId = "session-1";
    const canonicalKey = JSON.stringify([gateway, agentId, sessionId]);
    const rows = new Map<string, { id: string; role: string; text: string }>([
      ["r1", { id: "r1", role: "agent", text: "Hello" }],
    ]);
    const fakeThis = {
      bindIncomingSessionMutation: (m: Record<string, unknown>) =>
        m.gateway === gateway && m.agentId === agentId && m.runtimeSessionId === sessionId
          ? { ...m, laneKey: canonicalKey }
          : null,
      liveTextPreviews: {
        get: (key: string) =>
          key === canonicalKey ? { id: "prev-1", text: "Hi" } : null,
      },
      sessionStream: {
        getSnapshot: (key: string) => ({
          rows: key === canonicalKey ? rows : new Map(),
        }),
      },
    };
    const classify = (
      NexusUi.prototype as unknown as {
        isFlowingTextMutation: (this: typeof fakeThis, m: Record<string, unknown>) => boolean;
      }
    ).isFlowingTextMutation;
    const base = { session: "alpha", gateway, agentId, runtimeSessionId: sessionId };

    // Continuing delta for the same active preview ID coalesces at 80 ms.
    expect(
      classify.call(fakeThis, { ...base, op: "text_preview", preview: { id: "prev-1", offset: 2, delta: " there" } }),
    ).toBe(true);
    // First word of a new preview ID (or offset 0) flushes immediately at 16 ms.
    expect(
      classify.call(fakeThis, { ...base, op: "text_preview", preview: { id: "prev-2", offset: 0, delta: "Next" } }),
    ).toBe(false);
    expect(
      classify.call(fakeThis, { ...base, op: "text_preview", preview: { id: "prev-2", offset: 4, delta: " word" } }),
    ).toBe(false);
    // Continuing append/upsert on the bound canonical lane coalesces; settled/user flush immediately.
    expect(classify.call(fakeThis, { ...base, op: "append_text", rowId: "r1", delta: " world" })).toBe(true);
    expect(
      classify.call(fakeThis, { ...base, op: "upsert", row: { id: "r1", role: "agent", text: "Hello world" } }),
    ).toBe(true);
    expect(
      classify.call(fakeThis, { ...base, op: "upsert", row: { id: "r1", role: "agent", text: "Hello world", settled: true } }),
    ).toBe(false);
    expect(
      classify.call(fakeThis, { ...base, op: "upsert", row: { id: "u1", role: "user", text: "Mine" } }),
    ).toBe(false);
  });
});

describe("real ingress batching timers and synchronous clearKeptSessions invalidation", () => {
  const GATEWAY = "http://127.0.0.1:4199";
  const AUTHORITY: NexusSessionLaneAuthority = {
    agentId: "a_planner",
    sessionId: "s_planner",
  };
  const instances: NexusUi[] = [];

  afterEach(() => {
    cleanup();
    instances.splice(0).forEach((ui) => ui.dispose());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function setupRealUi(options: {
    statusImpl?: () => Record<string, unknown>;
    transcriptImpl?: () => Record<string, unknown>;
  } = {}) {
    vi.useFakeTimers();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const listeners = new Map<string, (payload: unknown) => void>();
    const defaultStatus = {
      configured: true,
      connected: true,
      writeAuthenticated: true,
      gatewayUrl: GATEWAY,
      recordingMode: "gateway",
      sourceGeneration: "gen-1",
      localOperatorName: "ViewerA",
      localOperatorProject: "egregore",
    };
    const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}): Promise<unknown> => {
      if (verb === "status") return options.statusImpl ? options.statusImpl() : defaultStatus;
      if (verb === "members") {
        return {
          members: [{ name: "planner", ...AUTHORITY, agent: "claude", presence: "online" }],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "queue_snapshot") return { sessionId: args.sessionId, commands: [] };
      if (verb === "observe_tail") {
        return { events: [], turnActive: false, activityLive: true, live: true };
      }
      if (verb === "session_transcript") {
        return options.transcriptImpl
          ? options.transcriptImpl()
          : {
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
    return { ui, emit };
  }

  it("schedules real ingress payloads at 16ms for first word, 80ms for flowing text, and preempts back to 16ms on urgent events", async () => {
    const { ui, emit } = setupRealUi();
    await ui.store.refresh();
    const release = ui.retainSessionObserver("planner", AUTHORITY.sessionId, AUTHORITY);
    const key = ui.sessionLaneKey("planner", AUTHORITY);
    const unsubPreview = ui.liveTextPreviews.subscribe(key, () => {});
    const base = {
      session: "planner",
      gateway: GATEWAY,
      agentId: AUTHORITY.agentId,
      runtimeSessionId: AUTHORITY.sessionId,
    };

    // 1. First word of preview (no laneKey) flushes at 16 ms.
    emit({ ...base, op: "text_preview", preview: { id: "p1", offset: 0, delta: "Hi" } });
    await vi.advanceTimersByTimeAsync(15);
    expect(ui.liveTextPreviews.get(key)).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(ui.liveTextPreviews.get(key)?.text).toBe("Hi");

    // 2. Continuing delta for the same preview ID coalesces at 80 ms.
    emit({ ...base, op: "text_preview", preview: { id: "p1", offset: 2, delta: " there" } });
    await vi.advanceTimersByTimeAsync(16);
    expect(ui.liveTextPreviews.get(key)?.text).toBe("Hi");
    await vi.advanceTimersByTimeAsync(63);
    expect(ui.liveTextPreviews.get(key)?.text).toBe("Hi");
    await vi.advanceTimersByTimeAsync(1);
    expect(ui.liveTextPreviews.get(key)?.text).toBe("Hi there");

    // 3. New preview ID flushes immediately at 16 ms (not coalesced behind old preview).
    emit({ ...base, op: "text_preview", preview: { id: "p2", offset: 0, delta: "Next" } });
    await vi.advanceTimersByTimeAsync(16);
    expect(ui.liveTextPreviews.get(key)?.text).toBe("Next");

    // 4. Seed an existing agent row and confirm continued append/upsert coalesce at 80 ms.
    emit({
      ...base,
      op: "upsert",
      row: { id: "r1", role: "agent", text: "Hello", when: 1000 },
    });
    await vi.advanceTimersByTimeAsync(16);
    expect(ui.sessionStream.getSnapshot(key).rows.get("r1")?.text).toBe("Hello");

    emit({ ...base, op: "append_text", rowId: "r1", delta: " world" });
    await vi.advanceTimersByTimeAsync(16);
    expect(ui.sessionStream.getSnapshot(key).rows.get("r1")?.text).toBe("Hello");
    await vi.advanceTimersByTimeAsync(64);
    expect(ui.sessionStream.getSnapshot(key).rows.get("r1")?.text).toBe("Hello world");

    emit({
      ...base,
      op: "upsert",
      row: { id: "r1", role: "agent", text: "Hello world!", when: 1000 },
    });
    await vi.advanceTimersByTimeAsync(16);
    expect(ui.sessionStream.getSnapshot(key).rows.get("r1")?.text).toBe("Hello world");
    await vi.advanceTimersByTimeAsync(64);
    expect(ui.sessionStream.getSnapshot(key).rows.get("r1")?.text).toBe("Hello world!");

    // 5. Urgent settled mutation preempts a pending 80 ms flowing timer back to 16 ms.
    emit({ ...base, op: "append_text", rowId: "r1", delta: " more" });
    await vi.advanceTimersByTimeAsync(10);
    expect(ui.sessionStream.getSnapshot(key).rows.get("r1")?.text).toBe("Hello world!");
    emit({
      ...base,
      op: "upsert",
      row: { id: "r1", role: "agent", text: "Hello world! done", when: 1000, settled: true },
    });
    await vi.advanceTimersByTimeAsync(16);
    expect(ui.sessionStream.getSnapshot(key).rows.get("r1")?.text).toBe("Hello world! done");
    expect(ui.sessionStream.getSnapshot(key).rows.get("r1")?.settled).toBe(true);

    unsubPreview();
    release();
  });

  it("drops stale deferred rows synchronously on same-lane clearKeptSessions with no replacement rows", async () => {
    let operator = "ViewerA";
    let generation = "gen-1";
    const { ui } = setupRealUi({
      statusImpl: () => ({
        configured: true,
        connected: true,
        writeAuthenticated: true,
        gatewayUrl: GATEWAY,
        recordingMode: "gateway",
        sourceGeneration: generation,
        localOperatorName: operator,
        localOperatorProject: "egregore",
      }),
    });
    await ui.store.refresh();
    const key = ui.sessionLaneKey("planner", AUTHORITY);
    ui.sessionStream.apply({
      session: "planner",
      laneKey: key,
      op: "upsert",
      row: {
        id: "viewer-a-secret",
        role: "agent",
        text: "Secret viewer A row",
        when: 1000,
      },
    });

    const Conversation = makeConversation(ui);
    render(
      <Conversation
        params={{ mode: "session", target: "planner", ...AUTHORITY }}
        active
        close={() => {}}
        updateParams={() => {}}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30);
    });
    expect(document.body.textContent ?? "").toContain("Secret viewer A row");

    // Viewer proof changes on the same mounted lane with no replacement rows.
    operator = "ViewerB";
    generation = "gen-2";
    await act(async () => {
      await ui.store.refresh();
    });

    // Must be cleared immediately (without waiting for deferred work) AND stay cleared after.
    expect(ui.keptSessionsClearVersion()).toBeGreaterThan(0);
    expect(document.body.textContent ?? "").not.toContain("Secret viewer A row");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(document.body.textContent ?? "").not.toContain("Secret viewer A row");
  });
});
