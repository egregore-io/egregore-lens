// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatStreamRow } from "@/lib/types";
import type { ChatContract, ControlRequestContract } from "@/ui/workbench/contracts";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatPanel } from "../ChatPanel";
import { Composer } from "../composer/Composer";
import { describeDesigns } from "@/testing/composerDesigns";
import { ComposerInput } from "../composer/ComposerInput";
import { AuxNoticeStrip } from "../composer/AuxNoticeStrip";
import { ChatListItemRepliesContext } from "./ListItemReply";
import { useContext } from "react";

vi.mock("@/runtime", () => ({
  useLensRuntimeOptional: () => null,
}));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: vi.fn().mockResolvedValue({ groups: [] }),
  }),
}));
vi.mock("@/stores/userActions", () => ({
  fireUserAction: (action: () => unknown) => action(),
  runUserAction: (action: () => unknown) => Promise.resolve(action()),
  surfaceUserActionError: vi.fn(),
}));
vi.mock("../FooterStatusBar", () => ({ FooterStatusBar: () => null }));
vi.mock("../lens-copilot", () => ({
  LensChatHistory: ({ contract }: { contract: ChatContract }) => {
    const itemReplies = useContext(ChatListItemRepliesContext);
    return (
      <section data-testid={`transcript-${contract.core.identity.chatId}`}>
        {contract.core.transcript.rows.map((row) =>
          row.kind === "message" ? (
            <div className="lens-chat-row" data-chat-row-id={row.id} key={row.id}>
              <p data-testid={`words-${contract.core.identity.chatId}-${row.id}`}>
                {row.content}
              </p>
              {itemReplies.enabled && row.id === "r-list" ? (
                <>
                  <button
                    type="button"
                    aria-label={`Reply item 1 (${contract.core.identity.chatId})`}
                    onClick={(event) =>
                      itemReplies.add(event.currentTarget, "m_list", {
                        start: 1,
                        end: 1,
                        depth: 1,
                        marker: "1.",
                        text: "1. **First** option",
                      })
                    }
                  >
                    Reply 1
                  </button>
                  <button
                    type="button"
                    aria-label={`Reply item 2 (${contract.core.identity.chatId})`}
                    onClick={(event) =>
                      itemReplies.add(event.currentTarget, "m_list", {
                        start: 2,
                        end: 2,
                        depth: 1,
                        marker: "2.",
                        text: "2. Second option",
                      })
                    }
                  >
                    Reply 2
                  </button>
                </>
              ) : null}
            </div>
          ) : null,
        )}
      </section>
    );
  },
}));

const AT = Date.UTC(2026, 10, 23, 6, 2, 11);

function makeRows(channelName: string): ChatStreamRow[] {
  return [
    {
      kind: "message",
      id: "r1",
      role: "assistant",
      content: `hello from ${channelName}`,
      timestamp: AT,
      metadata: {
        author: { id: "s_fixer", name: "fixer", kind: "agent" },
        nexus: { mode: "thread", target: channelName, messageId: "m_1" },
      },
    },
    {
      kind: "message",
      id: "r-list",
      role: "assistant",
      content: "1. **First** option\n2. Second option",
      timestamp: AT + 10_000,
      metadata: {
        source: "nexus",
        author: { id: "s_fixer", name: "fixer", kind: "agent", harness: "claude" },
        nexus: {
          mode: "thread",
          target: channelName,
          messageId: "m_list",
          producerMessageId: "m_list",
          boundAgent: true,
        },
      },
    },
  ];
}

function makeContract({
  chatId,
  channelName = "nexus-dev",
  submit = vi.fn(),
  controlRequests,
  queuedText,
}: {
  chatId: string;
  channelName?: string;
  submit?: (input: { text: string }) => unknown;
  controlRequests?: ControlRequestContract[];
  queuedText?: string;
}) {
  return createChatPlaneContract().buildConversation({
    identity: {
      chatId,
      scope: "primary",
      sessionId: `sess-${chatId}`,
      sourceKey: `visit-${chatId}`,
    },
    transcript: { rows: makeRows(channelName), messages: [] },
    composer: { inFlight: false, submit: submit as never },
    addOns: {
      ...(controlRequests ? { controlRequests: { requests: controlRequests } } : {}),
      ...(queuedText
        ? {
            queue: {
              authority: "runtime" as const,
              pendingMessages: [
                {
                  id: "q-1",
                  commandId: "cmd-1",
                  content: queuedText,
                  timestamp: AT,
                  state: "queued" as const,
                },
              ],
            },
          }
        : {}),
    },
  });
}

async function quoteMessage(element: HTMLElement) {
  fireEvent.contextMenu(element, { button: 2, clientX: 40, clientY: 40 });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Quote message" }));
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    cb(0);
    return 1;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describeDesigns("ChatQuoteTray and ChatItemReplyTray consolidation inside AuxiliaryChatBar", (design) => {
  it("counts only answered items on Send, including edits made during an empty-text submit", async () => {
    let accept!: () => void;
    const submit = vi.fn(() => new Promise<void>(resolve => { accept = resolve; }));
    render(<ChatPanel contract={makeContract({ chatId: "one", submit })} composer={<Composer />} />);
    const badge = () => screen.getByRole("button", { name: "Send" }).querySelector(".lens-composer-reply-count");
    for (const n of [1, 2]) fireEvent.click(screen.getByLabelText(`Reply item ${n} (one)`));
    const [first, second] = screen.getAllByRole("textbox", { name: /^Your reply to/ });
    const answer = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
    answer(first!, "  ");
    expect(badge()).toBeNull();
    answer(second!, "yes");
    expect(badge()?.textContent).toBe("1");
    answer(first!, "no");
    expect(badge()?.textContent).toBe("2");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("**First**") }));
    answer(first!, "revised");
    accept();
    await waitFor(() => expect(badge()?.textContent).toBe("1"));
    fireEvent.click(screen.getByRole("button", { name: /Remove reply to 1/ }));
    expect(badge()).toBeNull();
  });

  it("renders quotes and item replies inside .lens-composer-auxbar with zero duplicate fallback seat, and advances Enter cleanly to composer", async () => {
    const submit = vi.fn();
    const { container } = render(
      <ChatPanel
        contract={makeContract({ chatId: "thread:one", submit })}
        composer={<Composer />}
      />,
    );

    // Add a quote via context menu.
    await quoteMessage(screen.getByTestId("words-thread:one-r1"));

    // Add two list item replies.
    fireEvent.click(
      screen.getByRole("button", { name: "Reply item 1 (thread:one)" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Reply item 2 (thread:one)" }),
    );

    const auxbar = container.querySelector(".lens-composer-auxbar") as HTMLElement;
    expect(auxbar).not.toBeNull();
    // Fallback seat outside AuxiliaryChatBar must NOT be rendered.
    expect(container.querySelector(".lens-chat-quote-tray-seat")).toBeNull();

    const quoteBand = within(auxbar).getByTestId("auxbar-quote-band");
    expect(within(quoteBand).getByRole("list", { name: "Quotes" })).toBeTruthy();
    expect(
      within(quoteBand).getByRole("list", { name: "Replies to list items" }),
    ).toBeTruthy();
    // Exactly one quote chip and two item reply rows (zero duplication).
    expect(container.querySelectorAll(".lens-chat-quote-chip")).toHaveLength(1);
    expect(container.querySelectorAll(".lens-chat-item-reply")).toHaveLength(2);

    // Enter advances from item 1 -> item 2 -> composer textarea (never trapped in item reply).
    const reply1 = within(quoteBand).getByRole("textbox", {
      name: "Your reply to 1. First option",
    }) as HTMLTextAreaElement;
    const reply2 = within(quoteBand).getByRole("textbox", {
      name: "Your reply to 2. Second option",
    }) as HTMLTextAreaElement;
    const composerBox = container.querySelector(".lens-composer-input") as HTMLTextAreaElement;

    reply1.focus();
    fireEvent.change(reply1, { target: { value: "ship 1" } });
    fireEvent.keyDown(reply1, { key: "Enter" });
    expect(document.activeElement).toBe(reply2);

    // Shift+Enter keeps newline and does not advance.
    fireEvent.keyDown(reply2, { key: "Enter", shiftKey: true });
    expect(document.activeElement).toBe(reply2);

    // Plain Enter on last item focuses composer textarea.
    fireEvent.change(reply2, { target: { value: "hold 2" } });
    fireEvent.keyDown(reply2, { key: "Enter" });
    expect(document.activeElement).toBe(composerBox);

    // Removing the quote chip returns focus cleanly to composerBox.
    fireEvent.click(
      within(quoteBand).getByRole("button", { name: "Remove quote from fixer" }),
    );
    expect(container.querySelectorAll(".lens-chat-quote-chip")).toHaveLength(0);
    expect(document.activeElement).toBe(composerBox);

    // Sending carries item replies through the quoted contract.
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0].text).toContain("ship 1");
    expect(submit.mock.calls[0]![0].text).toContain("hold 2");
    await waitFor(() => expect(container.querySelector(".lens-composer-reply-count")).toBeNull());
  });

  it("isolates quotes strictly across two mounted ChatPanel panes (different chatIds and same-chatId splits)", async () => {
    const { container } = render(
      <div>
        <div data-testid="pane-a">
          <ChatPanel
            contract={makeContract({ chatId: "thread:alpha", channelName: "alpha" })}
            composer={<Composer />}
          />
        </div>
        <div data-testid="pane-b">
          <ChatPanel
            contract={makeContract({ chatId: "thread:beta", channelName: "beta" })}
            composer={<Composer />}
          />
        </div>
        <div data-testid="pane-a-split">
          <ChatPanel
            contract={makeContract({ chatId: "thread:alpha", channelName: "alpha" })}
            composer={<Composer />}
          />
        </div>
      </div>,
    );

    const paneA = screen.getByTestId("pane-a");
    const paneB = screen.getByTestId("pane-b");
    const paneASplit = screen.getByTestId("pane-a-split");

    await quoteMessage(within(paneA).getByTestId("words-thread:alpha-r1"));

    // Only pane A's auxbar holds the quote; pane B and same-chatId split pane have none.
    expect(
      paneA.querySelectorAll(".lens-composer-auxbar .lens-chat-quote-chip"),
    ).toHaveLength(1);
    expect(paneA.querySelector(".lens-chat-quote-tray-seat")).toBeNull();
    expect(paneB.querySelectorAll(".lens-chat-quote-chip")).toHaveLength(0);
    expect(paneASplit.querySelectorAll(".lens-chat-quote-chip")).toHaveLength(0);
    expect(container.querySelectorAll(".lens-chat-quote-chip")).toHaveLength(1);
  });

  it("falls back to .lens-chat-quote-tray-seat when a custom composer does not mount AuxiliaryChatBar", async () => {
    const { container } = render(
      <ChatPanel
        contract={makeContract({ chatId: "thread:custom" })}
        composer={<ComposerInput />}
      />,
    );

    await quoteMessage(screen.getByTestId("words-thread:custom-r1"));

    expect(container.querySelector(".lens-composer-auxbar")).toBeNull();
    const fallbackSeat = container.querySelector(".lens-chat-quote-tray-seat");
    expect(fallbackSeat).not.toBeNull();
    expect(fallbackSeat?.querySelectorAll(".lens-chat-quote-chip")).toHaveLength(1);
  });

  it("orders bands inside .lens-composer-auxbar as Action Card -> Notice Strip -> Quote Band -> Durable Queue -> Composer", async () => {
    const req: ControlRequestContract = {
      id: "req-order",
      key: "lane:req-order",
      sessionId: "sess-thread:order",
      targetId: null,
      audience: "user",
      purpose: "tool_permission",
      instructions: "Run checks",
      placement: "dock",
      metadata: {},
      presentation: {
        kicker: "Agent · claude",
        title: "Bash: npm test",
        actionLabels: { once: "Allow once" },
        actionTones: { once: "primary" },
      },
      allowedActions: ["once"],
      respond: vi.fn(async () => {}),
      resolution: null,
    };

    const { container } = render(
      <ChatPanel
        contract={makeContract({
          chatId: "thread:order",
          controlRequests: [req],
          queuedText: "Queued follow-up",
        })}
        composer={
          <Composer
            noticeBand={
              <AuxNoticeStrip
                data-testid="order-notice"
                label="Compacting context"
              />
            }
          />
        }
      />,
    );

    await quoteMessage(screen.getByTestId("words-thread:order-r1"));

    const auxbar = container.querySelector(".lens-composer-auxbar") as HTMLElement;
    const actionCard = auxbar.querySelector("[data-aux-action-card]") as HTMLElement;
    const noticeStrip = within(auxbar).getByTestId("order-notice");
    const quoteBand = within(auxbar).getByTestId("auxbar-quote-band");
    const queue = within(auxbar).getByTestId("durable-command-queue");
    const composerShell = auxbar.querySelector(".lens-docked-composer") as HTMLElement;

    const follows = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

    expect(follows(actionCard, noticeStrip)).toBe(true);
    if (design === "framed") {
      // The reply stands in the box it belongs to, over the line to write on.
      expect(follows(noticeStrip, queue)).toBe(true);
      expect(follows(queue, composerShell)).toBe(true);
      expect(composerShell.contains(quoteBand)).toBe(true);
      expect(follows(quoteBand, composerShell.querySelector(".lens-composer-input")!)).toBe(true);
      return;
    }
    expect(follows(noticeStrip, quoteBand)).toBe(true);
    expect(follows(quoteBand, queue)).toBe(true);
    expect(follows(queue, composerShell)).toBe(true);
  });
});
