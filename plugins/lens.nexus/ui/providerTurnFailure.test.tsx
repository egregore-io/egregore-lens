// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import { ProviderTurnErrorStrip } from "./components/ProviderTurnErrorStrip";

const LANE = "lane:s_drafter";

describe("Mid-stream and exhausted provider errors surface failed turn with Retry (never silent stop)", () => {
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

    // Next turn starting clears the failure banner automatically
    store.apply({ session: LANE, runtimeSessionId: "s_drafter", op: "turn_active", turnActive: true });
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
        onRetry={onRetry}
        onDismiss={onDismiss}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("openai connection error");
    expect(alert.textContent).toContain("queued to re-deliver automatically on recovery");

    fireEvent.click(screen.getByRole("button", { name: "Retry failed turn" }));
    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Dismiss turn failure" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
