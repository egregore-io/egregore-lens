// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatStreamRow } from "@/lib/types";
import type { ChatContract } from "@/ui/workbench/contracts";
import { useContext, useEffect, useState } from "react";
import {
  ChatRowActionsContext,
  composeReplyMessage,
  parseReplyMessage,
} from "./chatReplies";
import { parseQuotedMessage } from "./chatQuotes";
import { ChatMessageReplyHeader } from "./ChatQuoteCards";
import { ChatRowRevealContext } from "../lens-copilot/revealChatRow";

const toastInfo = vi.fn();

vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => null }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: vi.fn().mockResolvedValue({ groups: [] }) }),
}));
vi.mock("@/stores/userActions", () => ({
  fireUserAction: (action: () => unknown) => action(),
  surfaceUserActionError: vi.fn(),
}));
vi.mock("@/stores/toasts", () => ({
  toast: (...args: unknown[]) => toastInfo(...args),
}));
vi.mock("../FooterStatusBar", () => ({ FooterStatusBar: () => null }));
vi.mock("../lens-copilot", () => ({
  LensChatHistory: ({ contract }: { contract: ChatContract }) => {
    const rowActions = useContext(ChatRowActionsContext);
    const rowReveal = useContext(ChatRowRevealContext);
    const [revealedRow, setRevealedRow] = useState("");
    useEffect(() => rowReveal.subscribe((rowId) => setRevealedRow(rowId)), [rowReveal]);
    return (
      <section
        data-testid="transcript"
        data-revealed-row={revealedRow}
      >
        {contract.core.transcript.rows.map((row) => {
          if (row.kind !== "message") return null;
          const { reply, body } = parseReplyMessage(row.content);
          return (
            <div className="lens-chat-row" data-chat-row-id={row.id} key={row.id}>
              <ChatMessageReplyHeader reply={reply} />
              <p data-testid={`words-${row.id}`}>{body}</p>
              <button
                type="button"
                aria-label={`Reply to ${row.id}`}
                onClick={() => rowActions.replyToRow(row.id)}
              >
                Reply
              </button>
              <button
                type="button"
                aria-label={`Quote ${row.id}`}
                onClick={() => rowActions.quoteRow(row.id)}
              >
                Quote
              </button>
            </div>
          );
        })}
      </section>
    );
  },
}));

import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatPanel } from "../ChatPanel";
import { ComposerInput } from "../composer/ComposerInput";

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

afterEach(() => {
  cleanup();
  toastInfo.mockReset();
});

const AT = Date.UTC(2026, 10, 23, 6, 2, 11);

const ROWS: ChatStreamRow[] = [
  {
    kind: "message",
    id: "r1",
    role: "assistant",
    content: "The stall is a queue deadlock on same-second sends",
    timestamp: AT,
    metadata: {
      author: { id: "s_falcon", name: "falcon", kind: "agent" },
      nexus: { mode: "session", target: "falcon", messageId: "m_4079e6ae" },
    },
  },
  {
    kind: "message",
    id: "r2",
    role: "user",
    content: "Can you prove it?",
    timestamp: AT + 60_000,
    metadata: {
      author: { id: "owner", name: "owner", kind: "human" },
      nexus: { mode: "session", target: "falcon", messageId: "m_2" },
    },
  },
];

describe("chatReplies wire format (v23 A-095..A-100)", () => {
  it("formats and parses whole-message Reply distinctly from Quote blocks", () => {
    const composed = composeReplyMessage(
      {
        rowId: "r1",
        messageId: "m_4079e6ae",
        author: "falcon",
        authorKind: "agent",
        excerpt: "The stall is a queue deadlock on same-second sends",
        timestamp: AT,
      },
      "Confirmed on main",
    );
    const parsedReply = parseReplyMessage(composed);
    expect(parsedReply.reply).toEqual({
      author: "falcon",
      messageId: "m_4079e6ae",
      excerpt: "The stall is a queue deadlock on same-second sends",
    });
    expect(parsedReply.body).toBe("Confirmed on main");
    // Quote parser must not eat Reply blocks.
    expect(parseQuotedMessage(composed).quotes).toEqual([]);
  });

  it("coexists cleanly when a message carries both a Reply header and a Quote block", () => {
    const withQuote = `> Quoting falcon, message m_4079e6ae:\n> queue deadlock\n\nFix merged`;
    const composed = composeReplyMessage(
      {
        rowId: "r2",
        messageId: "m_2",
        author: "owner",
        authorKind: "human",
        excerpt: "Can you prove it?",
        timestamp: AT + 60_000,
      },
      withQuote,
    );
    const { reply, body: afterReply } = parseReplyMessage(composed);
    const { quotes, body } = parseQuotedMessage(afterReply);
    expect(reply?.author).toBe("owner");
    expect(reply?.messageId).toBe("m_2");
    expect(quotes).toHaveLength(1);
    expect(quotes[0]?.text).toBe("queue deadlock");
    expect(body).toBe("Fix merged");
  });
});

describe("mounted ChatPanel whole-message Reply flow (v23 A-095..A-100, Ruling 5)", () => {
  function mountPanel(overrides?: {
    rows?: ChatStreamRow[];
    inFlight?: boolean;
    submit?: (input: { text: string }) => void;
    steer?: (input: { text: string }) => void;
  }) {
    const submit = overrides?.submit ?? vi.fn();
    const steer = overrides?.steer ?? vi.fn();
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "lane-falcon", scope: "primary" },
      transcript: { rows: overrides?.rows ?? ROWS, messages: [] },
      composer: {
        inFlight: overrides?.inFlight ?? false,
        submit,
        steer,
      },
    });
    const rendered = render(
      <ChatPanel contract={contract} composer={<ComposerInput />} />,
    );
    return { ...rendered, submit, steer };
  }

  it("sets a Reply chip above the composer, clears on × or Esc, and keeps Quote separate", () => {
    const submit = vi.fn();
    mountPanel({ submit });

    fireEvent.click(screen.getByRole("button", { name: "Reply to r1" }));
    const chip = screen.getByTestId("chat-reply-chip");
    expect(chip.textContent).toContain("Replying to");
    expect(chip.textContent).toContain("falcon");
    expect(chip.textContent).toContain("The stall is a queue deadlock");

    // Quote attaches separately without overwriting the Reply chip.
    fireEvent.click(screen.getByRole("button", { name: "Quote r2" }));
    expect(screen.getByTestId("chat-reply-chip")).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);

    // × clears the Reply chip while leaving the Quote card intact.
    fireEvent.click(screen.getByRole("button", { name: "Cancel reply to falcon" }));
    expect(screen.queryByTestId("chat-reply-chip")).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);

    // Esc in the composer clears an active Reply chip.
    fireEvent.click(screen.getByRole("button", { name: "Reply to r2" }));
    expect(screen.getByTestId("chat-reply-chip")).toBeTruthy();
    const input = screen.getByRole("textbox");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("chat-reply-chip")).toBeNull();
  });

  it("sends Reply through submit and steer (Ruling 5)", async () => {
    const submit = vi.fn();
    const { unmount } = mountPanel({ submit });

    fireEvent.click(screen.getByRole("button", { name: "Reply to r1" }));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Looks solid" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(submit).toHaveBeenCalledTimes(1);
    const sent = (submit.mock.calls[0]![0] as { text: string }).text;
    const parsed = parseReplyMessage(sent);
    expect(parsed.reply).toEqual({
      author: "falcon",
      messageId: "m_4079e6ae",
      excerpt: "The stall is a queue deadlock on same-second sends",
    });
    expect(parsed.body).toBe("Looks solid");
    await waitFor(() => expect(screen.queryByTestId("chat-reply-chip")).toBeNull());
    unmount();

    // When inFlight (busy agent), Reply rides through steer/queue too.
    const steer = vi.fn();
    mountPanel({ inFlight: true, steer });
    fireEvent.click(screen.getByRole("button", { name: "Reply to r1" }));
    const busyInput = screen.getByRole("textbox");
    fireEvent.change(busyInput, { target: { value: "Queued follow-up" } });
    fireEvent.keyDown(busyInput, { key: "Enter" });
    expect(steer).toHaveBeenCalledTimes(1);
    const steered = (steer.mock.calls[0]![0] as { text: string }).text;
    expect(parseReplyMessage(steered).reply?.messageId).toBe("m_4079e6ae");
  });

  it("does not send a pending Reply picked on another source with the same chat ID", () => {
    const submit = vi.fn();
    let source = "gateway-a-visit";
    const panel = () => (
      <ChatPanel
        contract={createChatPlaneContract().buildConversation({
          identity: {
            chatId: "channel:ops",
            scope: "primary",
            sourceKey: source,
            sourceKeyNow: () => source,
          },
          transcript: { rows: source === "gateway-a-visit" ? ROWS : [], messages: [] },
          composer: { submit },
        })}
        composer={<ComposerInput />}
      />
    );
    const view = render(panel());
    fireEvent.click(screen.getByRole("button", { name: "Reply to r1" }));
    expect(screen.getByTestId("chat-reply-chip")).toBeTruthy();
    source = "gateway-b-visit";
    view.rerender(panel());
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Hello current channel" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]![0].text).toBe("Hello current channel");
    expect(screen.queryByTestId("chat-reply-chip")).toBeNull();
  });

  it("refuses Reply pick and send on a source-witnessed lane while sourceKey is unproved, and forwards sourceKey when proved", () => {
    const submit = vi.fn();
    let provedSource: string | undefined = undefined;
    const panel = () => (
      <ChatPanel
        contract={createChatPlaneContract().buildConversation({
          identity: {
            chatId: "dm:triage",
            scope: "primary",
            ...(provedSource ? { sourceKey: provedSource } : {}),
            sourceKeyNow: () => provedSource,
          },
          transcript: { rows: ROWS, messages: [] },
          composer: { submit },
        })}
        composer={<ComposerInput />}
      />
    );
    const view = render(panel());
    // While sourceKey is absent on a source-witnessed lane, Reply pick is refused.
    fireEvent.click(screen.getByRole("button", { name: "Reply to r1" }));
    expect(screen.queryByTestId("chat-reply-chip")).toBeNull();

    // Once proved, Reply pick succeeds and dispatch carries the exact sourceKey witness.
    provedSource = "gw-live-visit-2";
    view.rerender(panel());
    fireEvent.click(screen.getByRole("button", { name: "Reply to r1" }));
    expect(screen.getByTestId("chat-reply-chip")).toBeTruthy();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Verified reply" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]![0].sourceKey).toBe("gw-live-visit-2");
    expect(parseReplyMessage(submit.mock.calls[0]![0].text).reply?.messageId).toBe("m_4079e6ae");
  });

  it("jumps to the original row when clicking a sent reply header, or informs when unloaded", () => {
    const sentContent = composeReplyMessage(
      {
        rowId: "r1",
        messageId: "m_4079e6ae",
        author: "falcon",
        authorKind: "agent",
        excerpt: "The stall is a queue deadlock on same-second sends",
        timestamp: AT,
      },
      "Verified fix",
    );
    const rowsWithReply: ChatStreamRow[] = [
      ...ROWS,
      {
        kind: "message",
        id: "r3",
        role: "user",
        content: sentContent,
        timestamp: AT + 120_000,
      },
    ];
    const { unmount } = mountPanel({ rows: rowsWithReply });

    const header = screen.getByTestId("chat-message-reply-header");
    expect(header.textContent).toContain("falcon");
    expect(header.getAttribute("data-jumpable")).toBe("true");
    fireEvent.click(header);
    expect(screen.getByTestId("transcript").getAttribute("data-revealed-row")).toBe("r1");
    expect(toastInfo).not.toHaveBeenCalled();
    unmount();

    // Unloaded original shows explicit feedback rather than silently doing nothing.
    mountPanel({ rows: [rowsWithReply[2]!] });
    const unloadedHeader = screen.getByTestId("chat-message-reply-header");
    expect(unloadedHeader.getAttribute("data-jumpable")).toBe("false");
    fireEvent.click(unloadedHeader);
    expect(toastInfo).toHaveBeenCalledWith({
      kind: "info",
      message: "Original message is not loaded in this view.",
    });
  });
});
