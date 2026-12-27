// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ChatRowActionsContext, composeReplyMessage, INERT_CHAT_ROW_ACTIONS } from "@/ui/features/chat/quotes/chatReplies";
import { ChannelMessageTurn } from "./channelMessage";
import { classifyDeliveryFailure, plainDeliveryFailureReason } from "./deliveryFailureReason";
import { beginDeliveryResend, getDeliveryResendState, markDeliveryResendUncertain, resetResentDeliveryCacheForTests, rollbackDeliveryResend } from "./resentDeliveryStore";
import { peerDmDeliveryOf } from "./runtime";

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
});
