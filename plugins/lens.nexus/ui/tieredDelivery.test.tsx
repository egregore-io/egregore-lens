// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from "vitest";
import { render } from "@testing-library/react";
import { SessionOutgoingRows } from "./sessionOutgoing";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import { buildNexusChatContract, toChatMessage, type NexusConversationRow } from "./chatContract";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChannelMessageTurn } from "./channelMessage";

const LANE = "gw::a_agy::s_agy";
const GATEWAY = "http://127.0.0.1:4100";

function makeCanonicalRow(overrides: Partial<NexusConversationRow> = {}): NexusConversationRow {
  return {
    key: "r_1",
    messageId: "m_1",
    author: "agent",
    authorKind: "agent",
    sessionId: "s_agy",
    mine: false,
    when: 1000,
    body: "ready",
    ...overrides,
  };
}

describe("tiered delivery confirmation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts at sending, transitions proxy -> sent, never downgrades proxy to hook, and settles to in_context on PACT", () => {
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    const stream = new NexusSessionStreamStore();
    outgoing.begin(LANE, {
      clientMessageId: "cmsg_1",
      gateway: GATEWAY,
      agentId: "a_agy",
      sessionId: "s_agy",
      text: "hello agent",
      canonical: [makeCanonicalRow()],
      isCurrent: () => true,
      retry: async () => {},
    });

    // T-1513: starts in `sending` in the aux bar ONLY, never as a transcript bubble
    let projected = outgoing.project(LANE, [makeCanonicalRow()], "Owner");
    expect(projected).toHaveLength(1);
    expect(outgoing.pendingAuxMessages(LANE)).toHaveLength(1);
    expect(outgoing.pendingAuxMessages(LANE)[0]?.clientMessageId).toBe("cmsg_1");

    // Tier 1 proxy input_seen -> sent (confirmedBy: proxy)
    stream.applyBatch([
      {
        session: LANE,
        op: "delivery_status",
        delivery: {
          kind: "input_seen",
          tier: "proxy",
          state: "sent",
          sessionId: "s_agy",
          clientMessageId: "cmsg_1",
          provider: "anthropic",
          ts: Date.now(),
        },
      },
    ]);
    outgoing.observe(stream);
    projected = outgoing.project(LANE, [makeCanonicalRow()], "Owner");
    expect(projected[1]?.outgoingStatus).toBe("sent");
    expect(projected[1]?.outgoingTier).toBe("proxy");

    // Tier 2 hook cannot downgrade Tier 1 proxy
    outgoing.confirmTier(LANE, "cmsg_1", "hook");
    projected = outgoing.project(LANE, [makeCanonicalRow()], "Owner");
    expect(projected[1]?.outgoingTier).toBe("proxy");

    // Tier 3 PACT recording -> in_context (final authority)
    outgoing.confirmRecorded(LANE, "cmsg_1", "hello agent");
    projected = outgoing.project(LANE, [makeCanonicalRow()], "Owner");
    expect(projected[1]?.outgoingStatus).toBe("in_context");
    expect(projected[1]?.outgoingTier).toBe("pact");

    // Late proxy error cannot overwrite PACT in_context
    const overwritten = outgoing.reportError(LANE, "cmsg_1", {
      reason: "anthropic rate limited (429)",
      tier: "proxy",
      status: 429,
      errorKind: "rate_limit",
    });
    expect(overwritten).toBe(false);
    projected = outgoing.project(LANE, [makeCanonicalRow()], "Owner");
    expect(projected[1]?.outgoingStatus).toBe("in_context");
  });

  it("D-84 (a): flips sent -> failed after 30s without PACT, and allows late PACT record to heal failed -> in_context", () => {
    vi.useFakeTimers();
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    outgoing.begin(LANE, {
      clientMessageId: "cmsg_timeout",
      gateway: GATEWAY,
      agentId: "a_agy",
      sessionId: "s_agy",
      text: "check status",
      canonical: [makeCanonicalRow()],
      isCurrent: () => true,
      retry: async () => {},
    });

    outgoing.confirmTier(LANE, "cmsg_timeout", "proxy");
    expect(outgoing.project(LANE, [makeCanonicalRow()], "Owner")[1]?.outgoingStatus).toBe("sent");

    vi.advanceTimersByTime(29_999);
    expect(outgoing.project(LANE, [makeCanonicalRow()], "Owner")[1]?.outgoingStatus).toBe("sent");

    vi.advanceTimersByTime(1);
    const failed = outgoing.project(LANE, [makeCanonicalRow()], "Owner")[1];
    expect(failed?.outgoingStatus).toBe("failed");
    expect(failed?.outgoingRetryable).toBe(true);
    expect(failed?.outgoingReason).toContain("30s");

    // Late PACT confirmation heals failed -> in_context
    outgoing.confirmRecorded(LANE, "cmsg_timeout", "check status");
    const healed = outgoing.project(LANE, [makeCanonicalRow()], "Owner")[1];
    expect(healed?.outgoingStatus).toBe("in_context");
    expect(healed?.outgoingTier).toBe("pact");
    expect(healed?.outgoingRetryable).toBe(false);
  });

  it("proxy_error transitions sent -> failed with retryAfterMs and Retry, healed by PACT on harness auto-retry", () => {
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    const stream = new NexusSessionStreamStore();
    outgoing.begin(LANE, {
      clientMessageId: "cmsg_429",
      gateway: GATEWAY,
      agentId: "a_agy",
      sessionId: "s_agy",
      text: "run build",
      canonical: [makeCanonicalRow()],
      isCurrent: () => true,
      retry: async () => {},
    });
    outgoing.confirmTier(LANE, "cmsg_429", "proxy");

    stream.applyBatch([
      {
        session: LANE,
        op: "delivery_status",
        delivery: {
          kind: "proxy_error",
          tier: "proxy",
          state: "failed",
          sessionId: "s_agy",
          clientMessageId: "cmsg_429",
          provider: "anthropic",
          status: 429,
          errorKind: "rate_limit",
          retryAfterMs: 15_000,
          reason: "anthropic rate limited (429); retry in 15s",
          ts: Date.now(),
        },
      },
    ]);
    outgoing.observe(stream);
    const failed = outgoing.project(LANE, [makeCanonicalRow()], "Owner")[1];
    expect(failed?.outgoingStatus).toBe("failed");
    expect(failed?.outgoingReason).toBe("anthropic rate limited (429); retry in 15s");
    expect(failed?.outgoingRetryAfterMs).toBe(15_000);
    expect(failed?.outgoingRetryable).toBe(true);

    // Harness auto-retried and PACT recorded the input -> PACT wins
    outgoing.confirmRecorded(LANE, "cmsg_429", "run build");
    const healed = outgoing.project(LANE, [makeCanonicalRow()], "Owner")[1];
    expect(healed?.outgoingStatus).toBe("in_context");
    expect(healed?.outgoingTier).toBe("pact");
  });

  it("D-85 (c) & D-90 (a): renders Sending…, Sent (hook), Model (proxy), and checkmark-only for in_context", () => {
    const renderStatus = (outgoingStatus: NexusConversationRow["outgoingStatus"], outgoingTier?: NexusConversationRow["outgoingTier"]) => {
      const msg = toChatMessage(
        makeCanonicalRow({
          key: `outgoing:${outgoingStatus}`,
          author: "Owner",
          authorKind: "human",
          mine: true,
          body: "hi",
          outgoingStatus,
          outgoingTier,
        }),
        "session",
      );
      return render(
        <ChannelMessageTurn
          content={msg.content}
          layoutWidth={600}
          metadata={msg.metadata}
          role="user"
          streaming={false}
          timestamp={msg.timestamp}
        />,
      );
    };

    const sending = renderStatus("sending");
    expect(sending.container.querySelector('[data-delivery-status="sending"]')?.textContent).toBe("Sending…");
    sending.unmount();

    const sentHook = renderStatus("sent", "hook");
    const sentHookEl = sentHook.container.querySelector('[data-delivery-status="sent"]');
    expect(sentHookEl?.textContent?.trim()).toBe("✓");
    expect(sentHookEl?.querySelector(".lens-chat-user-delivery-check")?.getAttribute("aria-label")).toBe("Sent");
    expect(sentHookEl?.getAttribute("title")).toBe("Confirmed by hook");
    sentHook.unmount();

    const sentProxy = renderStatus("sent", "proxy");
    const sentProxyEl = sentProxy.container.querySelector('[data-delivery-status="sent"]');
    expect(sentProxyEl?.textContent?.trim()).toBe("✓");
    expect(sentProxyEl?.querySelector(".lens-chat-user-delivery-check")?.getAttribute("aria-label")).toBe("Model received");
    expect(sentProxyEl?.getAttribute("title")).toBe("Confirmed by proxy");
    sentProxy.unmount();

    const inContext = renderStatus("in_context", "pact");
    const checkEl = inContext.container.querySelector('[data-delivery-status="in_context"]');
    // One overlapping double-check glyph: a single svg with a single path, no "✓✓" text.
    expect(checkEl?.textContent?.trim()).toBe("");
    expect(checkEl?.querySelectorAll(".lens-chat-user-delivery-check svg")).toHaveLength(1);
    expect(checkEl?.querySelectorAll(".lens-chat-user-delivery-check svg path")).toHaveLength(1);
    expect(checkEl?.querySelector("svg.lens-delivery-double-check")?.getAttribute("aria-hidden")).toBe("true");
    expect(checkEl?.querySelector(".lens-chat-user-delivery-check")?.getAttribute("aria-label")).toBe("In context");
    expect(checkEl?.getAttribute("title")).toBe("In context · confirmed by pact");
    inContext.unmount();
  });

  it("Finding 4: queued follow-ups stay sending and are NOT failed when the prior turn finishes or after 30s", () => {
    vi.useFakeTimers();
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    const stream = new NexusSessionStreamStore();
    // Prior turn is active
    stream.applyBatch([{ session: LANE, op: "turn_active", turnActive: true }]);

    outgoing.begin(LANE, {
      clientMessageId: "cmsg_queued_2",
      gateway: GATEWAY,
      agentId: "a_agy",
      sessionId: "s_agy",
      text: "follow-up while busy",
      canonical: [makeCanonicalRow()],
      isCurrent: () => true,
      retry: async () => {},
    });

    // Queue snapshot reports this command is still `queued`
    stream.applyBatch([
      {
        session: LANE,
        op: "queue_snapshot",
        turnActive: true,
        commands: [
          {
            commandId: "cmd_2",
            clientMessageId: "cmsg_queued_2",
            sessionId: "s_agy",
            text: "follow-up while busy",
            state: "queued",
            revision: 1,
            createdAt: 1000,
            correlationOwned: true,
          },
        ],
      },
    ]);
    outgoing.observe(stream);
    // T-1513: while still queued/sending, stays out of transcript and in aux bar only
    expect(outgoing.project(LANE, [makeCanonicalRow()], "Owner")).toHaveLength(1);
    expect(outgoing.pendingAuxMessages(LANE)).toHaveLength(1);

    // Prior turn ends before Message 2 is dispatched -> MUST NOT flip Message 2 to failed
    stream.applyBatch([{ session: LANE, op: "turn_active", turnActive: false }]);
    outgoing.observe(stream);
    expect(outgoing.project(LANE, [makeCanonicalRow()], "Owner")).toHaveLength(1);
    expect(outgoing.pendingAuxMessages(LANE)).toHaveLength(1);

    // Even after 35s while still queued, 30s settle timer was never armed -> stays sending in aux bar
    vi.advanceTimersByTime(35_000);
    expect(outgoing.project(LANE, [makeCanonicalRow()], "Owner")).toHaveLength(1);
    expect(outgoing.pendingAuxMessages(LANE)).toHaveLength(1);
  });

  it("Finding 5: correlates session-scoped proxy input_seen without clientMessageId (__turn_latest__) to active sending row", () => {
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    const stream = new NexusSessionStreamStore();
    outgoing.begin(LANE, {
      clientMessageId: "cmsg_no_hdr",
      gateway: GATEWAY,
      agentId: "a_agy",
      sessionId: "s_agy",
      text: "from real harness without x-nexus-client-message-id",
      canonical: [makeCanonicalRow()],
      isCurrent: () => true,
      retry: async () => {},
    });
    expect(outgoing.project(LANE, [makeCanonicalRow()], "Owner")).toHaveLength(1);
    expect(outgoing.pendingAuxMessages(LANE)).toHaveLength(1);

    // Proxy input_seen without clientMessageId lands under __turn_latest__
    stream.applyBatch([
      {
        session: LANE,
        op: "delivery_status",
        delivery: {
          kind: "input_seen",
          tier: "proxy",
          state: "sent",
          sessionId: "s_agy",
          provider: "anthropic",
          ts: Date.now() + 10,
        },
      },
    ]);
    outgoing.observe(stream);
    const row = outgoing.project(LANE, [makeCanonicalRow()], "Owner")[1];
    expect(row?.outgoingStatus).toBe("sent");
    expect(row?.outgoingTier).toBe("proxy");
  });

  it("settles directly to in_context on pact_recorded delivery_status push (healing failed) without transcript polling", () => {
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    const stream = new NexusSessionStreamStore();
    outgoing.begin(LANE, {
      clientMessageId: "cmsg_pact_push",
      gateway: GATEWAY,
      agentId: "a_agy",
      sessionId: "s_agy",
      text: "direct pact confirmation",
      canonical: [makeCanonicalRow()],
      isCurrent: () => true,
      retry: async () => {},
    });

    // Transient proxy error flips to failed first
    stream.applyBatch([
      {
        session: LANE,
        op: "delivery_status",
        delivery: {
          kind: "proxy_error",
          tier: "proxy",
          state: "failed",
          sessionId: "s_agy",
          clientMessageId: "cmsg_pact_push",
          status: 503,
          reason: "anthropic overloaded (503)",
          ts: Date.now(),
        },
      },
    ]);
    outgoing.observe(stream);
    expect(outgoing.project(LANE, [makeCanonicalRow()], "Owner")[1]?.outgoingStatus).toBe("failed");

    // Single-loop PACT recorder emits pact_recorded -> immediately heals failed -> in_context
    stream.applyBatch([
      {
        session: LANE,
        op: "delivery_status",
        delivery: {
          kind: "pact_recorded",
          tier: "pact",
          state: "in_context",
          sessionId: "s_agy",
          clientMessageId: "cmsg_pact_push",
          ts: Date.now() + 5,
        },
      },
    ]);
    outgoing.observe(stream);
    const settled = outgoing.project(LANE, [makeCanonicalRow()], "Owner")[1];
    expect(settled?.outgoingStatus).toBe("in_context");
    expect(settled?.outgoingTier).toBe("pact");

    // Late proxy error for same clientMessageId cannot overwrite sticky PACT in_context in store
    stream.applyBatch([
      {
        session: LANE,
        op: "delivery_status",
        delivery: {
          kind: "proxy_error",
          tier: "proxy",
          state: "failed",
          sessionId: "s_agy",
          clientMessageId: "cmsg_pact_push",
          status: 429,
          ts: Date.now() + 10,
        },
      },
    ]);
    expect(stream.getSnapshot(LANE).deliveryEvents.get("cmsg_pact_push")?.state).toBe("in_context");
  });

  it("defaults busy native_steer sessions (Codex) to steer instead of holding until turn end", () => {
    const chatPlane = createChatPlaneContract();
    const codexContract = buildNexusChatContract({
      chatPlane,
      mode: "session",
      target: "timber",
      operatorName: "Owner",
      rows: [],
      inFlight: true,
      redirectMode: "native_steer",
      onSubmit: async () => {},
      onSteer: async () => {},
    });
    expect(codexContract.core.composer.defaultSubmitMode).toBeUndefined();

    const nonSteerContract = buildNexusChatContract({
      chatPlane,
      mode: "session",
      target: "harbor",
      operatorName: "Owner",
      rows: [],
      inFlight: true,
      redirectMode: "none",
      onSubmit: async () => {},
    });
    expect(nonSteerContract.core.composer.defaultSubmitMode).toBe("submit");
  });
});
