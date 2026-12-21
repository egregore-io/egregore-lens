// @vitest-environment jsdom
// a message with several quotes draws every quoted message as its own
// card, in place, with the author's words between them in order; the quoted
// words render as Markdown with reference chips.
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

import { ChannelMessageTurn } from "../../../../../plugins/lens.nexus/ui/channelMessage";
import { PeekMessageBody } from "@/ui/features/references/chips/PeekMessageBody";
import { peekPreviewSnippet } from "@/ui/features/references/chips/peekMessageContent";
import { registerScopedReferenceKind } from "@/ui/features/references/references";
import { ReferenceScope } from "@/ui/features/references/ReferenceScope";
import { ChatTurn } from "../rows/ChatTurn";
import {
  composeQuotedMessage,
  layoutQuotedMessage,
  messageOwnText,
  parseMessageSegments,
  parseQuotedMessage,
  quotableMessageText,
  type ChatItemReply,
  type ChatQuote,
} from "./chatQuotes";

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-lens-phone");
});

const AT = Date.UTC(2026, 11, 17, 14, 50);

function coordinator(text: string, id: string): ChatQuote {
  return {
    id,
    rowId: `r_${id}`,
    text,
    author: "triage",
    authorKind: "agent",
    timestamp: AT,
    messageId: `m_${id}`,
    where: null,
  };
}

// Operator's shape: three quotes from manager with bold and bullets, text between.
const OPERATOR = [
  "> Quoting triage, 2026-12-17 14:50 UTC, message m_1:",
  "> **The board is green.** Three tickets moved:",
  "> - T-1798 is in progress",
  "> - **@Observer** owns it",
  "",
  "ok, and the second point?",
  "",
  "> Quoting triage, 2026-12-17 14:51 UTC, message m_2:",
  "> - **The terminal** keeps scrollback",
  "> - the drawer stays closed",
  "",
  "good",
  "",
  "> Quoting triage, 2026-12-17 14:52 UTC, message m_3:",
  "> **Last:** ship after review",
  "",
  "thanks",
].join("\n");

function cardsAndText(container: HTMLElement, textSelector: string) {
  return [...container.querySelectorAll(`figure.lens-chat-quote, ${textSelector}`)].map((node) =>
    node.matches("figure.lens-chat-quote")
      ? `quote:${node.querySelector(".lens-chat-quote-author")!.textContent}`
      : `text:${node.textContent!.trim()}`,
  );
}

describe("parseMessageSegments", () => {
  it("reads three quotes with text between, in order", () => {
    const segments = parseMessageSegments(OPERATOR);
    expect(segments.map((s) => (s.kind === "quote" ? `quote:${s.quote.messageId}` : `text:${s.text}`))).toEqual([
      "quote:m_1",
      "text:ok, and the second point?",
      "quote:m_2",
      "text:good",
      "quote:m_3",
      "text:thanks",
    ]);
    const first = segments[0]!;
    expect(first.kind === "quote" && first.quote.text).toBe(
      "**The board is green.** Three tickets moved:\n- T-1798 is in progress\n- **@Observer** owns it",
    );
    expect(first.kind === "quote" && first.quote.timestamp).toBe(AT);
  });

  it("reads a quote at the very start and one at the very end", () => {
    const content = [
      "> Quoting triage, 2026-12-17 14:50 UTC:",
      "> first",
      "",
      "middle words",
      "",
      "> Quoting faye in #core-leads, 2026-12-17 14:51 UTC:",
      "> last",
    ].join("\n");
    const segments = parseMessageSegments(content);
    expect(segments.map((s) => s.kind)).toEqual(["quote", "text", "quote"]);
    const last = segments[2]!;
    expect(last.kind === "quote" && last.quote).toMatchObject({
      author: "faye",
      text: "last",
      where: { kind: "channel", name: "core-leads" },
    });
  });

  it("leaves a plain blockquote (no Quoting header) in the text", () => {
    const content = "> **just** a blockquote\n> - with a bullet\n\nhi";
    expect(parseMessageSegments(content)).toEqual([{ kind: "text", text: content }]);
    // A "Quoting" line inside an ordinary blockquote is not a quote block.
    const inside = "> an ordinary quote\n> Quoting nobody, 2026-12-17 14:50 UTC:\n> still ordinary";
    expect(parseMessageSegments(inside)).toEqual([{ kind: "text", text: inside }]);
  });

  it("keeps a nested '> ' line and blank '>' lines inside the quote", () => {
    const content = [
      "> Quoting triage, 2026-12-17 14:50 UTC:",
      "> first paragraph",
      ">",
      "> > what Host said",
      ">",
      "> second paragraph",
      "",
      "reply",
    ].join("\n");
    const [quote, text] = parseMessageSegments(content);
    expect(quote!.kind === "quote" && quote!.quote.text).toBe(
      "first paragraph\n\n> what Host said\n\nsecond paragraph",
    );
    expect(text).toEqual({ kind: "text", text: "reply" });
  });

  it("round-trips the composer's format: quotes, then item replies each with an answer, then the text", () => {
    const multi = coordinator("**Bold** opener\n\n- one\n- two\n\n> nested line\n\nlast paragraph", "a");
    const second = coordinator("second quote", "b");
    const item = (quote: ChatQuote, answer: string, n: number): ChatItemReply => ({
      id: `i${n}`,
      instance: `i${n}:1`,
      label: quote.text,
      rowId: quote.rowId,
      messageId: quote.messageId!,
      start: 0,
      end: 1,
      quote,
      answer,
      revision: 1,
    });
    const wire = composeQuotedMessage(
      [multi, second],
      "my own words",
      [item(coordinator("- **The terminal** keeps scrollback", "c"), "yes, keep it", 1),
        item(coordinator("- the drawer stays closed", "d"), "", 2),
        item(coordinator("- ship after review", "e"), "agreed", 3)],
    );
    const segments = parseMessageSegments(wire);
    expect(segments.map((s) => (s.kind === "quote" ? `quote:${s.quote.text}` : `text:${s.text}`))).toEqual([
      `quote:${multi.text}`,
      "quote:second quote",
      "quote:- **The terminal** keeps scrollback",
      "text:yes, keep it",
      "quote:- ship after review",
      "text:agreed\n\nmy own words",
    ]);
    for (const segment of segments) {
      if (segment.kind === "quote") {
        expect(segment.quote).toMatchObject({ author: "triage", timestamp: AT });
      }
    }
    expect(messageOwnText(wire)).toBe("yes, keep it\n\nagreed\n\nmy own words");
    expect(quotableMessageText(wire)).toBe("yes, keep it\n\nagreed\n\nmy own words");
  });

  it("keeps the legacy body for a message that only opens with quotes", () => {
    const wire = composeQuotedMessage([coordinator("words", "a")], "line one\nline two");
    const layout = layoutQuotedMessage(wire);
    expect(layout.leadingQuotesOnly).toBe(true);
    expect(layout.body).toBe(parseQuotedMessage(wire).body);
    expect(layoutQuotedMessage(OPERATOR).leadingQuotesOnly).toBe(false);
    expect(layoutQuotedMessage(OPERATOR).body).toBe("ok, and the second point?\n\ngood\n\nthanks");
  });
});

describe("multi-quote rendering", () => {
  it.each(["user", "assistant"])("draws every quote of a %s message as a card, with text between in order", async (role) => {
    const view = render(<ChatTurn role={role} content={OPERATOR} timestamp={1} />);
    await waitFor(() => expect(view.container.querySelectorAll("figure.lens-chat-quote li")).toHaveLength(4));
    const textSelector = role === "user" ? ".lens-chat-user-text" : ".lens-chat-segment-text";
    expect(cardsAndText(view.container, textSelector)).toEqual([
      "quote:triage",
      "text:ok, and the second point?",
      "quote:triage",
      "text:good",
      "quote:triage",
      "text:thanks",
    ]);
    expect(view.container.textContent).not.toContain("Quoting");
    expect(view.container.textContent).not.toContain("> ");
    expect(view.container.textContent).not.toContain("**");
  });

  it("renders bold and bullets inside the quote cards", async () => {
    const view = render(<ChatTurn role="user" content={OPERATOR} timestamp={1} />);
    await waitFor(() => expect(view.container.querySelectorAll("figure.lens-chat-quote strong").length).toBeGreaterThan(3));
    const cards = view.container.querySelectorAll("figure.lens-chat-quote");
    expect(cards).toHaveLength(3);
    expect(cards[0]!.querySelector("strong")!.textContent).toBe("The board is green.");
    expect([...cards[0]!.querySelectorAll("li")].map((li) => li.textContent!.trim())).toEqual([
      "T-1798 is in progress",
      "@Observer owns it",
    ]);
    expect(cards[1]!.querySelector("li strong")!.textContent).toBe("The terminal");
    expect(cards[2]!.querySelector("strong")!.textContent).toBe("Last:");
  });

  it("draws reference chips inside quotes", async () => {
    const SOURCE = "http://127.0.0.1:4100";
    const off = registerScopedReferenceKind({
      id: "test.t1798/agent",
      grammar: { type: "sigil-name", sigil: "@" },
      provider: {
        index: (scope) => (scope.gateway === SOURCE ? new Map([["Observer", { id: "a_observer", label: "Observer" }]]) : null),
        confirm: (token) => ({ target: token }),
      },
      open: () => true,
    });
    try {
      const view = render(
        <ReferenceScope value={{ gateway: SOURCE }}>
          <ChatTurn role="user" content={OPERATOR} timestamp={1} />
        </ReferenceScope>,
      );
      await waitFor(() =>
        expect(view.container.querySelector('figure.lens-chat-quote [data-kind="test.t1798/agent"]')).not.toBeNull(),
      );
      const card = view.container.querySelector("figure.lens-chat-quote")!;
      const ticket = [...card.querySelectorAll("a, button, [role='link']")].find((node) =>
        node.textContent?.includes("T-1798"),
      );
      expect(ticket).toBeTruthy();
      const mentions = [...card.querySelectorAll('[data-kind="test.t1798/agent"]')];
      expect(mentions).toHaveLength(1);
      expect(mentions[0]!.textContent).toContain("Observer");
      // Bold around a chip still renders as bold.
      expect(mentions[0]!.closest("strong")).not.toBeNull();
    } finally {
      off();
    }
  });

  it("renders a plain blockquote as an ordinary blockquote with its Markdown", async () => {
    const view = render(
      <ChatTurn role="assistant" content={"> **just** a blockquote\n> - with a bullet\n\nhi"} timestamp={1} />,
    );
    await waitFor(() => expect(view.container.querySelector(".lens-chat-assistant-bounds blockquote")).not.toBeNull());
    expect(view.container.querySelector("figure.lens-chat-quote")).toBeNull();
    const quote = view.container.querySelector(".lens-chat-assistant-bounds blockquote")!;
    expect(quote.querySelector("strong")!.textContent).toBe("just");
    expect(quote.querySelector("li")!.textContent).toBe("with a bullet");
  });

  it("renders a nested '> ' line inside a quote card as a nested blockquote", async () => {
    const content = [
      "> Quoting triage, 2026-12-17 14:50 UTC:",
      "> first",
      ">",
      "> > what Host said",
      "",
      "reply",
    ].join("\n");
    const view = render(<ChatTurn role="user" content={content} timestamp={1} />);
    const card = view.container.querySelector("figure.lens-chat-quote blockquote.lens-chat-quote-text")!;
    await waitFor(() => expect(card.querySelector(".lens-chat-quote-markdown blockquote")).not.toBeNull());
    expect(card.querySelector(".lens-chat-quote-markdown blockquote")!.textContent).toContain("what Host said");
  });

  it("draws a quote at the very start and at the very end", () => {
    const content = [
      "> Quoting triage, 2026-12-17 14:50 UTC:",
      "> first",
      "",
      "middle",
      "",
      "> Quoting faye, 2026-12-17 14:51 UTC:",
      "> last",
    ].join("\n");
    const view = render(<ChatTurn role="user" content={content} timestamp={1} />);
    expect(cardsAndText(view.container, ".lens-chat-user-text")).toEqual([
      "quote:triage",
      "text:middle",
      "quote:faye",
    ]);
  });

  it("draws the same cards on the phone layout (channel row and session row)", async () => {
    document.documentElement.setAttribute("data-lens-phone", "");
    const session = render(<ChatTurn role="user" content={OPERATOR} timestamp={1} />);
    expect(session.container.querySelectorAll("figure.lens-chat-quote")).toHaveLength(3);
    cleanup();
    const channel = render(
      <ChannelMessageTurn
        content={OPERATOR}
        role="user"
        metadata={{ author: { id: "host", name: "Host", kind: "human" }, nexus: { mode: "dm", target: "triage", messageId: "m_9" } }}
      />,
    );
    expect(cardsAndText(channel.container, ".lens-chat-segment-text")).toEqual([
      "quote:triage",
      "text:ok, and the second point?",
      "quote:triage",
      "text:good",
      "quote:triage",
      "text:thanks",
    ]);
    await waitFor(() => expect(channel.container.querySelectorAll("figure.lens-chat-quote li")).toHaveLength(4));
    expect(channel.container.textContent).not.toContain("Quoting");
  });

  it("draws the cards in a peek, and its preview reads the author's own words", () => {
    const view = render(<PeekMessageBody content={OPERATOR} alreadyDecoded />);
    expect(cardsAndText(view.container, ".lens-chat-segment-text")).toEqual([
      "quote:triage",
      "text:ok, and the second point?",
      "quote:triage",
      "text:good",
      "quote:triage",
      "text:thanks",
    ]);
    expect(peekPreviewSnippet(OPERATOR, 240, { alreadyDecoded: true })).toBe("ok, and the second point? good thanks");
  });
});
