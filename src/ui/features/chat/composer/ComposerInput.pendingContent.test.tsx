// @vitest-environment jsdom
// Send with an empty box while this composer's owner holds content to send
// (answers to list items): the contract's hasPendingContent, asked when Send
// is drawn and again when it is pressed. Everything else about Send stays as
// it was: custom submit, readiness, read-only, duplicate submits, Stop, and
// the queue and steer policy.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => null, useLensRuntime: () => ({}) }));
vi.mock("@/stores/session/sessions", () => ({ useChatPort: () => ({ inFlight: false, pendingMessages: [], toolCalls: [], stop: vi.fn() }) }));
vi.mock("@/stores/ai/scaffolds", () => ({ useScaffoldPort: () => ({ getScaffold: () => undefined }) }));
vi.mock("@/stores/controlRequests/controlRequests", () => ({ useControlRequests: () => [], respondToControlRequest: vi.fn() }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: vi.fn().mockResolvedValue({ groups: [] }) }),
}));
vi.mock("@/stores/userActions", () => ({
  fireUserAction: (action: () => unknown) => action(),
  surfaceUserActionError: vi.fn(),
}));

import { createChatPlaneContract } from "@/plugin/chat-plane";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
} from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";
import { ComposerInBar as ComposerInput, describeDesigns } from "@/testing/composerDesigns";

afterEach(cleanup);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function withPending(contract: ChatContract, pending: () => boolean): ChatContract {
  return {
    ...contract,
    core: { ...contract.core, composer: { ...contract.core.composer, hasPendingContent: pending } },
  };
}

function conversation(options: { submit?: () => Promise<void>; inFlight?: boolean; readonly?: boolean } = {}) {
  const submit = vi.fn(options.submit ?? (async () => undefined));
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "pending-content", scope: "primary" },
    transcript: { messages: [], rows: [] },
    composer: { inFlight: options.inFlight ?? false, readonly: options.readonly ?? false, submit },
  });
  return { contract, submit };
}

function box(): HTMLTextAreaElement {
  return screen.getByRole("textbox") as HTMLTextAreaElement;
}

function send(): HTMLButtonElement {
  return screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
}

describeDesigns("Send with an empty box while answers wait", () => {
  it("offers Send for answered blocks during a submit-by-default turn", async () => {
    const { contract, submit } = conversation({ inFlight: true });
    const running = withPending(contract, () => true);
    render(<ChatContractProvider contract={{ ...running, core: { ...running.core,
      composer: { ...running.core.composer, defaultSubmitMode: "submit" } } }}>
      <ComposerInput />
    </ChatContractProvider>);
    await act(async () => { fireEvent.click(send()); });
    expect(submit).toHaveBeenCalledExactlyOnceWith({ text: "" });
  });
  it("stays off without pending content, and sends one empty-text input when there is some", async () => {
    const { contract, submit } = conversation();
    let pending = false;
    const view = render(
      <ChatContractProvider contract={withPending(contract, () => pending)}>
        <ComposerInput />
      </ChatContractProvider>,
    );
    expect(send().disabled).toBe(true);
    pending = true;
    view.rerender(
      <ChatContractProvider contract={withPending(contract, () => pending)}>
        <ComposerInput />
      </ChatContractProvider>,
    );
    expect(send().disabled).toBe(false);
    await act(async () => {
      fireEvent.click(send());
    });
    expect(submit).toHaveBeenCalledExactlyOnceWith({ text: "" });
  });

  it("sends once however often Send and Enter are pressed while the first is in flight", async () => {
    const gate = deferred();
    const { contract, submit } = conversation({ submit: () => gate.promise });
    render(
      <ChatContractProvider contract={withPending(contract, () => true)}>
        <ComposerInput />
      </ChatContractProvider>,
    );
    fireEvent.keyDown(box(), { key: "Enter" });
    fireEvent.click(send());
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(submit).toHaveBeenCalledExactlyOnceWith({ text: "" });
    await act(async () => gate.resolve());
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("sends nothing and flushes no queue when the waiting content is gone by the time Send is pressed", async () => {
    const flush = vi.fn(async () => undefined);
    const submit = vi.fn(async () => undefined);
    const base = buildChatContract({
      core: {
        identity: { chatId: "stale-pending", scope: "primary" },
        transcript: {
          hydrationStatus: "idle",
          projectionMode: "activity_surface",
          viewport: null,
          messages: [],
          rows: [],
          toolCalls: [],
          snapshot: null,
        },
        composer: { mode: "stream", readonly: false, submit },
        lifecycle: { status: "ready", ready: true, inFlight: false, bootError: null, activeSessionMeta: null },
      },
      addOns: {
        ...createUnavailableChatAddOns("pending content test"),
        queue: {
          available: true,
          authority: "client",
          pendingMessages: [{ id: "q1", content: "queued earlier", timestamp: 1 }],
          sendQueuedMessages: flush,
        },
      },
    });
    let pending = true;
    render(
      <ChatContractProvider contract={withPending(base, () => pending)}>
        <ComposerInput />
      </ChatContractProvider>,
    );
    expect(send().disabled).toBe(false);
    pending = false;
    await act(async () => {
      fireEvent.keyDown(box(), { key: "Enter" });
    });
    expect(submit).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
    cleanup();
    // Without pending content an empty Enter keeps its old meaning.
    render(
      <ChatContractProvider contract={base}>
        <ComposerInput />
      </ChatContractProvider>,
    );
    await act(async () => {
      fireEvent.keyDown(box(), { key: "Enter" });
    });
    expect(flush).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it("never counts pending content for a custom submit, a read-only box or a chat that is not ready", async () => {
    const custom = vi.fn();
    const { contract, submit } = conversation();
    const view = render(
      <ChatContractProvider contract={withPending(contract, () => true)}>
        <ComposerInput onSubmit={custom} />
      </ChatContractProvider>,
    );
    expect(send().disabled).toBe(true);
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(custom).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    view.unmount();
    const readonly = conversation({ readonly: true });
    const second = render(
      <ChatContractProvider contract={withPending(readonly.contract, () => true)}>
        <ComposerInput />
      </ChatContractProvider>,
    );
    expect(send().disabled).toBe(true);
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(readonly.submit).not.toHaveBeenCalled();
    second.unmount();
    const notReady: ChatContract = {
      ...contract,
      core: { ...contract.core, lifecycle: { ...contract.core.lifecycle, ready: false } },
    };
    render(
      <ChatContractProvider contract={withPending(notReady, () => true)}>
        <ComposerInput />
      </ChatContractProvider>,
    );
    expect(send().disabled).toBe(true);
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("keeps Shift+Enter a new line and typed text as typed", async () => {
    const { contract, submit } = conversation();
    render(
      <ChatContractProvider contract={withPending(contract, () => true)}>
        <ComposerInput />
      </ChatContractProvider>,
    );
    fireEvent.keyDown(box(), { key: "Enter", shiftKey: true });
    expect(submit).not.toHaveBeenCalled();
    fireEvent.change(box(), { target: { value: "  and one more thing  " } });
    await act(async () => {
      fireEvent.keyDown(box(), { key: "Enter" });
    });
    expect(submit).toHaveBeenCalledExactlyOnceWith({ text: "and one more thing" });
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    "leaves an input method's Enter to the input method, waiting answers or not (%o)",
    async (ime) => {
      const { contract, submit } = conversation();
      render(
        <ChatContractProvider contract={withPending(contract, () => true)}>
          <ComposerInput />
        </ChatContractProvider>,
      );
      expect(fireEvent.keyDown(box(), { key: "Enter", ...ime })).toBe(true);
      fireEvent.keyDown(box(), { key: "Enter", ctrlKey: true, shiftKey: true, ...ime });
      fireEvent.change(box(), { target: { value: "変換中" } });
      expect(fireEvent.keyDown(box(), { key: "Enter", ...ime })).toBe(true);
      await act(async () => undefined);
      expect(submit).not.toHaveBeenCalled();
      // The Enter after the input method commits sends, once.
      await act(async () => {
        fireEvent.keyDown(box(), { key: "Enter" });
      });
      expect(submit).toHaveBeenCalledExactlyOnceWith({ text: "変換中" });
    },
  );

  it("keeps Stop for a running turn and the steer policy for an empty send", async () => {
    const stop = vi.fn(async () => undefined);
    const steer = vi.fn(async () => undefined);
    const submit = vi.fn(async () => undefined);
    const base = createChatPlaneContract().buildConversation({
      identity: { chatId: "running", scope: "primary" },
      transcript: { messages: [], rows: [] },
      composer: { inFlight: true, submit, steer, stop },
    });
    render(
      <ChatContractProvider contract={withPending(base, () => true)}>
        <ComposerInput />
      </ChatContractProvider>,
    );
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(box(), { key: "Enter" });
    });
    expect(steer).toHaveBeenCalledExactlyOnceWith({ text: "" });
    expect(submit).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });
});
