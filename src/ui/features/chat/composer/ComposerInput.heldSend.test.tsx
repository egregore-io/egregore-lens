// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const { mobile, mockSendMessage, mockSurfaceUserActionError } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let status: "connecting" | "connected" | "reconnecting" | "disconnected" = "connected";
  return {
    mobile: {
      get: () => status,
      set(next: typeof status) {
        status = next;
        for (const listener of [...listeners]) listener();
      },
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
    mockSendMessage: vi.fn(),
    mockSurfaceUserActionError: vi.fn(),
  };
});

vi.mock("@/runtime/mobile", () => ({
  getMobileConnectionStatus: () => mobile.get(),
  subscribeMobileConnection: (listener: () => void) => mobile.subscribe(listener),
}));
vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({
    activeModel: null, activeProfile: null, inFlight: false, ready: true,
    sendMessage: mockSendMessage, sendQueuedMessages: vi.fn(), stop: vi.fn(),
  }),
}));
vi.mock("@/stores/ai/providers", () => ({ useProviderPort: () => ({ listProviders: vi.fn(async () => []) }) }));
vi.mock("@/runtime", () => ({
  useLensRuntimeOptional: () => ({ windows: {}, providers: { list: vi.fn(async () => []) } }),
  useLensRuntime: () => ({ windows: {}, providers: { list: vi.fn(async () => []) } }),
}));
vi.mock("@/stores/userActions", () => ({
  fireUserAction: (action: () => unknown) => action(),
  runUserAction: async (action: () => unknown) => action(),
  surfaceUserActionError: mockSurfaceUserActionError,
}));

import { ComposerInBar as ComposerInput, describeDesigns } from "@/testing/composerDesigns";
import { ComposerDraft } from "./ComposerDraft";
import { ChatContractProvider } from "../chatContractContext";
import { MobileDisconnect } from "@/lib/mobileDisconnect";
import { buildChatContract, createUnavailableChatAddOns, type ChatContract } from "@/ui/workbench/contracts";

function contract(readonly: boolean): ChatContract {
  return buildChatContract({
    core: {
      identity: { chatId: "t", scope: "primary" },
      transcript: {
        hydrationStatus: "idle", projectionMode: "current_surface", viewport: null,
        messages: [], rows: [], toolCalls: [], snapshot: null,
      },
      composer: { mode: "stream", readonly, submit: mockSendMessage, stop() {} },
      lifecycle: { status: "ready", ready: true, inFlight: false, bootError: null, activeSessionMeta: null },
    },
    addOns: createUnavailableChatAddOns("test"),
  });
}

function mount(draftStore: ComposerDraft, readonly = false) {
  return render(
    <ChatContractProvider contract={contract(readonly)}>
      <ComposerInput draftStore={draftStore} />
    </ChatContractProvider>,
  );
}

const sendButton = () => document.querySelector<HTMLButtonElement>("button.lens-composer-send")!;

const queuedTexts = (draft: ComposerDraft) => draft.getSnapshot().queued.map(item => item.text);

describeDesigns("A send made while the phone reconnects goes out exactly once", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.documentElement.dataset.lensMobile = "true";
    mobile.set("connected");
    mockSendMessage.mockResolvedValue(undefined);
  });
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.lensMobile;
  });

  it("keeps the context chosen at Send when a different view drains the queue", async () => {
    const draft = new ComposerDraft();
    draft.setText("Check the wall");
    const rail = render(
      <ChatContractProvider contract={contract(false)}>
        <ComposerInput draftStore={draft} lookedAt={{ words: "this file", link: "lens://files/plan" }} />
      </ChatContractProvider>,
    );
    act(() => mobile.set("reconnecting"));
    await act(async () => { fireEvent.click(sendButton()); });
    rail.unmount();
    mount(draft);
    await act(async () => mobile.set("connected"));
    expect(mockSendMessage).toHaveBeenCalledOnce();
    expect(mockSendMessage.mock.calls[0]![0].text).toBe("Check the wall\n\n(I am looking at this file: lens://files/plan)");
  });

  it("queues sends while reconnecting without holding the composer, and sends each once, in order, on reconnect", async () => {
    const draft = new ComposerDraft();
    draft.setText("sent while down");
    mount(draft);
    act(() => mobile.set("reconnecting"));
    expect(sendButton().disabled).toBe(false);
    await act(async () => { fireEvent.click(sendButton()); });
    expect(mockSendMessage).not.toHaveBeenCalled();
    // the rule: the box clears and Send is free for the next message.
    expect(draft.getSnapshot()).toMatchObject({ held: true, text: "" });
    expect(queuedTexts(draft)).toEqual(["sent while down"]);
    expect(screen.getByTestId("composer-held-send").textContent).toContain("Sends when reconnected");
    expect(screen.getByTestId("composer-queued-sends").textContent).toContain("sent while down");
    act(() => draft.setText("and another"));
    expect(sendButton().disabled).toBe(false);
    await act(async () => { fireEvent.click(sendButton()); });
    expect(queuedTexts(draft)).toEqual(["sent while down", "and another"]);
    expect(mockSendMessage).not.toHaveBeenCalled();

    await act(async () => { mobile.set("connected"); });
    expect(mockSendMessage).toHaveBeenCalledTimes(2);
    expect(mockSendMessage.mock.calls.map(call => call[0].text)).toEqual(["sent while down", "and another"]);
    expect(draft.getSnapshot()).toMatchObject({ held: false, text: "" });
    expect(screen.queryByTestId("composer-held-send")).toBeNull();

    // Later status churn never resends it.
    await act(async () => { mobile.set("reconnecting"); });
    await act(async () => { mobile.set("connected"); });
    expect(mockSendMessage).toHaveBeenCalledTimes(2);
  });

  it("survives the swap from the read-only offline chat to the live chat and still sends once", async () => {
    const draft = new ComposerDraft();
    draft.setText("queued in offline view");
    act(() => mobile.set("reconnecting"));
    const offline = mount(draft, true);
    await act(async () => { fireEvent.click(sendButton()); });
    expect(draft.getSnapshot().held).toBe(true);
    offline.unmount();

    // The link is back but the chat still renders read-only: nothing goes out.
    await act(async () => { mobile.set("connected"); });
    const stillOffline = mount(draft, true);
    expect(mockSendMessage).not.toHaveBeenCalled();
    stillOffline.unmount();

    // Two live composers mount on the same draft: only one may send it.
    await act(async () => {
      mount(draft);
      mount(draft);
    });
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    expect(draft.getSnapshot().held).toBe(false);
  });

  it("re-holds a send the drop stopped before it left the phone, and does not toast", async () => {
    const draft = new ComposerDraft();
    draft.setText("raced the drop");
    mount(draft);
    mockSendMessage.mockImplementationOnce(async () => {
      mobile.set("reconnecting");
      throw new MobileDisconnect(false);
    });
    await act(async () => { fireEvent.click(sendButton()); });
    expect(draft.getSnapshot()).toMatchObject({ held: true, text: "" });
    expect(queuedTexts(draft)).toEqual(["raced the drop"]);
    expect(mockSurfaceUserActionError).not.toHaveBeenCalled();

    await act(async () => { mobile.set("connected"); });
    expect(mockSendMessage).toHaveBeenCalledTimes(2);
    expect(draft.getSnapshot()).toMatchObject({ held: false, text: "" });
  });

  // The transport has already resent an in-flight prompt once (same clientMessageId)
  // before this error reaches the composer, so the composer itself never re-sends it.
  it("never re-holds a send whose outcome is still unknown (it may have arrived)", async () => {
    const draft = new ComposerDraft();
    draft.setText("in flight at the drop");
    mount(draft);
    mockSendMessage.mockImplementationOnce(async () => {
      mobile.set("reconnecting");
      throw new MobileDisconnect(true);
    });
    await act(async () => { fireEvent.click(sendButton()); });
    expect(draft.getSnapshot().held).toBe(false);
    await act(async () => { mobile.set("connected"); });
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
  });

  it("does not hold when the phone is refused or signed out, and Cancel releases a held send", async () => {
    const draft = new ComposerDraft();
    draft.setText("refused");
    mount(draft);
    act(() => mobile.set("disconnected"));
    expect(sendButton().disabled).toBe(true);
    await act(async () => { fireEvent.click(sendButton()); });
    expect(draft.getSnapshot().held).toBe(false);

    act(() => mobile.set("reconnecting"));
    await act(async () => { fireEvent.click(sendButton()); });
    expect(draft.getSnapshot().held).toBe(true);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Cancel queued message/ })); });
    expect(draft.getSnapshot().held).toBe(false);
    await act(async () => { mobile.set("connected"); });
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(draft.getSnapshot().text).toBe("refused");
  });
});
