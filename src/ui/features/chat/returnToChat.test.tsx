// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { ChatContract } from "@/ui/workbench/contracts";
import { beginMovement, clearMovements } from "@/ui/workbench/routing/panelDragSignals";
import { LAYOUT_SURFACE_CLOSED_EVENT } from "@/stores/workbench/layout/surfaceReveal";
import { ChatPanel } from "./ChatPanel";
import { ChatTranscriptSkeleton } from "./ChatTranscriptSkeleton";
import { LensMessageView } from "./lens-copilot/components/LensMessageView";
import type { LensChatViewModel } from "./lens-copilot/adapters/chatContractAdapter";
import { moveReadingPosition } from "./lens-copilot/components/chatReadingPosition";
import { chatStillKey, forgetChatStills, keptChatStill } from "./keptChatStills";

vi.mock("@/stores/userActions", () => ({ surfaceUserActionError: vi.fn() }));

const says = (chat: string, count = 4) => Array.from({ length: count }, (_, at) => ({
  id: `${chat}-${at}`, kind: "message" as const, role: at % 2 ? "assistant" as const : "user" as const,
  content: `${chat} line ${at + 1}`, timestamp: 1_700_000_000_000 + at * 1000,
}));

type Row = ReturnType<typeof says>[number] & { metadata?: Record<string, unknown> };

function contract(chatId: string, messages: Row[]): ChatContract {
  return {
    core: {
      identity: { chatId, sessionId: `session-${chatId}`, presentation: "session", scope: "operator" },
      lifecycle: { ready: true, inFlight: false, bootError: null },
      transcript: { rows: messages, messages, toolCalls: [], suggestions: [] },
      composer: { readonly: false, draft: "", submit: async () => {}, stop: async () => {} },
    },
    addOns: { tools: { available: false, toolCalls: [] }, history: { available: false, reason: "test" }, profile: { available: false }, custom: {} },
  } as unknown as ChatContract;
}

const tab = (chat: string, children: ReactNode) =>
  <div key={chat} data-surface-frame="tile" data-surface-id={`tab-${chat}`}>{children}</div>;
const drawn = (chat: string, rows: Row[] = says(chat)) => tab(chat,
  <ChatPanel contract={contract(chat, rows)} stillSeenAs="keeper" transcriptPaintKey={chat} composer={<textarea aria-label="Message" />} />);
const loading = (chat: string) => tab(chat,
  <ChatPanel contract={contract(chat, [])} stillSeenAs="keeper" transcriptReady={false} composer={<textarea aria-label="Message" />}
    transcriptFallback={<ChatTranscriptSkeleton className="lens-chat-shell-history" />} />);
const files = <p>Files</p>;

let height = 600;
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const still = () => document.querySelector<HTMLElement>(".lens-chat-still");
const list = () => document.querySelector<HTMLElement>("[data-lens-copilot-messages]");
const placeholder = () => screen.queryByTestId("chat-transcript-skeleton");

/** Opens a chat, waits until it stands, and goes to another page. */
async function visit(view: ReturnType<typeof render>, chat: string) {
  view.rerender(drawn(chat));
  await pass(700);
  await pass(300);
  expect(still()).toBeNull();
  view.rerender(files);
}

// Loaded with the first message otherwise, which would then be waited for.
beforeAll(async () => { await import("./rendering/StreamdownMarkdown"); });

beforeEach(() => {
  height = 600;
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => height);
});

afterEach(() => {
  cleanup();
  clearMovements();
  forgetChatStills();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows a chat one comes back to as it stood, without a placeholder and without a fade", async () => {
  const view = render(files);
  await visit(view, "alpha");
  view.rerender(loading("alpha"));
  expect(still()?.textContent).toContain("alpha line 4");
  expect(still()?.hasAttribute("inert")).toBe(true);
  expect(still()?.querySelector("[data-chat-row-id], [data-reading-row], [data-lens-copilot-messages]")).toBeNull();
  expect(placeholder()).toBeNull();
  // The rows are built out of sight, and take its place in one picture.
  view.rerender(drawn("alpha", says("alpha", 6)));
  await pass(32);
  expect(still()).not.toBeNull();
  expect(placeholder()).toBeNull();
  await pass(100);
  expect(still()).toBeNull();
  expect(list()?.textContent).toContain("alpha line 6");
  expect(document.querySelector("[data-covered], [data-transcript-reveal]")).toBeNull();
  expect(screen.queryByTestId("chat-transcript-skeleton-exit")).toBeNull();
});

it("never shows one chat in the place of another", async () => {
  const view = render(files);
  await visit(view, "alpha");
  view.rerender(loading("beta"));
  expect(still()).toBeNull();
  expect(document.body.textContent).not.toContain("alpha");
  expect(placeholder()).not.toBeNull();
  expect(chatStillKey("alpha", "one")).not.toBe(chatStillKey("alpha", "another"));
});

const seen = (by: string | null | undefined, rows: Row[] | null) => tab("alpha",
  <ChatPanel contract={contract("alpha", rows ?? [])} stillSeenAs={by} transcriptPaintKey={rows ? "alpha" : undefined}
    transcriptReady={rows !== null} composer={<textarea aria-label="Message" />}
    transcriptFallback={rows ? undefined : <ChatTranscriptSkeleton className="lens-chat-shell-history" />} />);

it("shows the still of a chat only to the person who saw it, also when the chat is opened anew", async () => {
  const view = render(files);
  const leave = async (by: string | null) => { view.rerender(seen(by, says("alpha"))); await pass(1000); view.rerender(files); };
  await leave("keeper");
  for (const other of ["visitor", null]) {
    view.rerender(seen(other, null));
    expect(still()).toBeNull();
    expect(document.body.textContent).not.toContain("alpha line");
    expect(placeholder()).not.toBeNull();
    view.rerender(files);
  }
  view.rerender(seen("keeper", null));
  expect(still()?.textContent).toContain("alpha line 4");
  view.rerender(files);
  // Nobody is proven: nothing is kept either.
  forgetChatStills();
  await leave(null);
  view.rerender(seen("keeper", null));
  expect(still()).toBeNull();
});

it("neither takes nor shows a still in a panel that does not say whose view it is", async () => {
  const view = render(files);
  // The panel of a chat that is offline or being connected again: one tab, first one person and then another.
  view.rerender(seen(undefined, says("alpha")));
  await pass(1000);
  view.rerender(files);
  for (const by of [undefined, "visitor", "keeper"]) {
    view.rerender(seen(by, null));
    expect(still()).toBeNull();
    expect(document.body.textContent).not.toContain("alpha line");
    view.rerender(files);
  }
  // What was kept while the view was proven does not reach such a panel either.
  view.rerender(seen("keeper", says("alpha")));
  await pass(1000);
  view.rerender(files);
  view.rerender(seen(undefined, null));
  expect(still()).toBeNull();
  expect(document.body.textContent).not.toContain("alpha line");
});

it("takes the still away in the same picture in which somebody else looks at the open chat", async () => {
  for (const next of ["visitor", null]) {
    const view = render(files);
    view.rerender(seen("keeper", says("alpha")));
    await pass(1000);
    view.rerender(files);
    view.rerender(seen("keeper", null));
    expect(still()).not.toBeNull();
    view.rerender(seen(next, null));
    expect(still()).toBeNull();
    expect(document.body.textContent).not.toContain("alpha line");
    // And it does not come back with the first person, in this visit.
    view.rerender(seen("keeper", null));
    expect(still()).toBeNull();
    view.unmount();
    forgetChatStills();
  }
});

it("keeps no still of a panel in which the person changed while its rows stood", async () => {
  const view = render(files);
  view.rerender(seen("keeper", says("alpha")));
  await pass(1000);
  view.rerender(seen("visitor", says("alpha")));
  await pass(1000);
  view.rerender(files);
  view.rerender(seen("visitor", null));
  expect(still()).toBeNull();
});

it("keeps the last three chats, and none for longer than ten minutes", async () => {
  const view = render(files);
  for (const chat of ["one", "two", "three", "four"]) await visit(view, chat);
  expect(["one", "two", "three", "four"].map(chat => keptChatStill(chatStillKey(chat, "keeper")) !== null)).toEqual([false, true, true, true]);
  await pass(10 * 60_000);
  expect(keptChatStill(chatStillKey("four", "keeper"))).toBeNull();
});

it("forgets a chat whose tab is closed, behind another page or in front", async () => {
  const view = render(files);
  const close = () => window.dispatchEvent(new CustomEvent(LAYOUT_SURFACE_CLOSED_EVENT, { detail: { surface: { id: "tab-alpha" } } }));
  await visit(view, "alpha");
  close();
  expect(keptChatStill(chatStillKey("alpha", "keeper"))).toBeNull();
  view.rerender(drawn("alpha"));
  await pass(400);
  close();
  view.rerender(files);
  expect(keptChatStill(chatStillKey("alpha", "keeper"))).toBeNull();
});

it("forgets every chat when the window or the look changes, and takes none of another size", async () => {
  const view = render(files);
  for (const change of ["resize", "lens:appearance-changed"]) {
    await visit(view, "alpha");
    window.dispatchEvent(new Event(change));
    expect(keptChatStill(chatStillKey("alpha", "keeper"))).toBeNull();
  }
  await pass(400);
  await visit(view, "alpha");
  height = 500;
  view.rerender(loading("alpha"));
  expect(still()).toBeNull();
  expect(placeholder()).not.toBeNull();
});

it("does not keep a chat that was still being built", async () => {
  const view = render(drawn("alpha"));
  view.rerender(files);
  expect(keptChatStill(chatStillKey("alpha", "keeper"))).toBeNull();
});

it("builds the rows after the glide of the rail, and never waits for its end longer than a moment", async () => {
  const view = render(files);
  await visit(view, "alpha");
  const over = beginMovement();
  view.rerender(drawn("alpha"));
  const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
  await pass(100);
  expect(list()).toBeNull();
  // One writes meanwhile, in the box that stays.
  box.focus();
  box.value = "typed";
  act(() => over());
  expect(list()).not.toBeNull();
  expect(screen.getByLabelText("Message")).toBe(box);
  expect([document.activeElement === box, box.value]).toEqual([true, "typed"]);
  await pass(100);
  view.rerender(files);
  beginMovement();
  view.rerender(drawn("alpha"));
  await pass(240);
  expect(list()).toBeNull();
  await pass(40);
  expect(list()).not.toBeNull();
});

it("shows what one sends at once, also while the rail glides", async () => {
  const view = render(files);
  await visit(view, "alpha");
  beginMovement();
  view.rerender(drawn("alpha"));
  expect(list()).toBeNull();
  view.rerender(drawn("alpha", [...says("alpha"), { ...says("mine", 1)[0]!, metadata: { outgoingStatus: "sending" } }]));
  expect(still()).toBeNull();
  expect(list()?.textContent).toContain("mine line 1");
});

it("lets go of the still when the rows never come", async () => {
  const view = render(files);
  await visit(view, "alpha");
  view.rerender(loading("alpha"));
  await pass(4100);
  expect(still()).toBeNull();
  expect(placeholder()).not.toBeNull();
});

it("fetches the page with the place one read at while the still shows that place, and not otherwise", async () => {
  moveReadingPosition(JSON.stringify([undefined, "session", "far"]), { rowId: "older", offset: 0, message: { id: "older", offset: 0 } }, "older");
  const loadBefore = vi.fn(() => new Promise<void>(done => { setTimeout(done, 10); }));
  const rows = says("far");
  const model = {
    chatId: "far", sessionId: "session", ready: true, readonly: false, inFlight: false, bootError: null, rows, messages: rows,
    suggestions: [], toolCalls: [], draft: "", canRewind: false, listRewindSnapshots: async () => [],
    pagination: { hasBefore: true, loadingBefore: false, loadBefore },
  } as unknown as LensChatViewModel;
  const view = render(<LensMessageView viewModel={model} underStill />);
  const searches = () => list()!.hasAttribute("data-transcript-restoring");
  for (let page = 0; page < 3; page += 1) await pass(10);
  expect(loadBefore).toHaveBeenCalledTimes(4);
  expect(searches()).toBe(true);
  // The still is gone: what is there has to do.
  view.rerender(<LensMessageView viewModel={model} />);
  await pass(20);
  expect(searches()).toBe(false);
  expect(loadBefore).toHaveBeenCalledTimes(4);
});
