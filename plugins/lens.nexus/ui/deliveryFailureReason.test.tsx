// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ObjectBinding } from "@egregore/nexus-sdk/objects";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ChatRowActionsContext, composeReplyMessage, INERT_CHAT_ROW_ACTIONS } from "@/ui/features/chat/quotes/chatReplies";
import { ChannelMessageTurn } from "./channelMessage";
import { classifyDeliveryFailure, plainDeliveryFailureReason } from "./deliveryFailureReason";
import {
  beginDeliveryResend,
  buildCrossDeviceResendKey,
  buildCrossDeviceResendMetadata,
  getDeliveryResendState,
  markDeliveryResendUncertain,
  resetResentDeliveryCacheForTests,
  rollbackDeliveryResend,
} from "./resentDeliveryStore";
import { NexusUi, peerDmDeliveryOf, type CapturedDmRecipient } from "./runtime";
import type { PluginContext } from "./plugin-api";

beforeEach(() => {
  window.localStorage.clear();
  resetResentDeliveryCacheForTests();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  resetResentDeliveryCacheForTests();
});

describe("classifyDeliveryFailure and plainDeliveryFailureReason", () => {
  it("turns exact Nexus delivery error codes into plain sentences and resend policies", () => {
    expect(classifyDeliveryFailure({ reason: "recipient_purged", recipient: "scout" })).toEqual({
      code: "recipient_purged",
      reason: "scout has been deleted",
      labelKind: "not_delivered",
      resendPolicy: "none",
    });
    expect(classifyDeliveryFailure({ reason: "delivery_waiting", recipient: "scout" })).toEqual({
      code: "delivery_waiting",
      reason: "waiting to deliver",
      labelKind: "waiting",
      resendPolicy: "none",
    });
    expect(classifyDeliveryFailure({ reason: "delivery_outcome_unknown", recipient: "scout" })).toEqual({
      code: "delivery_outcome_unknown",
      reason: "we couldn't confirm whether scout got this",
      labelKind: "uncertain",
      resendPolicy: "confirm_resend",
    });
    expect(classifyDeliveryFailure({ reason: "completion_timeout", recipient: "scout" })).toEqual({
      code: "completion_timeout",
      reason: "scout took too long to respond",
      labelKind: "uncertain",
      resendPolicy: "confirm_resend",
    });
    expect(plainDeliveryFailureReason({ reason: "peer_disconnected", recipient: "scout" }))
      .toBe("the connection to that computer is gone");
    expect(plainDeliveryFailureReason({ reason: "target_dead", recipient: "scout" }))
      .toBe("scout is no longer running");
    expect(plainDeliveryFailureReason({ reason: "target_unreachable", recipient: "scout" }))
      .toBe("scout could not be reached");
    expect(plainDeliveryFailureReason({ reason: "provider_limit", recipient: "scout" }))
      .toBe("scout hit its usage limit");
    expect(plainDeliveryFailureReason({ reason: "operator_action", recipient: "scout" }))
      .toBe("scout is waiting for an answer first");
    expect(plainDeliveryFailureReason({ reason: "provider_error", recipient: "scout" }))
      .toBe("scout's provider returned an error");
    expect(plainDeliveryFailureReason({ reason: "contract_error", recipient: "scout" }))
      .toBe("scout could not take the message");
    expect(plainDeliveryFailureReason({ error: "receiver_delivery_failed", recipient: "scout" }))
      .toBe("it reached their machine, but the agent couldn't take it");
  });

  it("matches only whole codes and leaves readable sentences untouched", () => {
    expect(plainDeliveryFailureReason({ reason: "peer refused the DM", recipient: "scout" }))
      .toBe("peer refused the DM");
    expect(plainDeliveryFailureReason({ reason: "The build timed out after five minutes", recipient: "scout" }))
      .toBe("The build timed out after five minutes");
    expect(plainDeliveryFailureReason({ reason: "Hit a rate limit during testing", recipient: "scout" }))
      .toBe("Hit a rate limit during testing");
    expect(plainDeliveryFailureReason({ reason: "custom_transport_drop" }))
      .toBe("custom transport drop");
    expect(plainDeliveryFailureReason({})).toBeUndefined();
  });

  it("maps failed DM entries in peerDmDeliveryOf with plain-words reasons and exact codes", () => {
    expect(peerDmDeliveryOf({ deliveryStatus: "not_delivered", deliveryError: "recipient_purged" }, "scout"))
      .toEqual({
        outgoingStatus: "not_delivered",
        outgoingReason: "scout has been deleted",
        outgoingErrorCode: "recipient_purged",
      });
    expect(peerDmDeliveryOf({ deliveryStatus: "not_delivered", deliveryError: "peer refused the DM" }, "scout"))
      .toEqual({
        outgoingStatus: "not_delivered",
        outgoingReason: "peer refused the DM",
      });
  });
});

describe("ChannelMessageTurn failed direct messages", () => {
  it("is uncertain after a window closed in the middle of a resend, and forgets that only after a clear refusal", () => {
    const row = ["row-1", "message-1"];
    beginDeliveryResend(row);
    expect(getDeliveryResendState(row)).toBe("sending");
    resetResentDeliveryCacheForTests();
    expect(getDeliveryResendState(row)).toBe("uncertain");

    const other = ["row-2"];
    beginDeliveryResend(other);
    rollbackDeliveryResend(other);
    expect(getDeliveryResendState(other)).toBe("idle");
    // The first try may still have arrived: a refused second one does not change that.
    beginDeliveryResend(other);
    markDeliveryResendUncertain(other);
    beginDeliveryResend(other);
    rollbackDeliveryResend(other);
    expect(getDeliveryResendState(other)).toBe("uncertain");
  });

  it("marks a resent message Sent again across two panes and after reload without double-sending", async () => {
    const resendMessage = vi.fn(async () => {});
    const props = {
      content: "Can you check the build?",
      role: "user" as const,
      streaming: false,
      timestamp: 1_700_000_000_000,
      metadata: {
        author: { id: "op", name: "Operator", kind: "human" },
        nexus: { messageId: "m_fail_1", mode: "dm", target: "scout" },
        deliveryStatus: "not_delivered",
        deliveryReason: "target_dead",
        deliveryErrorCode: "target_dead",
        deliveryRecipient: "scout",
      },
    };

    const { unmount } = render(
      <ChatRowActionsContext.Provider value={{ ...INERT_CHAT_ROW_ACTIONS, resendMessage }}>
        <div data-testid="pane-a"><ChannelMessageTurn {...props} /></div>
        <div data-testid="pane-b"><ChannelMessageTurn {...props} /></div>
      </ChatRowActionsContext.Provider>,
    );

    const paneA = screen.getByTestId("pane-a");
    const paneB = screen.getByTestId("pane-b");
    expect(within(paneA).getByRole("status").textContent).toContain("scout is no longer running");
    expect(within(paneB).getByRole("button", { name: "Send again" })).toBeTruthy();

    fireEvent.click(within(paneA).getByRole("button", { name: "Send again" }));
    await waitFor(() => {
      expect(resendMessage).toHaveBeenCalledTimes(1);
      expect(resendMessage).toHaveBeenCalledWith("Can you check the build?");
      expect(within(paneA).getByRole("status").textContent).toBe("Sent again");
      expect(within(paneB).getByRole("status").textContent).toBe("Sent again");
    });
    expect(within(paneA).queryByRole("button", { name: "Send again" })).toBeNull();
    expect(within(paneB).queryByRole("button", { name: "Send again" })).toBeNull();

    // Simulate a full page reload (clear in-memory cache, keep localStorage).
    unmount();
    resetResentDeliveryCacheForTests();
    render(
      <ChatRowActionsContext.Provider value={{ ...INERT_CHAT_ROW_ACTIONS, resendMessage }}>
        <ChannelMessageTurn {...props} />
      </ChatRowActionsContext.Provider>,
    );
    expect(screen.getByRole("status").textContent).toBe("Sent again");
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
  });

  it("shows Not sure that it arrived for uncertain outcomes and confirms before resending", async () => {
    const resendMessage = vi.fn(async () => {});
    render(
      <ChatRowActionsContext.Provider value={{ ...INERT_CHAT_ROW_ACTIONS, resendMessage }}>
        <ChannelMessageTurn
          content="Status check"
          role="user"
          streaming={false}
          timestamp={1_700_000_000_000}
          metadata={{
            author: { id: "op", name: "Operator", kind: "human" },
            nexus: { messageId: "m_uncertain_1", mode: "dm", target: "scout" },
            deliveryStatus: "not_delivered",
            deliveryReason: "delivery_outcome_unknown",
            deliveryErrorCode: "delivery_outcome_unknown",
            deliveryRecipient: "scout",
          }}
        />
      </ChatRowActionsContext.Provider>,
    );

    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Not sure that it arrived");
    expect(status.textContent).not.toContain("Not delivered");

    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    expect(resendMessage).not.toHaveBeenCalled();
    expect(status.textContent).toContain("scout may have it already. Send it anyway?");

    fireEvent.click(screen.getByRole("button", { name: "Send anyway" }));
    await waitFor(() => {
      expect(resendMessage).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("status").textContent).toBe("Sent again");
    });
  });

  it("hides Send again when the recipient has been deleted", () => {
    const resendMessage = vi.fn(async () => {});
    render(
      <ChatRowActionsContext.Provider value={{ ...INERT_CHAT_ROW_ACTIONS, resendMessage }}>
        <ChannelMessageTurn
          content="Hello?"
          role="user"
          streaming={false}
          timestamp={1_700_000_000_000}
          metadata={{
            author: { id: "op", name: "Operator", kind: "human" },
            nexus: { messageId: "m_purged_1", mode: "dm", target: "scout" },
            deliveryStatus: "not_delivered",
            deliveryReason: "recipient_purged",
            deliveryErrorCode: "recipient_purged",
            deliveryRecipient: "scout",
          }}
        />
      </ChatRowActionsContext.Provider>,
    );

    expect(screen.getByRole("status").textContent).toContain("scout has been deleted");
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
  });

  it("hides Send again when the message has attachments, images, a quote, or a reply", () => {
    const resendMessage = vi.fn(async () => {});
    const baseMeta = {
      author: { id: "op", name: "Operator", kind: "human" },
      deliveryStatus: "not_delivered",
      deliveryReason: "target_dead",
      deliveryErrorCode: "target_dead",
      deliveryRecipient: "scout",
    };

    render(
      <ChatRowActionsContext.Provider value={{ ...INERT_CHAT_ROW_ACTIONS, resendMessage }}>
        <div data-testid="with-media">
          <ChannelMessageTurn
            content="Look at this screenshot"
            role="user"
            streaming={false}
            timestamp={1_700_000_000_000}
            metadata={{ ...baseMeta, mediaRefs: [{ path: "/tmp/a.png" }] }}
          />
        </div>
        <div data-testid="with-reply">
          <ChannelMessageTurn
            content={composeReplyMessage({ rowId: "r_prev", messageId: "m_prev", author: "scout", authorKind: "agent", timestamp: null, excerpt: "Earlier text" }, "Sounds good")}
            role="user"
            streaming={false}
            timestamp={1_700_000_000_000}
            metadata={baseMeta}
          />
        </div>
      </ChatRowActionsContext.Provider>,
    );

    expect(within(screen.getByTestId("with-media")).queryByRole("button", { name: "Send again" })).toBeNull();
    expect(within(screen.getByTestId("with-reply")).queryByRole("button", { name: "Send again" })).toBeNull();
  });

  it("shows Sending… in both panes while a resend hangs, preventing a second press", async () => {
    let resolveSend!: () => void;
    const resendMessage = vi.fn(
      () => new Promise<void>((resolve) => {
        resolveSend = resolve;
      }),
    );
    const props = {
      content: "Check status",
      role: "user" as const,
      streaming: false,
      timestamp: 1_700_000_000_000,
      metadata: {
        author: { id: "op", name: "Operator", kind: "human" },
        nexus: { messageId: "m_hang_1", producerMessageId: "m_hang_1", mode: "dm", target: "scout" },
        deliveryStatus: "not_delivered",
        deliveryReason: "target_dead",
        deliveryErrorCode: "target_dead",
        deliveryRecipient: "scout",
      },
    };

    render(
      <ChatRowActionsContext.Provider value={{ ...INERT_CHAT_ROW_ACTIONS, resendMessage }}>
        <div data-testid="hang-a"><ChannelMessageTurn {...props} /></div>
        <div data-testid="hang-b"><ChannelMessageTurn {...props} /></div>
      </ChatRowActionsContext.Provider>,
    );

    fireEvent.click(within(screen.getByTestId("hang-a")).getByRole("button", { name: "Send again" }));
    expect(resendMessage).toHaveBeenCalledTimes(1);
    expect(within(screen.getByTestId("hang-a")).getByRole("status").textContent).toBe("Sending…");
    expect(within(screen.getByTestId("hang-b")).getByRole("status").textContent).toBe("Sending…");
    expect(within(screen.getByTestId("hang-a")).queryByRole("button", { name: "Send again" })).toBeNull();
    expect(within(screen.getByTestId("hang-b")).queryByRole("button", { name: "Send again" })).toBeNull();

    resolveSend();
    await waitFor(() => {
      expect(within(screen.getByTestId("hang-a")).getByRole("status").textContent).toBe("Sent again");
      expect(within(screen.getByTestId("hang-b")).getByRole("status").textContent).toBe("Sent again");
    });
  });

  it("switches to Not sure that it arrived with confirmation when a resend times out", async () => {
    const resendMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("Request timed out"))
      .mockResolvedValueOnce(undefined);

    render(
      <ChatRowActionsContext.Provider value={{ ...INERT_CHAT_ROW_ACTIONS, resendMessage }}>
        <ChannelMessageTurn
          content="Retry me"
          role="user"
          streaming={false}
          timestamp={1_700_000_000_000}
          metadata={{
            author: { id: "op", name: "Operator", kind: "human" },
            nexus: { messageId: "m_timeout_1", mode: "dm", target: "scout" },
            deliveryStatus: "not_delivered",
            deliveryReason: "target_dead",
            deliveryErrorCode: "target_dead",
            deliveryRecipient: "scout",
          }}
        />
      </ChatRowActionsContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("Not sure that it arrived");
    });

    // Clicking Send again must now ask before sending a second time.
    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    expect(resendMessage).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status").textContent).toContain("scout may have it already. Send it anyway?");

    fireEvent.click(screen.getByRole("button", { name: "Send anyway" }));
    await waitFor(() => {
      expect(resendMessage).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("status").textContent).toBe("Sent again");
    });
  });

  it("finds the Sent again mark after reload when looked up by a different ID the row carried", async () => {
    const resendMessage = vi.fn(async () => {});
    const { unmount } = render(
      <ChatRowActionsContext.Provider value={{ ...INERT_CHAT_ROW_ACTIONS, resendMessage }}>
        <ChannelMessageTurn
          content="Cross-ID test"
          role="user"
          streaming={false}
          timestamp={1_700_000_000_000}
          metadata={{
            author: { id: "op", name: "Operator", kind: "human" },
            nexus: { messageId: "m_msg_9", producerMessageId: "m_prod_9", mode: "dm", target: "scout" },
            outgoingRowId: "row_local_9",
            deliveryStatus: "not_delivered",
            deliveryReason: "target_dead",
            deliveryErrorCode: "target_dead",
            deliveryRecipient: "scout",
          }}
        />
      </ChatRowActionsContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toBe("Sent again");
    });

    // Reload with only messageId present (no producerMessageId or outgoingRowId).
    unmount();
    resetResentDeliveryCacheForTests();
    render(
      <ChatRowActionsContext.Provider value={{ ...INERT_CHAT_ROW_ACTIONS, resendMessage }}>
        <ChannelMessageTurn
          content="Cross-ID test"
          role="user"
          streaming={false}
          timestamp={1_700_000_000_000}
          metadata={{
            author: { id: "op", name: "Operator", kind: "human" },
            messageId: "m_msg_9",
            deliveryStatus: "not_delivered",
            deliveryReason: "target_dead",
            deliveryErrorCode: "target_dead",
            deliveryRecipient: "scout",
          }}
        />
      </ChatRowActionsContext.Provider>,
    );

    expect(screen.getByRole("status").textContent).toBe("Sent again");
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
  });

  it("passes original durable IDs and recipient to resendMessage from ChannelMessageTurn", async () => {
    const resendMessage = vi.fn(async () => {});
    render(
      <ChatRowActionsContext.Provider value={{ ...INERT_CHAT_ROW_ACTIONS, resendMessage }}>
        <ChannelMessageTurn
          content="Needs resend"
          role="user"
          streaming={false}
          timestamp={1_700_000_000_000}
          metadata={{
            author: { id: "op", name: "Operator", kind: "human" },
            nexus: { messageId: "m_ctx_1", producerMessageId: "m_prod_ctx_1", mode: "dm", target: "scout", targetAgentId: "a_scout" },
            deliveryStatus: "not_delivered",
            deliveryReason: "target_dead",
            deliveryErrorCode: "target_dead",
            deliveryRecipient: "scout",
          }}
        />
      </ChatRowActionsContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    await waitFor(() => {
      expect(resendMessage).toHaveBeenCalledTimes(1);
    });
    expect(resendMessage).toHaveBeenCalledWith("Needs resend", {
      originalMessageId: "m_prod_ctx_1",
      originalIds: ["m_prod_ctx_1", "m_ctx_1"],
      recipient: "scout",
      recipientAgentId: "a_scout",
    });
  });

  it("carries original durable ID and recipient through Message.dm across independent devices, concurrent clicks, lost ACK reconnect, and identical-text originals", async () => {
    type StoredDm = {
      messageId: string;
      from: string;
      fromSelf?: boolean;
      when: number;
      body: string;
      deliveryStatus?: string;
      deliveryError?: string;
      metadata?: Record<string, unknown>;
    };

    const committedByKey = new Map<string, { fingerprint: string; messageId: string }>();
    const storedHistory: StoredDm[] = [
      {
        messageId: "m_orig_1",
        from: "operator",
        fromSelf: true,
        when: 1_700_000_001_000,
        body: "Same words",
        deliveryStatus: "not_delivered",
        deliveryError: "target_dead",
      },
      {
        messageId: "m_orig_2",
        from: "operator",
        fromSelf: true,
        when: 1_700_000_002_000,
        body: "Same words",
        deliveryStatus: "not_delivered",
        deliveryError: "target_dead",
      },
      {
        messageId: "m_lost_ack",
        from: "operator",
        fromSelf: true,
        when: 1_700_000_003_000,
        body: "Lost ack body",
        deliveryStatus: "not_delivered",
        deliveryError: "target_dead",
      },
      {
        messageId: "m_never_committed",
        from: "operator",
        fromSelf: true,
        when: 1_700_000_004_000,
        body: "Uncommitted body",
        deliveryStatus: "not_delivered",
        deliveryError: "target_dead",
      },
    ];
    let dropNextReplyAfterCommit = false;
    let dropNextReplyBeforeCommit = false;
    let dmWireCalls = 0;

    function createClient(): NexusUi {
      const binding: ObjectBinding = {
        daemonBootId: "boot-dm-1",
        capabilities: [],
        signal: new AbortController().signal,
        current: () => true,
        observe: () => () => {},
        transport: {
          async write(bytes: Uint8Array) {
            const call = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
            if (call.method === "dm.history") {
              return new TextEncoder().encode(
                JSON.stringify({
                  ok: true,
                  daemonBootId: "boot-dm-1",
                  livePosition: { bootId: "boot-dm-1", seq: storedHistory.length },
                  items: storedHistory.map((item) => ({ ...item })),
                  hasMore: false,
                }),
              );
            }
            if (call.method === "live.command") {
              const inner = call.params as Record<string, unknown>;
              if (inner.method === "message.dm") {
                dmWireCalls += 1;
                const p = (inner.params ?? {}) as Record<string, unknown>;
                const idempotencyKey = String(p.idempotencyKey ?? "");
                const body = String(p.body ?? "");
                const metadata =
                  p.metadata && typeof p.metadata === "object" && !Array.isArray(p.metadata)
                    ? (p.metadata as Record<string, unknown>)
                    : undefined;
                if (dropNextReplyBeforeCommit) {
                  dropNextReplyBeforeCommit = false;
                  throw new Error("transport closed before reply");
                }
                const fingerprint = JSON.stringify({
                  agentId: p.agentId,
                  name: p.name,
                  body,
                  metadata,
                });
                const existing = committedByKey.get(idempotencyKey);
                let messageId: string;
                if (existing) {
                  if (existing.fingerprint !== fingerprint) {
                    return new TextEncoder().encode(
                      JSON.stringify({
                        ok: false,
                        callId: idempotencyKey,
                        status: "rejected",
                        code: -32602,
                        message: "idempotency key already belongs to a different command request",
                      }),
                    );
                  }
                  messageId = existing.messageId;
                } else {
                  messageId = `m_rep_${committedByKey.size + 1}`;
                  committedByKey.set(idempotencyKey, { fingerprint, messageId });
                  storedHistory.push({
                    messageId,
                    from: "operator",
                    fromSelf: true,
                    when: 1_700_000_010_000 + committedByKey.size,
                    body,
                    metadata,
                  });
                }
                if (dropNextReplyAfterCommit) {
                  dropNextReplyAfterCommit = false;
                  throw new Error("transport closed after commit");
                }
                return new TextEncoder().encode(
                  JSON.stringify({
                    ok: true,
                    callId: idempotencyKey,
                    status: "done",
                    result: { messageId },
                  }),
                );
              }
            }
            throw new Error(`unexpected SDK call: ${JSON.stringify(call)}`);
          },
        },
      };

      const invoke = vi.fn(async (verb: string) => {
        if (verb === "status") {
          return {
            configured: true,
            connected: false,
            gatewayUrl: "bridge://local",
            recordingMode: "bridge",
            sourceGeneration: "gen-local",
            localOperatorName: "operator",
            localOperatorProject: "default",
            writeAuthenticated: true,
          };
        }
        if (verb === "members") {
          return {
            members: [
              {
                agentId: "a_scout",
                name: "scout",
                sessionId: "s_scout",
                agent: "claude",
                role: null,
                presence: "online",
                currentWork: null,
              },
            ],
          };
        }
        if (verb === "threads") return { threads: [] };
        throw new Error(`unexpected gateway invoke ${verb}`);
      });

      const ctx = {
        manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
        backend: { invoke },
        nexus: { connect: async () => binding },
        nav: { openSurface: vi.fn() },
        storage: {
          has: () => false,
          get: (_k: string, fallback?: unknown) => fallback,
          set: async () => {},
          delete: async () => {},
          keys: () => [],
          clear: async () => {},
        },
        events: { on: () => () => undefined },
        fail: vi.fn(),
      } as unknown as PluginContext;

      const ui = new NexusUi(ctx);
      (ui as unknown as {
        bridgeAgents: { isActive: () => boolean; nodeId: () => string | null };
        bridgeCommands: { isAvailable: () => boolean };
      }).bridgeAgents = { isActive: () => true, nodeId: () => "node-local" };
      (ui as unknown as { bridgeCommands: { isAvailable: () => boolean } }).bridgeCommands.isAvailable = () => true;
      return ui;
    }

    const dmRecipient: CapturedDmRecipient = {
      name: "scout",
      agentId: "a_scout",
      gatewayUrl: "bridge://local",
      node: null,
    };

    const clientA = createClient();
    const clientB = createClient();
    await clientA.store.refresh();
    await clientB.store.refresh();

    // 1. Concurrent resend clicks by Device A and Device B on m_orig_1 commit ONE authoritative replacement.
    const key1 = buildCrossDeviceResendKey("m_orig_1", "a_scout");
    const meta1 = buildCrossDeviceResendMetadata({
      originalMessageId: "m_orig_1",
      originalIds: ["m_orig_1"],
      recipient: "scout",
      recipientAgentId: "a_scout",
    });
    await Promise.all([
      clientA.send("dm", "scout", "Same words", {
        dmRecipient,
        clientMessageId: key1,
        metadata: meta1,
      }),
      clientB.send("dm", "scout", "Same words", {
        dmRecipient,
        clientMessageId: key1,
        metadata: meta1,
      }),
    ]);

    const replacementsForOrig1 = storedHistory.filter((row) => row.metadata?.resentOf === "m_orig_1");
    expect(replacementsForOrig1).toHaveLength(1);

    // 2. Device B with brand-new empty localStorage reads history via Message.dmHistory:
    //    m_orig_1 is marked Sent again; identical-text m_orig_2 remains Not delivered.
    window.localStorage.clear();
    resetResentDeliveryCacheForTests();
    const rowsOnDeviceB = await clientB.conversation("dm", "scout");
    const row1B = rowsOnDeviceB.find((row) => row.messageId === "m_orig_1");
    const row2B = rowsOnDeviceB.find((row) => row.messageId === "m_orig_2");
    expect(row1B?.resentByMessageId).toBe(replacementsForOrig1[0]!.messageId);
    expect(row2B?.resentByMessageId).toBeUndefined();

    const { unmount } = render(
      <ChatRowActionsContext.Provider value={{ ...INERT_CHAT_ROW_ACTIONS, resendMessage: vi.fn() }}>
        <div data-testid="orig-1">
          <ChannelMessageTurn
            content="Same words"
            role="user"
            streaming={false}
            timestamp={1_700_000_001_000}
            metadata={{
              author: { id: "op", name: "Operator", kind: "human" },
              nexus: { messageId: "m_orig_1", mode: "dm", target: "scout" },
              deliveryStatus: "not_delivered",
              deliveryReason: "target_dead",
              deliveryErrorCode: "target_dead",
              deliveryRecipient: "scout",
              resentByMessageId: row1B?.resentByMessageId,
            }}
          />
        </div>
        <div data-testid="orig-2">
          <ChannelMessageTurn
            content="Same words"
            role="user"
            streaming={false}
            timestamp={1_700_000_002_000}
            metadata={{
              author: { id: "op", name: "Operator", kind: "human" },
              nexus: { messageId: "m_orig_2", mode: "dm", target: "scout" },
              deliveryStatus: "not_delivered",
              deliveryReason: "target_dead",
              deliveryErrorCode: "target_dead",
              deliveryRecipient: "scout",
              resentByMessageId: row2B?.resentByMessageId,
            }}
          />
        </div>
      </ChatRowActionsContext.Provider>,
    );
    expect(within(screen.getByTestId("orig-1")).getByRole("status").textContent).toBe("Sent again");
    expect(within(screen.getByTestId("orig-1")).queryByRole("button", { name: "Send again" })).toBeNull();
    expect(within(screen.getByTestId("orig-2")).getByRole("button", { name: "Send again" })).toBeTruthy();
    unmount();

    // 3. Lost ACK after commit: Device A marks uncertain (no auto-replay), then reconnect
    //    reconciles to Sent again via Message.dmHistory with zero additional sends.
    window.localStorage.clear();
    resetResentDeliveryCacheForTests();
    dropNextReplyAfterCommit = true;
    const keyLost = buildCrossDeviceResendKey("m_lost_ack", "a_scout");
    const metaLost = buildCrossDeviceResendMetadata({
      originalMessageId: "m_lost_ack",
      recipient: "scout",
      recipientAgentId: "a_scout",
    });
    const callsBeforeLost = dmWireCalls;
    beginDeliveryResend(["m_lost_ack"]);
    await expect(
      clientA.send("dm", "scout", "Lost ack body", {
        dmRecipient,
        clientMessageId: keyLost,
        metadata: metaLost,
      }),
    ).rejects.toThrow();
    markDeliveryResendUncertain(["m_lost_ack"]);
    expect(getDeliveryResendState(["m_lost_ack"])).toBe("uncertain");
    expect(dmWireCalls).toBe(callsBeforeLost + 1);

    await clientA.conversation("dm", "scout");
    expect(getDeliveryResendState(["m_lost_ack"])).toBe("sent");
    expect(dmWireCalls).toBe(callsBeforeLost + 1);

    // 4. Lost ACK before commit: reconnect keeps uncertain so no auto-replay occurs.
    dropNextReplyBeforeCommit = true;
    const keyUncommitted = buildCrossDeviceResendKey("m_never_committed", "a_scout");
    const metaUncommitted = buildCrossDeviceResendMetadata({
      originalMessageId: "m_never_committed",
      recipient: "scout",
      recipientAgentId: "a_scout",
    });
    beginDeliveryResend(["m_never_committed"]);
    await expect(
      clientA.send("dm", "scout", "Uncommitted body", {
        dmRecipient,
        clientMessageId: keyUncommitted,
        metadata: metaUncommitted,
      }),
    ).rejects.toThrow();
    markDeliveryResendUncertain(["m_never_committed"]);
    await clientA.conversation("dm", "scout");
    expect(getDeliveryResendState(["m_never_committed"])).toBe("uncertain");

    clientA.dispose();
    clientB.dispose();
  });
});
