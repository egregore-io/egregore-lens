// @vitest-environment jsdom
// the rule: Lens never holds a send. Send stays enabled while an earlier
// prompt waits for its acknowledgement, and a live session chat sends at once
// while the phone reconnects (the transport queues it in order).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";

const { mobile, mockSubmit, mockSurfaceError } = vi.hoisted(() => {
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
    mockSubmit: vi.fn(),
    mockSurfaceError: vi.fn(),
  };
});

vi.mock("@/runtime/mobile", () => ({
  getMobileConnectionStatus: () => mobile.get(),
  subscribeMobileConnection: (listener: () => void) => mobile.subscribe(listener),
}));
vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({
    activeModel: null, activeProfile: null, inFlight: false, ready: true,
    sendMessage: mockSubmit, sendQueuedMessages: vi.fn(), stop: vi.fn(),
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
  surfaceUserActionError: mockSurfaceError,
}));

import { ComposerInBar as ComposerInput, describeDesigns } from "@/testing/composerDesigns";
import { ComposerDraft } from "./ComposerDraft";
import { MobileDisconnect } from "@/lib/mobileDisconnect";
import { ChatContractProvider } from "../chatContractContext";
import { buildChatContract, createUnavailableChatAddOns, type ChatContract } from "@/ui/workbench/contracts";

type ContractOptions = { queuesWhileReconnecting?: boolean; sessionless?: boolean };
function contract(options: ContractOptions = {}): ChatContract {
  return buildChatContract({
    core: {
      identity: options.sessionless
        ? { chatId: "draft", scope: "primary" }
        : { chatId: "nexus:session:river", scope: "primary", sessionId: "s_river" },
      transcript: {
        hydrationStatus: "idle", projectionMode: "current_surface", viewport: null,
        messages: [], rows: [], toolCalls: [], snapshot: null,
      },
      composer: {
        mode: "stream", readonly: false, submit: mockSubmit, defaultSubmitMode: "submit", stop() {},
        ...(options.queuesWhileReconnecting ? { queuesWhileReconnecting: true } : {}),
      },
      lifecycle: { status: "ready", ready: true, inFlight: false, bootError: null, activeSessionMeta: null },
    },
    addOns: { ...createUnavailableChatAddOns("test"), attachments: { available: true, kinds: ["image"] } },
  });
}

function mount(draft: ComposerDraft, options?: ContractOptions) {
  return render(
    <ChatContractProvider contract={contract(options)}>
      <ComposerInput draftStore={draft} />
    </ChatContractProvider>,
  );
}

const sendButton = () => document.querySelector<HTMLButtonElement>("button.lens-composer-send")!;
const type = (draft: ComposerDraft, text: string) => act(() => draft.setText(text));
const sentTexts = () => mockSubmit.mock.calls.map(call => (call[0] as { text: string }).text);

describeDesigns("Send is never held (Operator's rule)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.documentElement.dataset.lensMobile = "true";
    mobile.set("connected");
  });
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.lensMobile;
  });

  it("keeps Send enabled while the previous prompt waits for its acknowledgement", async () => {
    const acks: Array<() => void> = [];
    mockSubmit.mockImplementation(() => new Promise<void>(resolve => { acks.push(resolve); }));
    const draft = new ComposerDraft();
    mount(draft);
    type(draft, "first");
    await act(async () => { fireEvent.click(sendButton()); });
    expect(draft.getSnapshot().text).toBe("");
    type(draft, "second");
    // The first prompt is still pending: Send must not wait for it.
    expect(sendButton().disabled).toBe(false);
    await act(async () => { fireEvent.click(sendButton()); });
    expect(sentTexts()).toEqual(["first", "second"]);
    expect(draft.getSnapshot().text).toBe("");
    // The first acknowledgement does not mark the still-pending second as settled.
    await act(async () => { acks[0]!(); });
    type(draft, "third");
    expect(sendButton().disabled).toBe(false);
    await act(async () => { acks[1]!(); });
    await act(async () => { fireEvent.click(sendButton()); });
    expect(sentTexts()).toEqual(["first", "second", "third"]);
  });

  it("sends at once while the phone reconnects in a session chat, each once and in order", async () => {
    mockSubmit.mockImplementation(() => new Promise<void>(() => {}));
    const draft = new ComposerDraft();
    mount(draft, { queuesWhileReconnecting: true });
    act(() => mobile.set("reconnecting"));
    for (const text of ["B while down", "C while down"]) {
      type(draft, text);
      expect(sendButton().disabled).toBe(false);
      await act(async () => { fireEvent.click(sendButton()); });
      expect(draft.getSnapshot()).toMatchObject({ held: false, text: "" });
    }
    expect(sentTexts()).toEqual(["B while down", "C while down"]);
    // The reconnect never sends them a second time from the composer.
    await act(async () => { mobile.set("connected"); });
    expect(sentTexts()).toEqual(["B while down", "C while down"]);
  });

  it("gives a failed send's attachments back and clears them at Send", async () => {
    let fail: (error: Error) => void = () => {};
    mockSubmit.mockImplementation(() => new Promise<void>((_, reject) => { fail = reject; }));
    const draft = new ComposerDraft();
    mount(draft);
    act(() => draft.addAttachment({
      id: "attachment-1", label: "a.png", media_kind: "image", mime_type: "image/png",
      bytes: 3, originalBytes: 3, compressed: false, data_base64: "AAAA",
    } as never));
    type(draft, "with a picture");
    await act(async () => { fireEvent.click(sendButton()); });
    expect(draft.getSnapshot().attachments).toEqual([]);
    await act(async () => { fail(new Error("refused")); });
    expect(draft.getSnapshot().attachments.map(item => item.id)).toEqual(["attachment-1"]);
    expect(draft.getSnapshot().text).toBe("with a picture");
  });
});

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const queuedTexts = (draft: ComposerDraft) => draft.getSnapshot().queued.map(item => item.text);
const boxText = () => document.querySelector<HTMLTextAreaElement>("textarea.lens-composer-input")!.value;

describeDesigns("queued sends are never dropped, parked or lost (review of f9602455b)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSubmit.mockReset();
    document.documentElement.dataset.lensMobile = "true";
    mobile.set("connected");
  });
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.lensMobile;
  });

  it("1: keeps a queued send queued while an earlier send is in flight, and sends it when that settles", async () => {
    const first = deferred();
    mockSubmit.mockImplementationOnce(() => first.promise).mockResolvedValue(undefined);
    const draft = new ComposerDraft();
    // A sessionless draft (its first send mints the session) sends one at a time.
    mount(draft, { sessionless: true });
    type(draft, "mints the session");
    await act(async () => { fireEvent.click(sendButton()); });
    await act(async () => { draft.enqueue({ text: "queued behind it", attachments: [] }); });
    expect(sentTexts()).toEqual(["mints the session"]);
    expect(queuedTexts(draft)).toEqual(["queued behind it"]);
    await act(async () => { first.resolve(); });
    expect(sentTexts()).toEqual(["mints the session", "queued behind it"]);
    expect(queuedTexts(draft)).toEqual([]);
  });

  it("2: a refusal is never parked: the text comes back and the error shows", async () => {
    mockSubmit.mockImplementationOnce(async () => {
      mobile.set("disconnected");
      throw new MobileDisconnect(false);
    });
    const draft = new ComposerDraft();
    mount(draft);
    type(draft, "refused send");
    await act(async () => { fireEvent.click(sendButton()); });
    expect(queuedTexts(draft)).toEqual([]);
    expect(draft.getSnapshot()).toMatchObject({ held: false, text: "refused send" });
    expect(mockSurfaceError).toHaveBeenCalledOnce();
  });

  it("3: an unmounted composer stops flushing; the next one carries on, each send once", async () => {
    const first = deferred();
    mockSubmit.mockImplementationOnce(() => first.promise).mockResolvedValue(undefined);
    const draft = new ComposerDraft();
    const view = mount(draft);
    act(() => mobile.set("reconnecting"));
    for (const text of ["one", "two"]) {
      type(draft, text);
      await act(async () => { fireEvent.click(sendButton()); });
    }
    expect(queuedTexts(draft)).toEqual(["one", "two"]);
    await act(async () => { mobile.set("connected"); });
    expect(sentTexts()).toEqual(["one"]);
    expect(draft.getSnapshot().flushing).toBe(true);
    // Connected, waiting only on the message ahead: not "when reconnected".
    expect(document.querySelector("[data-testid=composer-held-send]")!.textContent).not.toContain("reconnected");
    view.unmount();
    await act(async () => { first.resolve(); });
    expect(sentTexts()).toEqual(["one"]);
    expect(queuedTexts(draft)).toEqual(["two"]);
    expect(draft.getSnapshot().flushing).toBe(false);
    await act(async () => { mount(draft); });
    expect(sentTexts()).toEqual(["one", "two"]);
    expect(queuedTexts(draft)).toEqual([]);
  });

  it.each([
    ["typing on", "first\n\ntyping on"],
    ["", "first"],
  ])("4: a failed send's text comes back after later sends moved the box on (box %j)", async (box, expected) => {
    const first = deferred();
    mockSubmit.mockImplementationOnce(() => first.promise).mockImplementation(() => new Promise<void>(() => {}));
    const draft = new ComposerDraft();
    mount(draft);
    type(draft, "first");
    await act(async () => { fireEvent.click(sendButton()); });
    type(draft, "second");
    await act(async () => { fireEvent.click(sendButton()); });
    type(draft, box);
    await act(async () => { first.reject(new Error("refused")); });
    expect(boxText()).toBe(expected);
    expect(mockSurfaceError).toHaveBeenCalledOnce();
  });

  it("4: cancelling an attachment-only queued send adds no blank lines to the box", () => {
    const draft = new ComposerDraft();
    const queued = draft.enqueue({ text: "", attachments: [{ id: "a1", media_kind: "image" } as never] });
    draft.setText("hello");
    draft.cancelQueued(queued.id);
    expect(draft.getSnapshot().text).toBe("hello");
    expect(draft.getSnapshot().attachments.map(item => item.id)).toEqual(["a1"]);
  });
});
