// @vitest-environment jsdom
// Quoting from a transcript into the chat bar, through the real ChatPanel and
// the real composer (the transcript renderer is replaced by plain marked rows).
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { startTransition, Suspense, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatStreamRow } from "@/lib/types";
import type { ChatContract } from "@/ui/workbench/contracts";

vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => null }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: vi.fn().mockResolvedValue({ groups: [] }) }),
}));
vi.mock("@/stores/userActions", () => ({
  fireUserAction: (action: () => unknown) => action(),
  surfaceUserActionError: vi.fn(),
}));
vi.mock("../FooterStatusBar", () => ({ FooterStatusBar: () => null }));
const seen = vi.hoisted(() => ({ actions: new Set<unknown>(), jumps: new Set<unknown>() }));
vi.mock("../lens-copilot", async () => {
  const { useContext } = await import("react");
  const { ChatRowActionsContext } = await import("./chatReplies");
  const { ChatQuoteNavigationContext } = await import("./ChatQuoteCards");
  return { LensChatHistory: ({ contract }: { contract: ChatContract }) => {
    const actions = useContext(ChatRowActionsContext);
    seen.actions.add(actions);
    seen.jumps.add(useContext(ChatQuoteNavigationContext));
    return (
    <section data-testid="transcript">
      <button onClick={() => void actions.resendMessage?.("again")}>Row resend</button>
      <button onClick={() => void actions.retryOutgoing?.("r1")}>Row retry</button>
      <button onClick={() => void actions.dismissOutgoing?.("r1")}>Row dismiss</button>
      {contract.core.transcript.rows.map((row) =>
        row.kind === "message" ? (
          <div className="lens-chat-row" data-chat-row-id={row.id} key={row.id}>
            <p data-testid={`words-${row.id}`}>{row.content}</p>
            <a data-testid={`link-${row.id}`} href="https://example.com">
              link
            </a>
          </div>
        ) : (
          <div data-testid={`tools-${row.id}`} key={row.id}>
            tool output
          </div>
        ),
      )}
    </section>
    );
  } };
});

import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatPanel } from "../ChatPanel";
import { ComposerInput } from "../composer/ComposerInput";
import type { ChatRowActionsContextValue } from "./chatReplies";

const AT = Date.UTC(2026, 10, 23, 6, 2, 11);

const ROWS: ChatStreamRow[] = [
  {
    kind: "message",
    id: "r1",
    role: "assistant",
    content: "the stall is a queue deadlock on same-second sends",
    timestamp: AT,
    metadata: {
      author: { id: "s_fixer", name: "fixer", kind: "agent" },
      nexus: { mode: "thread", target: "nexus-dev", messageId: "m_4079e6ae" },
    },
  },
  {
    kind: "message",
    id: "r2",
    role: "user",
    content: "can you prove it?",
    timestamp: AT + 60_000,
    metadata: {
      author: { id: "host", name: "host", kind: "human" },
      nexus: { mode: "thread", target: "nexus-dev", messageId: "m_2" },
    },
  },
  { kind: "tool_call_group", id: "g1", calls: [] },
];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  vi.unstubAllGlobals();
});

function mount({
  submit = vi.fn(),
  composer = true,
}: { submit?: (input: { text: string }) => unknown; composer?: boolean } = {}) {
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "thread:nexus-dev", scope: "primary" },
    transcript: { rows: ROWS, messages: [] },
    composer: { inFlight: false, submit: submit as never },
  });
  const view = render(
    <ChatPanel contract={contract} composer={composer ? <ComposerInput /> : undefined} />,
  );
  return { ...view, submit };
}

function select(rowId: string, start: number, end: number, endRowId = rowId, endOffset = end) {
  const from = screen.getByTestId(`words-${rowId}`).firstChild!;
  const to = screen.getByTestId(`words-${endRowId}`).firstChild!;
  const range = document.createRange();
  range.setStart(from, start);
  range.setEnd(to, endRowId === rowId ? end : endOffset);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

function words(rowId: string): HTMLElement {
  return screen.getByTestId(`words-${rowId}`);
}

it("hands the turns the same actions while an answer grows, and they send with the chat of the moment", () => {
  seen.actions.clear();
  seen.jumps.clear();
  const sends = [vi.fn(), vi.fn(), vi.fn()];
  const panel = (at: number) => (
    <ChatPanel
      contract={createChatPlaneContract().buildConversation({
        identity: { chatId: "dm:fixer", scope: "primary" },
        transcript: { rows: [...ROWS, { ...ROWS[0]!, id: "r3", content: "and ".repeat(at + 1) } as ChatStreamRow], messages: [] },
        composer: { inFlight: true, submit: sends[at]! },
      })}
      composer={<ComposerInput />}
    />
  );
  const view = render(panel(0));
  seen.actions.clear();
  seen.jumps.clear();
  view.rerender(panel(1));
  view.rerender(panel(2));
  expect([seen.actions.size, seen.jumps.size]).toEqual([1, 1]);
  void ([...seen.actions][0] as ChatRowActionsContextValue).resendMessage?.("again");
  expect(sends.map((send) => send.mock.calls.length)).toEqual([0, 0, 1]);
});

it("keeps the buttons of the chat on screen while the next one is still being prepared", async () => {
  const chats = [0, 1].map(() => ({ submit: vi.fn(), retryOutgoing: vi.fn(), dismissOutgoing: vi.fn() }));
  const never = new Promise<never>(() => {});
  let prepared = false;
  let move!: (at: number) => void;
  function Later({ at }: { at: number }) {
    if (at) { prepared = true; throw never; }
    return null;
  }
  function Chats() {
    const [at, setAt] = useState(0);
    move = setAt;
    return (
      <Suspense fallback={null}>
        <ChatPanel
          contract={createChatPlaneContract().buildConversation({
            identity: { chatId: "dm:fixer", sourceKey: `gateway-${at}`, scope: "primary" },
            transcript: { rows: ROWS, messages: [] },
            composer: { inFlight: true, ...chats[at]! },
          })}
          composer={<ComposerInput />}
        />
        <Later at={at} />
      </Suspense>
    );
  }
  render(<Chats />);
  await act(async () => startTransition(() => move(1)));
  expect(prepared).toBe(true);
  for (const name of ["Row resend", "Row retry", "Row dismiss"]) fireEvent.click(screen.getByText(name));
  expect(chats.map((chat) => Object.values(chat).map((call) => call.mock.calls.length))).toEqual([[1, 1, 1], [0, 0, 0]]);
});

it("cannot use an open Quote menu from the old visit when a new source reuses the row ID", async () => {
  let source = "gateway-a";
  const submit = vi.fn();
  const panel = () => (
    <ChatPanel
      contract={createChatPlaneContract().buildConversation({
        identity: { chatId: "dm:fixer", scope: "primary", sourceKey: source, sourceKeyNow: () => source },
        transcript: { rows: ROWS, messages: [] },
        composer: { submit },
      })}
      composer={<ComposerInput />}
    />
  );
  const view = render(panel());
  select("r1", 0, 9);
  rightClick(words("r1"));
  await screen.findByRole("menuitem", { name: "Quote" });
  source = "gateway-b";
  view.rerender(panel());
  expect(screen.queryByRole("menuitem", { name: "Quote" })).toBeNull();
  expect(screen.getByRole("menuitem", { name: "Copy" })).toBeTruthy();
  expect(screen.queryByRole("list", { name: "Quotes" })).toBeNull();
});

it("cannot repick or send a quote from retained rows when the source changes before repaint", async () => {
  let source = "gateway-a";
  const submit = vi.fn();
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "dm:fixer", scope: "primary", sourceKey: source, sourceKeyNow: () => source },
    transcript: { rows: ROWS, messages: [] },
    composer: { submit },
  });
  render(<ChatPanel contract={contract} composer={<ComposerInput />} />);
  rightClick(words("r1"));
  await choose("Quote message");
  expect(screen.getByRole("list", { name: "Quotes" }).textContent).toContain("queue deadlock");

  source = "gateway-b";
  // React still has A's transcript. The click checks the live source instead
  // of trusting the retained DOM. Sending must drop the pending A quote too.
  rightClick(words("r2"));
  await choose("Quote message");
  expect(screen.queryByRole("list", { name: "Quotes" })?.textContent).not.toContain("can you prove it");
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "plain text" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(submit).toHaveBeenCalledExactlyOnceWith({ text: "plain text" });
});

function rightClick(element: Element) {
  fireEvent.contextMenu(element, { button: 2, clientX: 40, clientY: 40 });
}

async function choose(name: string) {
  fireEvent.click(await screen.findByRole("menuitem", { name }));
}

function draftBox(): HTMLTextAreaElement {
  return screen.getByRole("textbox") as HTMLTextAreaElement;
}

describe("quoting from the transcript", () => {
  it("quotes selected words inside one message, with the message's metadata, keeping the typed draft", async () => {
    const { submit } = mount();
    fireEvent.change(draftBox(), { target: { value: "my half-typed reply" } });
    select("r1", 4, 9); // "stall"
    rightClick(words("r1"));
    expect(await screen.findByRole("menuitem", { name: "Copy" })).toBeTruthy();
    await choose("Quote");

    const chip = await screen.findByRole("listitem");
    expect(chip.textContent).toContain("fixer");
    expect(chip.textContent).toContain("stall");
    expect(draftBox().value).toBe("my half-typed reply");
    await waitFor(() => expect(document.activeElement).toBe(draftBox()));

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect((submit as ReturnType<typeof vi.fn>).mock.calls[0]![0].text).toBe(
      [
        "> Quoting fixer in #nexus-dev, 2026-11-23 06:02 UTC, message m_4079e6ae:",
        "> stall",
        "",
        "my half-typed reply",
      ].join("\n"),
    );
    await waitFor(() => expect(screen.queryByRole("listitem")).toBeNull());
  });

  it("offers Quote message with no selection and sends the whole message", async () => {
    const { submit } = mount();
    rightClick(words("r2"));
    await choose("Quote message");
    const chip = await screen.findByRole("listitem");
    expect(chip.textContent).toContain("host");
    fireEvent.change(draftBox(), { target: { value: "yes" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect((submit as ReturnType<typeof vi.fn>).mock.calls[0]![0].text).toBe(
      "> Quoting host in #nexus-dev, 2026-11-23 06:03 UTC, message m_2:\n> can you prove it?\n\nyes",
    );
  });

  it("refuses a selection that spans two messages (Quote is disabled, Copy stays)", async () => {
    mount();
    select("r1", 4, 0, "r2", 7);
    rightClick(words("r2"));
    const quote = await screen.findByRole("menuitem", { name: "Quote" });
    expect(quote.getAttribute("data-disabled")).not.toBeNull();
    expect(screen.getByRole("menuitem", { name: "Copy" }).getAttribute("data-disabled")).toBeNull();
    fireEvent.click(quote);
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  it("keeps several quotes in order and removes one with its x", async () => {
    const { submit } = mount();
    rightClick(words("r1"));
    await choose("Quote message");
    rightClick(words("r2"));
    await choose("Quote message");
    expect((await screen.findAllByRole("listitem")).map((chip) => chip.textContent?.slice(0, 5))).toEqual([
      "Ffixe",
      "Hhost",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Remove quote from fixer" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    fireEvent.change(draftBox(), { target: { value: "ok" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    const sent = (submit as ReturnType<typeof vi.fn>).mock.calls[0]![0].text as string;
    expect(sent).not.toContain("fixer");
    expect(sent.startsWith("> Quoting host")).toBe(true);
  });

  it("keeps the quotes when the send fails, and leaves them off a slash command", async () => {
    const submit = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    mount({ submit });
    rightClick(words("r1"));
    await choose("Quote message");
    fireEvent.change(draftBox(), { target: { value: "first try" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);

    fireEvent.change(draftBox(), { target: { value: "/compact" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1]![0].text).toBe("/compact");
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("leaves links, non-message rows and chats without a chat bar to their own right-click", async () => {
    mount();
    const link = screen.getByTestId("link-r1");
    const linkEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    link.dispatchEvent(linkEvent);
    expect(linkEvent.defaultPrevented).toBe(false);
    rightClick(screen.getByTestId("tools-g1"));
    expect(screen.queryByRole("menu")).toBeNull();
    cleanup();

    mount({ composer: false });
    const text = words("r1");
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    text.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens from the keyboard menu while words in a message are selected", async () => {
    mount();
    select("r1", 4, 9);
    const keyboard = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 0 });
    document.body.dispatchEvent(keyboard);
    expect(keyboard.defaultPrevented).toBe(true);
    await choose("Quote");
    expect((await screen.findByRole("listitem")).textContent).toContain("stall");
  });

  it("never opens from the keyboard inside the chat bar", () => {
    mount();
    select("r1", 4, 9);
    const keyboard = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 0 });
    draftBox().dispatchEvent(keyboard);
    expect(keyboard.defaultPrevented).toBe(false);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
