import { describe, expect, it } from "vitest";
import type { ChatStreamRow } from "@/lib/types";
import {
  composeQuotedMessage,
  parseQuotedMessage,
  quoteExcerpt,
  quoteFromRow,
  quoteAttribution,
  type ChatQuote,
} from "./chatQuotes";

const AT = Date.UTC(2026, 10, 23, 6, 2, 11);

function quote(overrides: Partial<ChatQuote> = {}): ChatQuote {
  return {
    id: "q1",
    rowId: "row-1",
    text: "the stall is a queue deadlock on same-second sends",
    author: "falcon",
    authorKind: "agent",
    timestamp: AT,
    messageId: "m_4079e6ae",
    where: { kind: "channel", name: "nexus-dev" },
    ...overrides,
  };
}

function messageRow(overrides: Partial<ChatStreamRow> & Record<string, unknown> = {}): ChatStreamRow {
  return {
    kind: "message",
    id: "row-1",
    role: "assistant",
    content: "hello there",
    timestamp: AT,
    ...overrides,
  } as ChatStreamRow;
}

describe("quote wire text", () => {
  it("puts one attribution line and the quoted lines above the user's message", () => {
    expect(composeQuotedMessage([quote()], "  can you check that?  ")).toBe(
      [
        "> Quoting falcon in #nexus-dev, 2026-11-23 06:02 UTC, message m_4079e6ae:",
        "> the stall is a queue deadlock on same-second sends",
        "",
        "can you check that?",
      ].join("\n"),
    );
  });

  it("names a DM peer and a comment thread, and leaves out what is unknown", () => {
    expect(quoteAttribution(quote({ where: { kind: "dm", peer: "faye" } }))).toBe(
      "Quoting falcon in DM with faye, 2026-11-23 06:02 UTC, message m_4079e6ae:",
    );
    expect(
      quoteAttribution(quote({ where: { kind: "comment-thread", id: "T-4/TH-2" }, messageId: null })),
    ).toBe("Quoting falcon in comment thread T-4/TH-2, 2026-11-23 06:02 UTC:");
    expect(quoteAttribution(quote({ where: null, timestamp: null, messageId: null }))).toBe(
      "Quoting falcon:",
    );
  });

  it("keeps every line of a multi-line quote inside the block, blank lines included", () => {
    const text = composeQuotedMessage([quote({ text: "first\n\n  second\r\nthird" })], "ok");
    expect(text.split("\n")).toEqual([
      "> Quoting falcon in #nexus-dev, 2026-11-23 06:02 UTC, message m_4079e6ae:",
      "> first",
      ">",
      ">   second",
      "> third",
      "",
      "ok",
    ]);
  });

  it("separates several quotes with a blank line, in the order they were added", () => {
    const text = composeQuotedMessage(
      [quote(), quote({ id: "q2", author: "owner", text: "ship it", messageId: "m_2" })],
      "agreed",
    );
    expect(text).toContain("message m_4079e6ae:\n> the stall is a queue deadlock on same-second sends\n\n> Quoting owner");
    expect(text.endsWith("> ship it\n\nagreed")).toBe(true);
  });
});

describe("reading a quoted message back", () => {
  it("returns each leading quote with its attribution and the remaining body", () => {
    const wire = composeQuotedMessage(
      [quote(), quote({ id: "q2", author: "owner", where: null, text: "ship it\nnow", messageId: null })],
      "agreed",
    );
    const parsed = parseQuotedMessage(wire);
    expect(parsed.body).toBe("agreed");
    expect(parsed.quotes).toEqual([
      {
        author: "falcon",
        text: "the stall is a queue deadlock on same-second sends",
        timestamp: Date.UTC(2026, 10, 23, 6, 2),
        messageId: "m_4079e6ae",
        where: { kind: "channel", name: "nexus-dev" },
      },
      { author: "owner", text: "ship it\nnow", timestamp: Date.UTC(2026, 10, 23, 6, 2), messageId: null, where: null },
    ]);
  });

  it("round-trips DM and comment-thread places", () => {
    const dm = parseQuotedMessage(composeQuotedMessage([quote({ where: { kind: "dm", peer: "faye" } })], "x"));
    expect(dm.quotes[0]?.where).toEqual({ kind: "dm", peer: "faye" });
    const thread = parseQuotedMessage(
      composeQuotedMessage([quote({ where: { kind: "comment-thread", id: "T-4/TH-2" } })], "x"),
    );
    expect(thread.quotes[0]?.where).toEqual({ kind: "comment-thread", id: "T-4/TH-2" });
  });

  it("leaves ordinary Markdown blockquotes alone", () => {
    const plain = "> a normal blockquote\n\nbody";
    expect(parseQuotedMessage(plain)).toEqual({ quotes: [], body: plain });
    const late = "intro\n\n> Quoting falcon:\n> later";
    expect(parseQuotedMessage(late)).toEqual({ quotes: [], body: late });
  });

  it("does not treat a bare attribution line without quoted text as a quote", () => {
    const text = "> Quoting falcon:\n\nbody";
    expect(parseQuotedMessage(text)).toEqual({ quotes: [], body: text });
  });
});

describe("quote from a transcript row", () => {
  it("takes the author, place and Nexus message id from a channel row", () => {
    const row = messageRow({
      metadata: {
        author: { id: "s_1", name: "falcon", kind: "agent" },
        nexus: { mode: "thread", target: "nexus-dev", messageId: "m_4079e6ae" },
      },
    });
    expect(quoteFromRow(row, { text: "queue deadlock" })).toMatchObject({
      rowId: "row-1",
      text: "queue deadlock",
      author: "falcon",
      authorKind: "agent",
      timestamp: AT,
      messageId: "m_4079e6ae",
      where: { kind: "channel", name: "nexus-dev" },
    });
  });

  it("names the DM peer for a DM row and the comment thread for a task discussion row", () => {
    const dm = messageRow({
      role: "user",
      metadata: {
        author: { id: "owner", name: "owner", kind: "human" },
        nexus: { mode: "dm", target: "faye", messageId: "m_9" },
      },
    });
    expect(quoteFromRow(dm, { text: "hi" })).toMatchObject({
      author: "owner",
      authorKind: "human",
      where: { kind: "dm", peer: "faye" },
    });
    const discussion = messageRow({
      metadata: { taskDiscussion: { taskRef: "T-4", threadRef: "TH-2", sender: "falcon" }, laneOwner: "falcon" },
    });
    expect(quoteFromRow(discussion, { text: "hi" })).toMatchObject({
      author: "falcon",
      where: { kind: "comment-thread", id: "T-4/TH-2" },
      messageId: "row-1",
    });
  });

  it("falls back to the lane owner, the agent label, or the role for a 1:1 chat", () => {
    const sessionReply = messageRow({ metadata: { source: "nexus", laneOwner: "faye" } });
    expect(quoteFromRow(sessionReply, { text: "x" })).toMatchObject({
      author: "faye",
      authorKind: "agent",
      where: null,
      // A Nexus session row's key is a render key, not a message id.
      messageId: null,
    });
    expect(quoteFromRow(messageRow(), { text: "x" })?.messageId).toBe("row-1");
    expect(quoteFromRow(messageRow(), { text: "x", agentLabel: "main" })?.author).toBe("main");
    expect(quoteFromRow(messageRow({ role: "user" }), { text: "x" })).toMatchObject({ author: "user", authorKind: "human" });
  });

  it("quotes the whole message without its attachment block or its own quotes", () => {
    const content = composeQuotedMessage([quote()], "my own words\n\n```\ncode\n```");
    const row = messageRow({ content });
    expect(quoteFromRow(row, { text: null })?.text).toBe("my own words\n\n```\ncode\n```");
  });

  it("refuses rows with nothing to quote", () => {
    expect(quoteFromRow(messageRow({ content: "   " }), { text: null })).toBeNull();
    expect(quoteFromRow(messageRow({ role: "system" }), { text: "x" })).toBeNull();
    expect(
      quoteFromRow({ kind: "tool_call_group", id: "g", calls: [] } as ChatStreamRow, { text: "x" }),
    ).toBeNull();
  });
});

describe("chip excerpt", () => {
  it("collapses whitespace and ends long text with an ellipsis", () => {
    expect(quoteExcerpt("a\n\n  b   c")).toBe("a b c");
    const long = quoteExcerpt("word ".repeat(100), 40);
    expect(long.length).toBe(40);
    expect(long.endsWith("…")).toBe(true);
  });
});
