// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChatInput } from "@/ports/chat/ChatPort";
import type { ChatContract } from "@/ui/workbench/contracts";
import type { ChatItemReply } from "./chatQuotes";
import { useChatQuotes, withChatQuotes, type ChatQuotePayload } from "./useChatQuotes";

function makeContract(
  submit: (input: ChatInput) => Promise<void> | void,
  rows: unknown[] = [],
): ChatContract {
  return {
    core: {
      identity: {
        chatId: "chat-triage",
        sourceKey: "src-1",
        sourceKeyNow: () => "src-1",
        messageAction: "quote",
      },
      lifecycle: { status: "ready", ready: true, inFlight: false, bootError: null },
      transcript: { rows, loading: false },
      composer: {
        placeholder: "",
        readonly: false,
        submit,
      },
    },
    addOns: {
      attachments: { available: false, kinds: [] },
      commands: { available: false, items: [] },
      profile: { available: false },
      telemetry: { available: false },
      subagents: { available: false, items: [] },
      history: { available: false },
      queue: { available: false, pendingMessages: [] },
      custom: [],
    },
  } as unknown as ChatContract;
}

function makeItem(instance: string, answer: string): ChatItemReply {
  return {
    id: `id-${instance}`,
    instance,
    revision: 1,
    rowId: "row-1",
    messageId: "m1",
    start: 0,
    end: 25,
    label: "1",
    quote: {
      id: `q-${instance}`,
      rowId: "row-1",
      text: "It's stuck at its limits",
      author: "triage",
      authorKind: "agent",
      timestamp: Date.UTC(2026, 11, 16, 4, 32),
      messageId: "m1",
      where: null,
    },
    answer,
  };
}

describe("quote double-send race", () => {
  it("prevents overlapping submits from sending the same quote item twice and restores on error", async () => {
    const sentTexts: string[] = [];
    let resolveFirst!: () => void;
    let rejectNext = false;
    const base = makeContract(async (input) => {
      sentTexts.push(input.text);
      if (rejectNext) throw new Error("network boom");
      if (sentTexts.length === 1) {
        await new Promise<void>((r) => {
          resolveFirst = r;
        });
      }
    });

    let items: ChatItemReply[] = [makeItem("inst-1", "limit it to 1024 mb")];
    const owner = "chat-triage\u0000src-1";
    const wrapped = withChatQuotes(
      base,
      () => ({
        quoteOwner: owner,
        quotes: [],
        replyOwner: null,
        replyInstance: null,
        replyTarget: null,
        itemOwner: owner,
        items,
      }),
      (sent: ChatQuotePayload) => {
        const cleared = new Map(sent.items.map((i) => [i.instance, i.revision]));
        items = items.filter((i) => cleared.get(i.instance) !== i.revision);
      },
    );

    expect(wrapped.core.composer.hasPendingContent?.()).toBe(true);

    // 1. Overlapping submit while first send is in flight must not re-capture the item.
    const p1 = wrapped.core.composer.submit({ text: "" });
    expect(wrapped.core.composer.hasPendingContent?.()).toBe(false);
    await wrapped.core.composer.submit({ text: "" });
    expect(sentTexts).toEqual([
      expect.stringContaining("limit it to 1024 mb"),
      "",
    ]);
    resolveFirst();
    await p1;
    expect(wrapped.core.composer.hasPendingContent?.()).toBe(false);

    // 2. Failed send restores the item so retry works.
    items = [makeItem("inst-2", "retry answer")];
    rejectNext = true;
    await expect(wrapped.core.composer.submit({ text: "" })).rejects.toThrow("network boom");
    expect(wrapped.core.composer.hasPendingContent?.()).toBe(true);
  });

  it("synchronously clears live.current in useChatQuotes before React commits so immediate back-to-back submits cannot duplicate", async () => {
    const sentTexts: string[] = [];
    const rows = [
      {
        id: "row-1",
        kind: "message" as const,
        role: "assistant" as const,
        content: "- It's stuck at its limits",
        timestamp: Date.UTC(2026, 11, 16, 4, 32),
        metadata: {
          author: { id: "a_triage", name: "triage", kind: "agent" },
          nexus: { mode: "session", target: "triage", messageId: "m1" },
        },
      },
    ];
    const base = makeContract(async (input) => {
      if (input.text.trim()) sentTexts.push(input.text);
    }, rows);
    let latest!: ReturnType<typeof useChatQuotes>;

    function Harness() {
      latest = useChatQuotes({
        contract: base,
        focusComposer: vi.fn(),
        revealRow: vi.fn(),
      });
      return null;
    }

    render(<Harness />);

    act(() => {
      latest.addQuote("row-1", "It's stuck at its limits");
    });

    expect(latest.quotes).toHaveLength(1);

    // First submit resolves and calls clearSent; WITHOUT waiting for a React render,
    // a second immediate submit must not re-attach the already-sent quote.
    await act(async () => {
      await latest.quotedContract.core.composer.submit({ text: "limit it to 1024 mb" });
      await latest.quotedContract.core.composer.submit({ text: "second message" });
    });

    expect(sentTexts).toHaveLength(2);
    expect(sentTexts[0]).toContain("It's stuck at its limits");
    expect(sentTexts[0]).toContain("limit it to 1024 mb");
    expect(sentTexts[1]).toBe("second message");
  });

  it("preserves in-flight quote guard across mid-send contract re-renders in useChatQuotes", async () => {
    const sentTexts: string[] = [];
    let resolveFirst!: () => void;
    const rows = [
      {
        id: "row-1",
        kind: "message" as const,
        role: "assistant" as const,
        content: "- It's stuck at its limits",
        timestamp: Date.UTC(2026, 11, 16, 4, 32),
        metadata: {
          author: { id: "a_triage", name: "triage", kind: "agent" },
          nexus: { mode: "session", target: "triage", messageId: "m1" },
        },
      },
    ];
    const submitFn = async (input: ChatInput) => {
      sentTexts.push(input.text);
      if (sentTexts.length === 1) {
        await new Promise<void>((r) => {
          resolveFirst = r;
        });
      }
    };
    let latest!: ReturnType<typeof useChatQuotes>;

    function Harness({ contract }: { contract: ChatContract }) {
      latest = useChatQuotes({
        contract,
        focusComposer: vi.fn(),
        revealRow: vi.fn(),
      });
      return null;
    }

    const { rerender } = render(<Harness contract={makeContract(submitFn, rows)} />);

    act(() => {
      latest.addQuote("row-1", "It's stuck at its limits");
    });
    expect(latest.quotes).toHaveLength(1);

    // Start first submit (stays pending), then immediately re-render with a fresh contract object
    // (as happens in live ChatPanel on optimistic queue/lifecycle updates).
    const firstPromise = latest.quotedContract.core.composer.submit({ text: "first" });
    rerender(<Harness contract={makeContract(submitFn, rows)} />);

    // Second overlapping submit on the newly memoized quotedContract must NOT re-attach the quote.
    await act(async () => {
      await latest.quotedContract.core.composer.submit({ text: "second" });
      resolveFirst();
      await firstPromise;
    });

    expect(sentTexts).toHaveLength(2);
    expect(sentTexts[0]).toContain("It's stuck at its limits");
    expect(sentTexts[0]).toContain("first");
    expect(sentTexts[1]).toBe("second");
  });
});
