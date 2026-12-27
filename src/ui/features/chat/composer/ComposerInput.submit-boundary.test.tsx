// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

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
  surfaceUserActionError: vi.fn(),
}));

import {
  buildChatContract,
  createUnavailableChatAddOns,
} from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";
import { ComposerInBar as ComposerInput, describeDesigns } from "@/testing/composerDesigns";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { surfaceUserActionError } from "@/stores/userActions";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

describeDesigns("ComposerInput submit boundary", () => {
  afterEach(cleanup);

  // story 2: one composer for every chat (the slim variant retired).
  it(
    "keeps the busy Send slot locked until acceptance",
    async () => {
      const pending = deferred();
      const submit = vi.fn(() => pending.promise);
      const stop = vi.fn();
      const contract = createChatPlaneContract().buildConversation({
        identity: { chatId: "pending-send", scope: "primary" },
        transcript: { messages: [], rows: [] },
        composer: { inFlight: true, defaultSubmitMode: "submit", submit, stop },
      });
      render(
        <ChatContractProvider contract={contract}>
          <ComposerInput />
        </ChatContractProvider>,
      );
      const textbox = screen.getByRole("textbox");
      fireEvent.change(textbox, { target: { value: "send once" } });
      const firstButton = screen.getByRole("button", { name: "Send" });
      fireEvent.click(firstButton, { detail: 1 });
      expect(textbox).toHaveProperty("value", "");
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
      expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
        "disabled",
        true,
      );
      fireEvent.click(firstButton, { detail: 2 });
      fireEvent.change(textbox, { target: { value: "next draft" } });
      fireEvent.keyDown(textbox, { key: "Enter" });
      expect(submit).toHaveBeenCalledExactlyOnceWith({ text: "send once" });
      expect(stop).not.toHaveBeenCalled();
      await act(async () => pending.resolve());
      expect(textbox).toHaveProperty("value", "next draft");
      expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
        "disabled",
        false,
      );
    },
  );

  it("deduplicates pending Stop, defers rejection until stop window expires, and permits retry only if still running", async () => {
    vi.useFakeTimers();
    vi.mocked(surfaceUserActionError).mockClear();
    try {
      const pending = deferred();
      const stop = vi
        .fn()
        .mockImplementationOnce(() => pending.promise)
        .mockResolvedValue(undefined);
      const contract = createChatPlaneContract().buildConversation({
        identity: { chatId: "pending-stop", scope: "primary" },
        transcript: { messages: [], rows: [] },
        composer: { inFlight: true, submit: vi.fn(), stop },
      });
      render(
        <ChatContractProvider contract={contract}>
          <ComposerInput />
        </ChatContractProvider>,
      );
      const button = screen.getByRole("button", { name: "Stop" });
      fireEvent.click(button);
      fireEvent.click(button);
      expect(stop).toHaveBeenCalledOnce();
      expect(button).toHaveProperty("disabled", true);
      const error = new Error("stop rejected");
      await act(async () => pending.reject(error));
      // Do not eagerly toast while awaiting turn settlement within the stop window,
      // and keep repeat clicks idempotent while cancel is still pending.
      expect(surfaceUserActionError).not.toHaveBeenCalled();
      await act(async () => fireEvent.click(button));
      expect(stop).toHaveBeenCalledOnce();
      // If the turn genuinely keeps running past the confirmation window, report the error
      // and permit a Retry.
      await act(async () => {
        vi.advanceTimersByTime(6_050);
      });
      expect(surfaceUserActionError).toHaveBeenCalledWith(
        error,
        expect.objectContaining({ action: "message.stop", area: "composer" }),
      );
      expect(button).toHaveProperty("disabled", false);
      await act(async () => fireEvent.click(button));
      expect(stop).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { ready: false, readonly: false, disabled: false },
    { ready: true, readonly: true, disabled: false },
    { ready: true, readonly: false, disabled: true },
  ])(
    "blocks button and both keyboard submit paths for %j",
    ({ ready, readonly, disabled }) => {
      const submit = vi.fn();
      const steer = vi.fn();
      const contract = createChatPlaneContract().buildConversation({
        identity: { chatId: "blocked-send", scope: "primary" },
        transcript: { messages: [], rows: [] },
        composer: {
          inFlight: true,
          defaultSubmitMode: "submit",
          readonly,
          submit,
          steer,
        },
        lifecycle: { ready },
      });
      render(
        <ChatContractProvider contract={contract}>
          <ComposerInput value="keep draft" disabled={disabled} />
        </ChatContractProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
      fireEvent.keyDown(screen.getByRole("textbox"), {
        key: "Enter",
        ctrlKey: true,
        shiftKey: true,
      });
      expect(submit).not.toHaveBeenCalled();
      expect(steer).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
        "disabled",
        true,
      );
      expect(screen.getByRole("textbox")).toHaveProperty("value", "keep draft");
    },
  );

  it.each(["Enter", "button"])(
    "preserves house custom onSubmit readiness ownership for %s",
    async (gesture) => {
      const onSubmit = vi.fn().mockResolvedValue(undefined);
      const submit = vi.fn();
      const contract = createChatPlaneContract().buildConversation({
        identity: { chatId: "custom-send", scope: "primary" },
        transcript: { messages: [], rows: [] },
        composer: { readonly: true, submit },
        lifecycle: { ready: false },
      });
      render(
        <ChatContractProvider contract={contract}>
          <ComposerInput onSubmit={onSubmit} />
        </ChatContractProvider>,
      );
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "house draft" },
      });
      await act(async () => {
        if (gesture === "Enter")
          fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
        else fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith("house draft", []);
      expect(submit).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["newer draft", "original draft\n\nnewer draft"],
    ["   ", "original draft"],
    ["", "original draft"],
  ])(
    "brings a rejected send's text back ahead of a newer edited draft, never replacing it (%j)",
    async (newerDraft, expected) => {
      const pending = deferred();
      const contract = createChatPlaneContract().buildConversation({
        identity: { chatId: "rejected-newer-draft", scope: "primary" },
        transcript: { messages: [], rows: [] },
        composer: { submit: () => pending.promise },
      });
      render(
        <ChatContractProvider contract={contract}>
          <ComposerInput />
        </ChatContractProvider>,
      );
      const textbox = screen.getByRole("textbox");
      fireEvent.change(textbox, { target: { value: "original draft" } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      fireEvent.change(textbox, { target: { value: "intermediate edit" } });
      fireEvent.change(textbox, { target: { value: newerDraft } });
      await act(async () => pending.reject(new Error("rejected")));
      expect(textbox).toHaveProperty("value", expected);
    },
  );

  it.each(["Enter", "button"])(
    "uses the opted-in submit path for %s when the displayed active turn has ended",
    async (gesture) => {
      let nativeActive = true;
      const submit = vi.fn(async () => undefined);
      const steer = vi.fn(async () => {
        if (!nativeActive) throw new Error("no active turn to steer");
      });
      const contract = createChatPlaneContract().buildConversation({
        identity: { chatId: "boundary-fallback", scope: "primary" },
        transcript: { messages: [], rows: [] },
        composer: {
          inFlight: true,
          defaultSubmitMode: "submit",
          submit,
          steer,
          redirectMode: "native_steer",
        },
      });
      render(
        <ChatContractProvider contract={contract}>
          <ComposerInput />
        </ChatContractProvider>,
      );
      expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
      const textbox = screen.getByRole("textbox") as HTMLTextAreaElement;
      fireEvent.change(textbox, { target: { value: "deliver this once" } });
      nativeActive = false; // No newer activity projection reaches the UI.
      if (gesture === "Enter") {
        fireEvent.keyDown(textbox, { key: "Enter" });
      } else {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      }
      await waitFor(() =>
        expect(submit).toHaveBeenCalledExactlyOnceWith({
          text: "deliver this once",
        }),
      );
      expect(steer).not.toHaveBeenCalled();
      expect(textbox.value).toBe("");

      await expect(
        contract.core.composer.steer!({ text: "explicit steer" }),
      ).rejects.toThrow("no active turn to steer");
      expect(steer).toHaveBeenCalledOnce();
      expect(submit).toHaveBeenCalledOnce(); // Explicit rejection never falls back.
    },
  );

  it("keeps ordinary typing local, then submits the complete draft once on Enter", async () => {
    const transport = vi.fn(async (_input: { text: string }) => undefined);
    const submit = vi.fn(async (input: { text: string }) => transport(input));
    const steer = vi.fn(async () => undefined);
    const queue = vi.fn(async () => undefined);
    const unavailable = createUnavailableChatAddOns("submit boundary test");
    const contract = buildChatContract({
      core: {
        identity: { chatId: "submit-boundary", scope: "primary" },
        transcript: {
          hydrationStatus: "idle",
          projectionMode: "activity_surface",
          viewport: null,
          messages: [],
          rows: [],
          toolCalls: [],
          snapshot: null,
        },
        composer: {
          mode: "stream",
          readonly: false,
          submit,
          steer,
        },
        lifecycle: {
          status: "ready",
          ready: true,
          inFlight: false,
          bootError: null,
          activeSessionMeta: null,
        },
      },
      addOns: {
        ...unavailable,
        queue: {
          available: true,
          authority: "runtime",
          pendingMessages: [],
          sendQueuedMessages: queue,
        },
      },
    });

    render(
      <ChatContractProvider contract={contract}>
        <ComposerInput />
      </ChatContractProvider>,
    );

    const textbox = screen.getByRole("textbox") as HTMLTextAreaElement;
    const completeDraft = "smoke the ordinary composer";
    for (let index = 1; index <= completeDraft.length; index += 1) {
      fireEvent.change(textbox, {
        target: { value: completeDraft.slice(0, index) },
      });
      expect(submit).not.toHaveBeenCalled();
      expect(queue).not.toHaveBeenCalled();
      expect(steer).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
    }

    expect(textbox.value).toBe(completeDraft);
    fireEvent.keyDown(textbox, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({ text: completeDraft });
    expect(transport).toHaveBeenCalledWith({ text: completeDraft });
    expect(queue).not.toHaveBeenCalled();
    expect(steer).not.toHaveBeenCalled();
  });

  it("keeps active-turn typing local, then steers the complete draft once on Enter", async () => {
    const transport = vi.fn(async (_input: { text: string }) => undefined);
    const submit = vi.fn(async () => undefined);
    const steer = vi.fn(async (input: { text: string }) => transport(input));
    const queue = vi.fn(async () => undefined);
    const unavailable = createUnavailableChatAddOns("submit boundary test");
    const contract = buildChatContract({
      core: {
        identity: { chatId: "active-submit-boundary", scope: "primary" },
        transcript: {
          hydrationStatus: "idle",
          projectionMode: "activity_surface",
          viewport: null,
          messages: [],
          rows: [],
          toolCalls: [],
          snapshot: null,
        },
        composer: {
          mode: "stream",
          readonly: false,
          submit,
          steer,
          redirectMode: "native_steer",
        },
        lifecycle: {
          status: "ready",
          ready: true,
          inFlight: true,
          bootError: null,
          activeSessionMeta: null,
        },
      },
      addOns: {
        ...unavailable,
        queue: {
          available: true,
          authority: "runtime",
          pendingMessages: [],
          sendQueuedMessages: queue,
        },
      },
    });

    render(
      <ChatContractProvider contract={contract}>
        <ComposerInput />
      </ChatContractProvider>,
    );

    const textbox = screen.getByRole("textbox") as HTMLTextAreaElement;
    const completeDraft = "steer with this complete payload";
    for (let index = 1; index <= completeDraft.length; index += 1) {
      fireEvent.change(textbox, {
        target: { value: completeDraft.slice(0, index) },
      });
      expect(submit).not.toHaveBeenCalled();
      expect(queue).not.toHaveBeenCalled();
      expect(steer).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
    }

    fireEvent.keyDown(textbox, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer).toHaveBeenCalledWith({ text: completeDraft });
    expect(transport).toHaveBeenCalledWith({ text: completeDraft });
    expect(submit).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "restores the exact submitted draft after an immediate queue rejection (active=%s)",
    async (inFlight) => {
      const submit = vi.fn(async () => {
        throw new Error("queue rejected");
      });
      const steer = vi.fn();
      const unavailable = createUnavailableChatAddOns("submit boundary test");
      const contract = buildChatContract({
        core: {
          identity: { chatId: "rejected-submit", scope: "primary" },
          transcript: {
            hydrationStatus: "idle",
            projectionMode: "activity_surface",
            viewport: null,
            messages: [],
            rows: [],
            toolCalls: [],
            snapshot: null,
          },
          composer: {
            mode: "stream",
            readonly: false,
            submit,
            steer,
            defaultSubmitMode: "submit",
          },
          lifecycle: {
            status: "ready",
            ready: true,
            inFlight,
            bootError: null,
            activeSessionMeta: null,
          },
        },
        addOns: unavailable,
      });

      render(
        <ChatContractProvider contract={contract}>
          <ComposerInput />
        </ChatContractProvider>,
      );

      const textbox = screen.getByRole("textbox") as HTMLTextAreaElement;
      fireEvent.change(textbox, {
        target: { value: "  preserve this exact draft\n" },
      });
      fireEvent.keyDown(textbox, { key: "Enter", code: "Enter" });

      await waitFor(() => expect(submit).toHaveBeenCalledOnce());
      await waitFor(() =>
        expect(textbox.value).toBe("  preserve this exact draft\n"),
      );
      expect(steer).not.toHaveBeenCalled();
      expect(submit).toHaveBeenCalledOnce();
    },
  );
});
