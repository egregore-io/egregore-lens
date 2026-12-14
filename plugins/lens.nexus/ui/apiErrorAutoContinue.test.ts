// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { parseInjectedSystemNotice } from "./injectedSystemNotice";
import { NexusUi } from "./runtime";

const GATEWAY = "http://127.0.0.1:4100";
const LANE = { agentId: "a_pa", sessionId: "s_pa" };
const instances: NexusUi[] = [];

afterEach(() => {
  instances.splice(0).forEach((ui) => ui.dispose());
  vi.useRealTimers();
  window.localStorage.clear();
});

function setup() {
  vi.useFakeTimers();
  const listeners = new Map<string, (payload: unknown) => void>();
  const promptsSent: Array<{ message: string; clientMessageId?: string; sessionId?: string }> = [];
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (verb === "status") {
      return {
        configured: true,
        connected: true,
        gatewayUrl: GATEWAY,
        recordingMode: "gateway",
      };
    }
    if (verb === "members") {
      return {
        members: [{ name: "PA", ...LANE, agent: "claude", presence: "online" }],
      };
    }
    if (verb === "threads") return { threads: [] };
    if (verb === "queue_snapshot") {
      return { sessionId: LANE.sessionId, commands: [], sourceGeneration: "gen-1" };
    }
    if (verb === "observe_tail") {
      return { events: [], turnActive: false, live: true, activityLive: true };
    }
    if (verb === "session_transcript") {
      return { events: [], head: null, cursors: {}, has_before: false, has_after: false };
    }
    if (verb === "native_submissions") return { sessionId: LANE.sessionId, matched: [] };
    if (verb === "submission_recovery") {
      return { sessionId: LANE.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
    }
    if (verb === "prompt") {
      const entry = {
        message: String(args?.message ?? ""),
        clientMessageId: typeof args?.clientMessageId === "string" ? args.clientMessageId : undefined,
        sessionId: typeof args?.sessionId === "string" ? args.sessionId : undefined,
      };
      promptsSent.push(entry);
      return {
        disposition: "accepted",
        sessionId: LANE.sessionId,
        clientMessageId: entry.clientMessageId,
      };
    }
    if (verb === "interrupt") {
      return { sessionId: LANE.sessionId, interrupted: true };
    }
    return {};
  });

  const ctx = {
    backend: { invoke },
    events: {
      on: (stream: string, listener: (payload: unknown) => void) => {
        listeners.set(stream, listener);
        return () => {
          listeners.delete(stream);
        };
      },
    },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  instances.push(ui);

  const emit = (payload: Record<string, unknown>) => {
    listeners.get("session-stream")?.({
      session: "PA",
      gateway: GATEWAY,
      agentId: LANE.agentId,
      runtimeSessionId: LANE.sessionId,
      ...payload,
    });
  };

  const flush = async (ms = 20) => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };

  const openSession = async () => {
    await ui.store.refresh();
    const unobserve = ui.retainSessionObserver("PA", LANE.sessionId, LANE);
    await ui.bootstrapSession("PA", LANE.sessionId, true, LANE);
    await flush();
    return unobserve;
  };

  return { ui, invoke, emit, flush, openSession, promptsSent };
}

describe("Lens Nexus plugin auto-continues turns that die on API/transport errors", () => {
  it("waits briefly after 'API Error: Connection lost mid-response' then sends one visible continue prompt", async () => {
    const { ui, emit, flush, openSession, promptsSent } = setup();
    const unobserve = await openSession();

    emit({ op: "turn_active", turnActive: true });
    emit({
      op: "upsert",
      sourceSeq: 10,
      row: {
        id: "msg-err-1",
        role: "agent",
        when: 10_000,
        text: "API Error: Connection lost mid-response",
      },
    });
    emit({ op: "turn_active", turnActive: false });
    await flush(500);

    // Must wait briefly before sending, not fire instantaneously.
    expect(promptsSent).toHaveLength(0);

    // Duplicate turn_active: false for the same dead turn must not schedule a second retry.
    emit({ op: "turn_active", turnActive: false });
    await flush(3_000);

    expect(promptsSent).toHaveLength(1);
    expect(promptsSent[0]!.message.toLowerCase()).toContain("continue");
    expect(promptsSent[0]!.sessionId).toBe(LANE.sessionId);

    // Visible in the chat conversation rows.
    const rows = ui.sessionConversationRows("PA", "me", { gatewayUrl: GATEWAY, ...LANE });
    expect(rows.some((row) => row.body.toLowerCase().includes("continue"))).toBe(true);

    unobserve();
  });

  it("does not continue a normally completed answer that starts with an API Error example", async () => {
    const { emit, flush, openSession, promptsSent } = setup();
    const unobserve = await openSession();
    emit({ op: "turn_active", turnActive: true });
    emit({
      op: "upsert",
      sourceSeq: 10,
      row: {
        id: "assistant-documentation-answer",
        role: "agent",
        when: 10_000,
        text: "API Error: Connection lost — this is the example error string you asked for.",
        turnEnded: true,
      },
    });
    emit({ op: "turn_active", turnActive: false, turnFailed: false });
    await flush(3_500);
    expect(promptsSent).toHaveLength(0);
    unobserve();
  });

  it("detects structured isApiErrorMessage flag even without 'API Error:' prefix", async () => {
    const { emit, flush, openSession, promptsSent } = setup();
    const unobserve = await openSession();

    emit({ op: "turn_active", turnActive: true });
    emit({
      op: "upsert",
      sourceSeq: 11,
      row: {
        id: "msg-flag-1",
        role: "agent",
        when: 11_000,
        text: "Upstream stream terminated unexpectedly",
        isApiErrorMessage: true,
      },
    });
    emit({ op: "turn_active", turnActive: false });
    await flush(3_500);

    expect(promptsSent).toHaveLength(1);
    expect(promptsSent[0]!.message.toLowerCase()).toContain("continue");

    unobserve();
  });

  it("detects authoritative turnFailed (RUN_ERROR) with no completion", async () => {
    const { emit, flush, openSession, promptsSent } = setup();
    const unobserve = await openSession();

    emit({ op: "turn_active", turnActive: true });
    emit({
      op: "upsert",
      sourceSeq: 12,
      row: {
        id: "msg-partial-1",
        role: "agent",
        when: 12_000,
        text: "Let me check that file first—",
      },
    });
    emit({
      op: "turn_active",
      turnActive: false,
      turnFailed: true,
      turnError: "Connection lost mid-response",
    });
    await flush(3_500);

    expect(promptsSent).toHaveLength(1);
    expect(promptsSent[0]!.message.toLowerCase()).toContain("continue");

    unobserve();
  });

  it("caps consecutive retries at 3 with backoff and surfaces a visible chat notice when exhausted", async () => {
    const { ui, emit, flush, openSession, promptsSent } = setup();
    const unobserve = await openSession();

    const failTurn = (n: number) => {
      emit({ op: "turn_active", turnActive: true });
      emit({
        op: "upsert",
        sourceSeq: 20 + n,
        row: {
          id: `msg-err-cap-${n}`,
          role: "agent",
          when: 20_000 + n * 1000,
          text: "API Error: Connection lost mid-response",
        },
      });
      emit({ op: "turn_active", turnActive: false });
    };

    // Attempt 1 (3s delay)
    failTurn(1);
    await flush(3_500);
    expect(promptsSent).toHaveLength(1);

    // Attempt 2 (6s backoff)
    failTurn(2);
    await flush(3_500);
    expect(promptsSent).toHaveLength(1);
    await flush(3_500);
    expect(promptsSent).toHaveLength(2);

    // Attempt 3 (12s backoff)
    failTurn(3);
    await flush(6_500);
    expect(promptsSent).toHaveLength(2);
    await flush(6_500);
    expect(promptsSent).toHaveLength(3);

    // 4th failure: capped — must NOT send a 4th continue, must show visible notice in chat.
    failTurn(4);
    await flush(30_000);
    expect(promptsSent).toHaveLength(3);

    const rows = ui.sessionConversationRows("PA", "me", { gatewayUrl: GATEWAY, ...LANE });
    expect(
      rows.some(
        (row) =>
          row.body.toLowerCase().includes("auto-continue") &&
          row.body.includes("3"),
      ),
    ).toBe(true);

    unobserve();
  });

  it("does NOT auto-continue on normal completion that merely quotes 'API Error:' in prose", async () => {
    const { emit, flush, openSession, promptsSent } = setup();
    const unobserve = await openSession();

    emit({ op: "turn_active", turnActive: true });
    emit({
      op: "upsert",
      sourceSeq: 30,
      row: {
        id: "msg-normal-1",
        role: "agent",
        when: 30_000,
        text: "I investigated the 'API Error: Connection lost mid-response' log and fixed the retry handler.",
        turnEnded: true,
      },
    });
    emit({ op: "turn_active", turnActive: false });
    await flush(10_000);

    expect(promptsSent).toHaveLength(0);
    unobserve();
  });

  it("does NOT auto-continue when the operator clicked Stop", async () => {
    const { ui, emit, flush, openSession, promptsSent } = setup();
    const unobserve = await openSession();

    emit({ op: "turn_active", turnActive: true });
    await ui.interruptSession("PA", "stop-1", { gatewayUrl: GATEWAY, ...LANE });
    emit({
      op: "upsert",
      sourceSeq: 31,
      row: {
        id: "msg-stopped-1",
        role: "agent",
        when: 31_000,
        text: "API Error: Connection lost mid-response",
      },
    });
    emit({ op: "turn_active", turnActive: false, turnFailed: true });
    await flush(10_000);

    expect(promptsSent).toHaveLength(0);
    unobserve();
  });

  it("cancels pending auto-continue if the operator sends a manual message during the wait", async () => {
    const { ui, emit, flush, openSession, promptsSent } = setup();
    const unobserve = await openSession();

    emit({ op: "turn_active", turnActive: true });
    emit({
      op: "upsert",
      sourceSeq: 32,
      row: {
        id: "msg-err-cancel-1",
        role: "agent",
        when: 32_000,
        text: "API Error: Connection lost mid-response",
      },
    });
    emit({ op: "turn_active", turnActive: false });
    await flush(1_000);

    await ui.send("session", "PA", "never mind, do B instead", {
      sessionAuthority: { gatewayUrl: GATEWAY, ...LANE },
    });
    await flush(10_000);

    expect(promptsSent).toHaveLength(1);
    expect(promptsSent[0]!.message).toBe("never mind, do B instead");
    unobserve();
  });

  it("does NOT auto-continue on fatal non-retryable auth/config errors", async () => {
    const { emit, flush, openSession, promptsSent } = setup();
    const unobserve = await openSession();

    emit({ op: "turn_active", turnActive: true });
    emit({
      op: "turn_active",
      turnActive: false,
      turnFailed: true,
      turnError: "401 Unauthorized: invalid_api_key",
    });
    await flush(10_000);

    expect(promptsSent).toHaveLength(0);
    unobserve();
  });

  it("cancels pending auto-continue when the runtime is disposed", async () => {
    const { ui, emit, flush, openSession, promptsSent } = setup();
    await openSession();

    emit({ op: "turn_active", turnActive: true });
    emit({
      op: "upsert",
      sourceSeq: 33,
      row: {
        id: "msg-err-dispose-1",
        role: "agent",
        when: 33_000,
        text: "API Error: Connection lost mid-response",
      },
    });
    emit({ op: "turn_active", turnActive: false });
    await flush(1_000);

    ui.dispose();
    await flush(10_000);

    expect(promptsSent).toHaveLength(0);
  });

  it("clears exhaustion notice and resets retries after a clean turn completion", async () => {
    const { ui, emit, flush, openSession, promptsSent } = setup();
    const unobserve = await openSession();

    const failTurn = (n: number) => {
      emit({ op: "turn_active", turnActive: true });
      emit({
        op: "upsert",
        sourceSeq: 50 + n,
        row: {
          id: `msg-reset-${n}`,
          role: "agent",
          when: 50_000 + n * 1000,
          text: "API Error: Connection lost mid-response",
        },
      });
      emit({ op: "turn_active", turnActive: false });
    };

    failTurn(1);
    await flush(3_500);
    failTurn(2);
    await flush(6_500);
    failTurn(3);
    await flush(12_500);
    failTurn(4);
    await flush(1_000);
    expect(promptsSent).toHaveLength(3);

    // Exhaustion notice classifies as a compact system notice (sender: auto-continue).
    const exhaustedRows = ui.sessionConversationRows("PA", "me", { gatewayUrl: GATEWAY, ...LANE });
    const noticeRow = exhaustedRows.find((r) => r.body.includes("[auto-continue]"));
    expect(noticeRow).toBeDefined();
    expect(noticeRow?.mine).toBe(true);
    expect(noticeRow?.clientMessageId).toBeUndefined();
    const parsedNotice = parseInjectedSystemNotice(noticeRow!.body);
    expect(parsedNotice?.sender).toBe("auto-continue");
    expect(parsedNotice?.kind).toBe("system");

    // Clean turn completion resets retries and clears notice.
    emit({ op: "turn_active", turnActive: true });
    emit({
      op: "upsert",
      sourceSeq: 60,
      row: {
        id: "msg-clean-1",
        role: "agent",
        when: 60_000,
        text: "Recovered and finished the task.",
        turnEnded: true,
      },
    });
    emit({ op: "turn_active", turnActive: false });
    await flush(500);

    const afterClean = ui.sessionConversationRows("PA", "me", { gatewayUrl: GATEWAY, ...LANE });
    expect(afterClean.some((r) => r.body.includes("[auto-continue]"))).toBe(false);

    // Next API error starts fresh at attempt 1 (3s delay).
    failTurn(5);
    await flush(3_500);
    expect(promptsSent).toHaveLength(4);

    // Per-agent toggle: ON by default, disabling suppresses retries and cancels pending backoff.
    expect(ui.isAutoContinueEnabled("PA")).toBe(true);
    ui.setAutoContinueEnabled("PA", false, ui.sessionLaneKey("PA", { gatewayUrl: GATEWAY, ...LANE }));
    expect(ui.isAutoContinueEnabled("PA")).toBe(false);
    expect(ui.isAutoContinueEnabled("OtherAgent")).toBe(true);

    failTurn(6);
    await flush(15_000);
    expect(promptsSent).toHaveLength(4);

    // Re-enabling restores auto-continue for subsequent API errors (attempt 2 uses 6s backoff).
    ui.setAutoContinueEnabled("PA", true);
    expect(ui.isAutoContinueEnabled("PA")).toBe(true);
    failTurn(7);
    await flush(6_500);
    expect(promptsSent).toHaveLength(5);

    unobserve();
  });
});
