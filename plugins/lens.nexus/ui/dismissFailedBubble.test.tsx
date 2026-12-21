// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatRowActionsContext, INERT_CHAT_ROW_ACTIONS } from "@/ui/features/chat/quotes/chatReplies";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import { channelOutgoingRows } from "./channelOutgoingRows";
import { toChatMessage } from "./chatContract";
import { SessionOutgoingRows } from "./sessionOutgoing";

describe("dismiss failed chat bubbles", () => {
  afterEach(() => {
    cleanup();
  });

  it("removes a failed session outgoing bubble via dismiss() and renders Dismiss next to Retry", () => {
    const outgoing = new SessionOutgoingRows();
    const lane = "lane:planner";
    outgoing.begin(lane, {
      clientMessageId: "c-fail",
      gateway: "http://127.0.0.1:4100",
      agentId: "a_planner",
      sessionId: "s_planner",
      text: "failed prompt",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });
    outgoing.confirmTier(lane, "c-fail", "hook");

    // Cannot dismiss a healthy sent bubble.
    expect(outgoing.dismiss(lane, "c-fail")).toBe(false);
    expect(outgoing.project(lane, [], "Supervisor")).toHaveLength(1);

    // Fail the bubble -> renders Retry + Dismiss.
    outgoing.refuse(lane, "c-fail", "Gateway unavailable", true);
    const projected = outgoing.project(lane, [], "Supervisor");
    expect(projected).toHaveLength(1);
    expect(projected[0]!.outgoingStatus).toBe("failed");

    const msg = toChatMessage(projected[0]!, "dm", "planner");
    const retryOutgoing = vi.fn();
    const dismissOutgoing = vi.fn((rowId: string) => {
      outgoing.dismiss(lane, rowId);
    });

    render(
      <ChatRowActionsContext.Provider
        value={{
          ...INERT_CHAT_ROW_ACTIONS,
          retryOutgoing,
          dismissOutgoing,
        }}
      >
        <ChatTurn role="user" content={msg.content} metadata={msg.metadata} />
      </ChatRowActionsContext.Provider>,
    );

    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    const dismissBtn = screen.getByRole("button", { name: "Dismiss" });
    fireEvent.click(dismissBtn);

    expect(dismissOutgoing).toHaveBeenCalledWith(projected[0]!.key);
    expect(outgoing.project(lane, [], "Supervisor")).toHaveLength(0);
  });

  it("dismisses a failed channel outgoing post via ChannelOutgoingRows.dismiss()", async () => {
    const owner = {};
    const store = channelOutgoingRows(owner);
    const scope = "channel:dev";
    await store.start(scope, null, "Supervisor", "bad post", () => true, async (_nonce, settle) => {
      settle({ status: "refused", reason: "rejected" });
    });

    const rowsBefore = store.rows(scope, []);
    expect(rowsBefore).toHaveLength(1);
    expect(rowsBefore[0]!.outgoingStatus).toBe("failed");

    expect(store.dismiss(scope, rowsBefore[0]!.key)).toBe(true);
    expect(store.rows(scope, [])).toHaveLength(0);
  });
});
