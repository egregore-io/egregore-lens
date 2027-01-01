// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import { ProviderTurnErrorStrip } from "./components/ProviderTurnErrorStrip";

const LANE = "lane:s_drafter";

describe("Mid-stream and exhausted provider errors surface failed turn with Retry (never silent stop)", () => {
  it("explains a size refusal even without a client message ID and does not offer a blind resend", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: LANE, runtimeSessionId: "s_drafter", op: "delivery_status",
      delivery: {
        kind: "proxy_error", stage: "failed", tier: "proxy", state: "failed",
        status: 413, errorKind: "request_too_large", retriesExhausted: true,
        sessionId: "s_drafter", reason: "provider upstream error (413)", ts: 2000,
      },
    });
    const view = render(<ProviderTurnErrorStrip failure={store.getSnapshot(LANE).providerTurnFailure}
      input={null} onRetry={vi.fn()} onDismiss={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toContain("too large (413)");
    expect(screen.getByRole("button", { name: "Retry failed turn" }).hasAttribute("disabled")).toBe(true);
    view.unmount();
    store.dispose();
  });

  it("explains an older proxy refusal without guessing its cause", () => {
    const store = new NexusSessionStreamStore();
    store.apply({ session: LANE, runtimeSessionId: "s_drafter", op: "turn_failure",
      turnError: '{"error":{"code":"proxy_protocol_invalid"}}' });
    expect(store.getSnapshot(LANE).turnFailure?.reason).toContain("The proxy rejected the request");
    store.dispose();
  });

  it("records providerTurnFailure on mid-stream drop even after PACT in_context, while keeping in_context delivery authority", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        kind: "pact_recorded",
        stage: "in_context",
        tier: "pact",
        state: "in_context",
        sessionId: "s_drafter",
        clientMessageId: "cmsg_drafter_1",
        ts: 1_000,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();

    // Upstream drops mid-stream AFTER user_input was already recorded in PACT (Sender's silent-stop case)
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        kind: "proxy_error",
        stage: "failed",
        tier: "proxy",
        state: "failed",
        sessionId: "s_drafter",
        clientMessageId: "cmsg_drafter_1",
        provider: "openai",
        errorKind: "network",
        midStream: true,
        reason: "openai connection error (mid-stream)",
        ts: 2_000,
      },
    });

    const snap = store.getSnapshot(LANE);
    // invariant preserved: PACT in_context is never overwritten in deliveryEvents
    expect(snap.deliveryEvents.get("cmsg_drafter_1")?.state).toBe("in_context");
    // visible turn failure banner MUST be recorded so Lens never silently stops
    expect(snap.providerTurnFailure).toEqual({
      reason: "openai connection error (mid-stream)",
      provider: "openai",
      errorKind: "network",
      midStream: true,
      retriesExhausted: false,
      requeued: false,
      clientMessageId: "cmsg_drafter_1",
      ts: 2_000,
    });

    // Generic turn_active does NOT clear a keyed failure; explicit recovery or user dismissal does
    store.apply({ session: LANE, runtimeSessionId: "s_drafter", op: "turn_active", turnActive: true });
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageId).toBe("cmsg_drafter_1");
    store.dismissProviderTurnFailure(LANE);
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();
    store.dispose();
  });

  it("renders ProviderTurnErrorStrip with exact failure reason, queued recovery note, and working Retry + Dismiss", async () => {
    const onRetry = vi.fn(async () => {});
    const onDismiss = vi.fn();

    render(
      <ProviderTurnErrorStrip
        failure={{
          reason: "openai connection error",
          provider: "openai",
          errorKind: "network",
          midStream: false,
          retriesExhausted: true,
          requeued: true,
          requeuedCommandId: "cmd_1",
          clientMessageId: "cmsg_drafter_2",
          ts: 3_000,
        }}
        input={{ attemptKey: "s_drafter:cmsg_drafter_2", timestamp: 2_000, content: "Original prompt" }}
        onRetry={onRetry}
        onDismiss={onDismiss}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("openai connection error");
    expect(alert.textContent).toContain("queued to re-deliver automatically on recovery");

    fireEvent.click(screen.getByRole("button", { name: "Retry failed turn" }));
    expect(onRetry).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog").textContent).toContain("Original prompt");
    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Dismiss turn failure" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("ignores retryable 429 and local contention events that do not end the turn (live session fixture)", () => {
    const store = new NexusSessionStreamStore();

    // Exact live headed-session event fixture where the CLI retried and completed the turn
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        kind: "proxy_error",
        stage: "failed",
        tier: "proxy",
        state: "failed",
        sessionId: "s_drafter",
        harness: "claude",
        provider: "anthropic",
        status: 429,
        errorKind: "rate_limit",
        retryAfterMs: 1_000,
        retryCount: 0,
        waitMs: 30_000,
        midStream: false,
        retriesExhausted: false,
        reason: "anthropic rate limited (429); retry in 1s",
        ts: 5_000,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();

    // Local slot contention event must also never raise the failed-turn banner
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        kind: "rate_limit_wait",
        tier: "proxy",
        state: "waiting",
        sessionId: "s_drafter",
        harness: "claude",
        provider: "anthropic",
        errorKind: "local_contention",
        localContention: true,
        retryAfterMs: 1_000,
        retryCount: 0,
        waitMs: 30_000,
        reason: "local account concurrency slot busy; retry in 1s",
        ts: 5_500,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();
    store.dispose();
  });

  it("clears providerTurnFailure automatically on any later assistant progress", () => {
    const store = new NexusSessionStreamStore();
    const recordExhaustedError = (ts: number) => {
      store.apply({
        session: LANE,
        runtimeSessionId: "s_drafter",
        op: "delivery_status",
        delivery: {
          kind: "proxy_error",
          stage: "failed",
          tier: "proxy",
          state: "failed",
          sessionId: "s_drafter",
          provider: "openai",
          errorKind: "network",
          midStream: false,
          retriesExhausted: true,
          reason: "openai connection error",
          ts,
        },
      });
      expect(store.getSnapshot(LANE).providerTurnFailure).not.toBeNull();
    };

    // 1. Streaming text delta clears the failure banner
    recordExhaustedError(10_000);
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "append_text",
      rowId: "msg:assistant_1",
      delta: "Continuing answer",
    });
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();

    // 2. New assistant row upsert clears the failure banner
    recordExhaustedError(11_000);
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "upsert",
      row: {
        id: "msg:assistant_2",
        role: "assistant",
        text: "Recovered reply",
        when: 11_500,
        settled: true,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();

    // 3. Tool args delta clears the failure banner
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "upsert",
      row: {
        id: "tool:call_1",
        role: "assistant",
        text: "",
        when: 11_600,
        tool: { id: "call_1", name: "read_file", args: "", result: "", status: "running" },
      },
    });
    recordExhaustedError(12_000);
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "append_tool_args",
      rowId: "tool:call_1",
      delta: '{"path":"a.ts"}',
    });
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();

    // 4. Settling an open assistant row clears the failure banner
    recordExhaustedError(13_000);
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "settle",
      rowId: "tool:call_1",
    });
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();

    store.dispose();
  });

  it("retires the warning after a later exchange answers in sequence even with reversed timestamps", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession(LANE, "s_drafter");
    const apply = (deliveredSeq: number, deliveryEpoch: string, failed = false) => store.apply({
      session: LANE, runtimeSessionId: "s_drafter", op: "delivery_status",
      delivery: {
        sessionId: "s_drafter", deliveredSeq, deliveryEpoch,
        ...(failed
          ? { kind: "proxy_error" as const, stage: "failed" as const, midStream: true,
              clientMessageIds: ["first"], exchangeId: "original", ts: 5000 }
          : { stage: "answered" as const, clientMessageIds: ["second"], exchangeId: "next", ts: 1000 }),
      },
    });
    apply(10, "stream", true);
    apply(9, "stream");
    apply(11, "other");
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageId).toBe("first");
    apply(12, "stream");
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();
    apply(10, "stream", true);
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();
    store.dispose();
  });

  it("keeps a warning on unrelated admission and clears it on matching recovery regardless of timestamps", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession(LANE, "s_drafter");

    // Failure recorded for cm_A at seq 10, ts 5000.
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        kind: "proxy_error",
        stage: "failed",
        tier: "proxy",
        state: "failed",
        sessionId: "s_drafter",
        clientMessageId: "cm_A",
        exchangeId: "ex_A",
        deliveryEpoch: "ep_1",
        deliveredSeq: 10,
        provider: "openai",
        errorKind: "network",
        midStream: true,
        reason: "openai connection error (mid-stream)",
        ts: 5_000,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageId).toBe("cm_A");

    // Unrelated message cm_B with newer ts (9000) and higher seq (11) must NOT clear failure A.
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        stage: "in_request",
        sessionId: "s_drafter",
        clientMessageIds: ["cm_B"],
        exchangeId: "ex_B",
        deliveryEpoch: "ep_1",
        deliveredSeq: 11,
        confirmed: true,
        confirmedBy: "proxy",
        ts: 9_000,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageId).toBe("cm_A");

    // Same message cm_A recovering at higher seq (12) with REVERSED ts (1000 < 5000) clears failure A.
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        stage: "answered",
        sessionId: "s_drafter",
        clientMessageIds: ["cm_A"],
        exchangeId: "ex_A",
        deliveryEpoch: "ep_1",
        deliveredSeq: 12,
        ts: 1_000,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();

    // Repeat with EQUAL ts (5000 === 5000): failure for cm_C at seq 20 clears on cm_C at seq 21 with equal ts.
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        kind: "proxy_error",
        stage: "failed",
        tier: "proxy",
        state: "failed",
        sessionId: "s_drafter",
        clientMessageId: "cm_C",
        deliveryEpoch: "ep_1",
        deliveredSeq: 20,
        provider: "openai",
        errorKind: "network",
        retriesExhausted: true,
        reason: "openai upstream error",
        ts: 5_000,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageId).toBe("cm_C");

    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        stage: "recorded",
        kind: "pact_recorded",
        sessionId: "s_drafter",
        clientMessageIds: ["cm_C"],
        deliveryEpoch: "ep_1",
        deliveredSeq: 21,
        ts: 5_000,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();

    store.dispose();
  });

  it("gives explicit IDs precedence over shared exchange when clearing providerTurnFailure and retains full multi-ID failed sets", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession(LANE, "s_drafter");

    // Shared exchange ex_X carries both cm_A and cm_B.
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        stage: "in_request",
        sessionId: "s_drafter",
        clientMessageIds: ["cm_A", "cm_B"],
        exchangeId: "ex_X",
        deliveryEpoch: "ep_1",
        deliveredSeq: 10,
        confirmed: true,
        confirmedBy: "proxy",
        ts: 1_000,
      },
    });

    // Provider failure explicitly names cm_A on ex_X.
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        kind: "proxy_error",
        stage: "failed",
        tier: "proxy",
        state: "failed",
        sessionId: "s_drafter",
        clientMessageIds: ["cm_A"],
        exchangeId: "ex_X",
        deliveryEpoch: "ep_1",
        deliveredSeq: 11,
        provider: "openai",
        errorKind: "network",
        midStream: true,
        reason: "openai connection error (mid-stream)",
        ts: 2_000,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageId).toBe("cm_A");

    // Explicit answered for cm_B on the SAME exchange ex_X must NOT clear cm_A's failure.
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        stage: "answered",
        sessionId: "s_drafter",
        clientMessageIds: ["cm_B"],
        exchangeId: "ex_X",
        deliveryEpoch: "ep_1",
        deliveredSeq: 12,
        ts: 3_000,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageId).toBe("cm_A");

    // Exchange-only answered (no explicit IDs) on ex_X falls back to the bound exchange and clears cm_A.
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        stage: "answered",
        sessionId: "s_drafter",
        exchangeId: "ex_X",
        deliveryEpoch: "ep_1",
        deliveredSeq: 13,
        ts: 4_000,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();

    // Multi-ID failure retains all failed IDs; recovering only cm_B keeps cm_A failed until cm_A also recovers.
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        kind: "proxy_error",
        stage: "failed",
        tier: "proxy",
        state: "failed",
        sessionId: "s_drafter",
        clientMessageIds: ["cm_A", "cm_B"],
        exchangeId: "ex_X",
        deliveryEpoch: "ep_1",
        deliveredSeq: 20,
        provider: "openai",
        errorKind: "network",
        retriesExhausted: true,
        reason: "openai upstream error",
        ts: 5_000,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageId).toBeUndefined();
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageIds).toEqual(["cm_A", "cm_B"]);

    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        stage: "answered",
        sessionId: "s_drafter",
        clientMessageIds: ["cm_B"],
        exchangeId: "ex_X",
        deliveryEpoch: "ep_1",
        deliveredSeq: 21,
        ts: 6_000,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageId).toBe("cm_A");
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageIds).toBeUndefined();

    // Intervening unrelated progress (append_text, turn_active, assistant upsert, tool args, settle) must NOT clear keyed failure cm_A.
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "append_text",
      rowId: "msg:assistant_B",
      delta: "Answer for B",
    });
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageId).toBe("cm_A");

    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "turn_active",
      turnActive: true,
    });
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageId).toBe("cm_A");

    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "upsert",
      row: {
        id: "msg:assistant_unrelated",
        role: "assistant",
        text: "Unrelated reply",
        when: 5_000,
        settled: true,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageId).toBe("cm_A");

    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "upsert",
      row: {
        id: "tool:call_B",
        role: "assistant",
        text: "",
        when: 6_000,
        tool: { id: "call_B", name: "read_file", args: "", result: "", status: "running" },
      },
    });
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "append_tool_args",
      rowId: "tool:call_B",
      delta: '{"path":"b.ts"}',
    });
    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "settle",
      rowId: "tool:call_B",
    });
    expect(store.getSnapshot(LANE).providerTurnFailure?.clientMessageId).toBe("cm_A");

    store.apply({
      session: LANE,
      runtimeSessionId: "s_drafter",
      op: "delivery_status",
      delivery: {
        stage: "answered",
        sessionId: "s_drafter",
        clientMessageIds: ["cm_A"],
        exchangeId: "ex_X",
        deliveryEpoch: "ep_1",
        deliveredSeq: 22,
        ts: 7_000,
      },
    });
    expect(store.getSnapshot(LANE).providerTurnFailure).toBeNull();

    store.dispose();
  });
});
