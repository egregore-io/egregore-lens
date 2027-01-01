import { describe, expect, it } from "vitest";
import type { ChatStreamRow } from "@/lib/types";
import {
  composeQuotedMessage,
  listItemAnswerProof,
  parseQuotedMessage,
  quoteExcerpt,
  quoteFromRow,
  quoteAttribution,
  type ChatItemReply,
  type ChatQuote,
} from "./chatQuotes";

const AT = Date.UTC(2026, 10, 23, 6, 2, 11);

function quote(overrides: Partial<ChatQuote> = {}): ChatQuote {
  return {
    id: "q1",
    rowId: "row-1",
    text: "the stall is a queue deadlock on same-second sends",
    author: "fixer",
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
        "> Quoting fixer in #nexus-dev, 2026-11-23 06:02 UTC, message m_4079e6ae:",
        "> the stall is a queue deadlock on same-second sends",
        "",
        "can you check that?",
      ].join("\n"),
    );
  });

  it("names a DM peer and a comment thread, and leaves out what is unknown", () => {
    expect(quoteAttribution(quote({ where: { kind: "dm", peer: "faye" } }))).toBe(
      "Quoting fixer in DM with faye, 2026-11-23 06:02 UTC, message m_4079e6ae:",
    );
    expect(
      quoteAttribution(quote({ where: { kind: "comment-thread", id: "T-4/TH-2" }, messageId: null })),
    ).toBe("Quoting fixer in comment thread T-4/TH-2, 2026-11-23 06:02 UTC:");
    expect(quoteAttribution(quote({ where: null, timestamp: null, messageId: null }))).toBe(
      "Quoting fixer:",
    );
  });

  it("keeps every line of a multi-line quote inside the block, blank lines included", () => {
    const text = composeQuotedMessage([quote({ text: "first\n\n  second\r\nthird" })], "ok");
    expect(text.split("\n")).toEqual([
      "> Quoting fixer in #nexus-dev, 2026-11-23 06:02 UTC, message m_4079e6ae:",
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
      [quote(), quote({ id: "q2", author: "host", text: "ship it", messageId: "m_2" })],
      "agreed",
    );
    expect(text).toContain("message m_4079e6ae:\n> the stall is a queue deadlock on same-second sends\n\n> Quoting host");
    expect(text.endsWith("> ship it\n\nagreed")).toBe(true);
  });
});

describe("reading a quoted message back", () => {
  it("returns each leading quote with its attribution and the remaining body", () => {
    const wire = composeQuotedMessage(
      [quote(), quote({ id: "q2", author: "host", where: null, text: "ship it\nnow", messageId: null })],
      "agreed",
    );
    const parsed = parseQuotedMessage(wire);
    expect(parsed.body).toBe("agreed");
    expect(parsed.quotes).toEqual([
      {
        author: "fixer",
        text: "the stall is a queue deadlock on same-second sends",
        timestamp: Date.UTC(2026, 10, 23, 6, 2),
        messageId: "m_4079e6ae",
        where: { kind: "channel", name: "nexus-dev" },
      },
      { author: "host", text: "ship it\nnow", timestamp: Date.UTC(2026, 10, 23, 6, 2), messageId: null, where: null },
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
    const late = "intro\n\n> Quoting fixer:\n> later";
    expect(parseQuotedMessage(late)).toEqual({ quotes: [], body: late });
  });

  it("does not treat a bare attribution line without quoted text as a quote", () => {
    const text = "> Quoting fixer:\n\nbody";
    expect(parseQuotedMessage(text)).toEqual({ quotes: [], body: text });
  });
});

describe("quote from a transcript row", () => {
  it("takes the author, place and Nexus message id from a channel row", () => {
    const row = messageRow({
      metadata: {
        author: { id: "s_1", name: "fixer", kind: "agent" },
        nexus: { mode: "thread", target: "nexus-dev", messageId: "m_4079e6ae" },
      },
    });
    expect(quoteFromRow(row, { text: "queue deadlock" })).toMatchObject({
      rowId: "row-1",
      text: "queue deadlock",
      author: "fixer",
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
        author: { id: "host", name: "host", kind: "human" },
        nexus: { mode: "dm", target: "faye", messageId: "m_9" },
      },
    });
    expect(quoteFromRow(dm, { text: "hi" })).toMatchObject({
      author: "host",
      authorKind: "human",
      where: { kind: "dm", peer: "faye" },
    });
    const discussion = messageRow({
      metadata: { taskDiscussion: { taskRef: "T-4", threadRef: "TH-2", sender: "fixer" }, laneOwner: "fixer" },
    });
    expect(quoteFromRow(discussion, { text: "hi" })).toMatchObject({
      author: "fixer",
      where: { kind: "comment-thread", id: "T-4/TH-2" },
      messageId: "row-1",
    });
    const decision = messageRow({
      metadata: { decisionDiscussion: { decisionRef: "D-7", threadRef: "TH-3", sender: "fixer" }, laneOwner: "fixer" },
    });
    expect(quoteFromRow(decision, { text: "hi" })).toMatchObject({
      author: "fixer",
      where: { kind: "comment-thread", id: "D-7/TH-3" },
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

const POSTED = Date.UTC(2026, 10, 24, 8, 21, 40);

function itemReply(start: number, text: string, answer: string, overrides: Partial<ChatItemReply> = {}): ChatItemReply {
  return {
    id: `row-7:${start}-${start}`,
    instance: `row-7:${start}-${start}#1`,
    label: text.split("\n").pop()!.trim(),
    rowId: "row-7",
    messageId: "m_7c41d2e9",
    start,
    end: start,
    answer,
    revision: 1,
    quote: quote({
      id: `item-${start}`,
      rowId: "row-7",
      text,
      author: "triage",
      timestamp: POSTED,
      messageId: "m_7c41d2e9",
      where: { kind: "channel", name: "Nexus" },
    }),
    ...overrides,
  };
}

describe("answers to list items on the wire", () => {
  const TWO_ITEMS = [
    "> Quoting triage in #Nexus, 2026-11-24 08:21 UTC, message m_7c41d2e9:",
    "> 1. Ship the fix now",
    "",
    "yes, today",
    "",
    "> Quoting triage in #Nexus, 2026-11-24 08:21 UTC, message m_7c41d2e9:",
    "> 3. Revert the references merge",
    "",
    "no, keep it held",
  ].join("\n");

  it("quotes each item the existing way with its answer under it, in one message", () => {
    expect(
      composeQuotedMessage([], "", [
        itemReply(3, "1. Ship the fix now", "yes, today"),
        itemReply(5, "3. Revert the references merge", "no, keep it held"),
      ]),
    ).toBe(TWO_ITEMS);
  });

  it("sends ordinary quotes first and the typed text last, and leaves unanswered items out", () => {
    const text = composeQuotedMessage([quote()], "  thanks  ", [
      itemReply(3, "1. Ship the fix now", "yes, today"),
      itemReply(4, "2. Hold for Bot", "   \n "),
      itemReply(5, "3. Revert the references merge", "no, keep it held"),
    ]);
    expect(text).toBe(
      [
        "> Quoting fixer in #nexus-dev, 2026-11-23 06:02 UTC, message m_4079e6ae:",
        "> the stall is a queue deadlock on same-second sends",
        "",
        TWO_ITEMS,
        "",
        "thanks",
      ].join("\n"),
    );
    expect(text).not.toContain("Hold for Bot");
  });

  it("keeps an answer's own bytes: fences, blockquotes, links and indentation", () => {
    const answer = "  indented first line\n\n```md\n> Quoting nobody:\n> fenced example\n```\n\n> my own blockquote\n\n[link](https://example.com/a_b)";
    const text = composeQuotedMessage([], "", [itemReply(3, "1. Ship the fix now", answer)]);
    expect(text.endsWith(`> 1. Ship the fix now\n\n${answer}`)).toBe(true);
  });

  it("keeps a nested item's parent line and a code fence inside the quote", () => {
    const text = composeQuotedMessage([], "", [
      itemReply(5, "2. Hold for Bot\n   - nested a", "a is fine"),
      itemReply(12, "- with code:\n\n  ```ts\n  const x = 1;\n  ```", "rename x"),
    ]);
    expect(text).toContain("> 2. Hold for Bot\n>    - nested a\n\na is fine");
    expect(text).toContain("> - with code:\n>\n>   ```ts\n>   const x = 1;\n>   ```\n\nrename x");
  });

  it("is read back with only the leading quote as a card; the rest stays the author's Markdown", () => {
    const parsed = parseQuotedMessage(TWO_ITEMS);
    expect(parsed.quotes.map((card) => card.text)).toEqual(["1. Ship the fix now"]);
    expect(parsed.body).toBe(TWO_ITEMS.slice(TWO_ITEMS.indexOf("yes, today")));
  });
});

describe("which rows may offer list item replies", () => {
  const agentPost = {
    role: "assistant",
    metadata: {
      source: "nexus",
      author: { id: "s_triage", name: "triage", kind: "agent", harness: "claude" },
      nexus: { mode: "thread", target: "Nexus", messageId: "m_7c41d2e9", producerMessageId: "m_7c41d2e9", boundAgent: true },
    },
  };

  it("accepts a whole agent post in a channel or a DM", () => {
    expect(listItemAnswerProof(agentPost)).toEqual({ messageId: "m_7c41d2e9" });
    expect(
      listItemAnswerProof({
        ...agentPost,
        metadata: { ...agentPost.metadata, nexus: { mode: "dm", target: "triage", messageId: "m_9", producerMessageId: "m_9", boundAgent: true } },
      }),
    ).toEqual({ messageId: "m_9" });
  });

  it("needs the sender proved an agent by a roster bound to the same Gateway, never by the ambient one", () => {
    const meta = agentPost.metadata;
    expect(listItemAnswerProof({ ...agentPost, metadata: { ...meta, nexus: { ...meta.nexus, boundAgent: undefined } } })).toBeNull();
    expect(listItemAnswerProof({ ...agentPost, metadata: { ...meta, nexus: { ...meta.nexus, boundAgent: "yes" } } })).toBeNull();
  });

  it("needs the producer's own message id, never a key Lens made up for a row without one", () => {
    const meta = agentPost.metadata;
    const synthesized = { mode: "thread", target: "Nexus", messageId: "history:2a:xyz" };
    expect(listItemAnswerProof({ ...agentPost, metadata: { ...meta, nexus: synthesized } })).toBeNull();
    expect(
      listItemAnswerProof({ ...agentPost, metadata: { ...meta, nexus: { ...meta.nexus, producerMessageId: "m_other" } } }),
    ).toBeNull();
  });

  it("refuses what is not proved: his own posts, people, unknown authors, live or streaming rows, sessions, no message id", () => {
    const meta = agentPost.metadata;
    const refused = [
      { ...agentPost, role: "user" },
      { ...agentPost, streaming: true },
      { ...agentPost, metadata: { ...meta, author: { ...meta.author, kind: "human", harness: "human" } } },
      { ...agentPost, metadata: { ...meta, author: { ...meta.author, harness: "other" } } },
      { ...agentPost, metadata: { ...meta, author: { ...meta.author, harness: undefined } } },
      { ...agentPost, metadata: { ...meta, projection: "live-aggregate" } },
      // A comment tile is answered in its comment thread, never as list items.
      { ...agentPost, metadata: { ...meta, taskDiscussion: { taskRef: "T-4", threadRef: "TH-2", sender: "triage" } } },
      { ...agentPost, metadata: { ...meta, decisionDiscussion: { decisionRef: "D-7", threadRef: "TH-3", sender: "triage" } } },
      { ...agentPost, metadata: { ...meta, nexus: { ...meta.nexus, mode: "session" } } },
      { ...agentPost, metadata: { ...meta, nexus: { ...meta.nexus, messageId: "" } } },
      { ...agentPost, metadata: { ...meta, source: "pact" } },
      { ...agentPost, metadata: undefined },
    ];
    for (const row of refused) expect(listItemAnswerProof(row)).toBeNull();
  });

  const sessionMessage = {
    role: "assistant",
    metadata: {
      source: "nexus",
      laneOwner: "triage",
      projection: "live-aggregate",
      markdownSettled: true,
      nexusSession: { messageId: "msg_41", boundAgent: true },
    },
  };

  it("accepts the lane's agent's settled message in its own session lane, once the lane marks it bound", () => {
    expect(listItemAnswerProof(sessionMessage)).toEqual({ messageId: "msg_41" });
    // The same words read back from the recording.
    const { projection: _projection, ...recorded } = sessionMessage.metadata;
    expect(listItemAnswerProof({ role: "assistant", metadata: { ...recorded, nexusSession: { messageId: "step-1:0", boundAgent: true, recorded: true } } }))
      .toEqual({ messageId: "step-1:0" });
  });

  it("refuses a session row that is not proved: unsettled, unbound, streaming, the operator's, no id, or carrying bus metadata", () => {
    const meta = sessionMessage.metadata;
    const refused = [
      { ...sessionMessage, role: "user" },
      { ...sessionMessage, streaming: true },
      { ...sessionMessage, metadata: { ...meta, markdownSettled: undefined } },
      { ...sessionMessage, metadata: { ...meta, projection: undefined } },
      { ...sessionMessage, metadata: { ...meta, laneOwner: undefined } },
      { ...sessionMessage, metadata: { ...meta, nexusSession: { messageId: "msg_41" } } },
      { ...sessionMessage, metadata: { ...meta, nexusSession: { messageId: "", boundAgent: true } } },
      { ...sessionMessage, metadata: { ...meta, author: agentPost.metadata.author } },
      { ...sessionMessage, metadata: { ...meta, nexus: agentPost.metadata.nexus } },
      { ...sessionMessage, metadata: { ...meta, recordingEvidence: {} } },
      { ...sessionMessage, metadata: { ...meta, source: "pact" } },
    ];
    for (const row of refused) expect(listItemAnswerProof(row)).toBeNull();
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
