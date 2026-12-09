// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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

import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "../chatContractContext";
import { ComposerInput } from "./ComposerInput";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function mount({
  inFlight,
  slim = false,
  stop = vi.fn(),
  submit = vi.fn(),
}: {
  inFlight: boolean;
  slim?: boolean;
  stop?: () => void | Promise<void>;
  submit?: (input: { text: string }) => void | Promise<void>;
}) {
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "stop-beside-send", scope: "primary" },
    transcript: { messages: [], rows: [] },
    composer: {
      inFlight,
      defaultSubmitMode: "submit",
      submit,
      stop,
    },
  });
  render(
    <ChatContractProvider contract={contract}>
      <ComposerInput slim={slim} />
    </ChatContractProvider>,
  );
  return screen.getByRole("textbox") as HTMLTextAreaElement;
}

function composerButtons() {
  return Array.from(
    document.querySelectorAll<HTMLButtonElement>("button.lens-composer-send"),
  ).map((button) => button.getAttribute("aria-label"));
}

describe("ComposerInput Stop stays reachable with a draft", () => {
  afterEach(cleanup);

  it.each([false, true])(
    "shows Stop beside Send while busy with a draft; Stop interrupts once and keeps the draft (slim=%s)",
    async (slim) => {
      const stop = vi.fn().mockResolvedValue(undefined);
      const submit = vi.fn().mockResolvedValue(undefined);
      const textbox = mount({ inFlight: true, slim, stop, submit });

      fireEvent.change(textbox, { target: { value: "pasted next input" } });
      expect(composerButtons()).toEqual(["Stop", "Send"]);

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      });
      expect(stop).toHaveBeenCalledOnce();
      expect(submit).not.toHaveBeenCalled();
      expect(textbox.value).toBe("pasted next input");
      expect(composerButtons()).toEqual(["Stop", "Send"]);

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(submit).toHaveBeenCalledExactlyOnceWith({
        text: "pasted next input",
      });
      expect(stop).toHaveBeenCalledOnce();
      expect(textbox.value).toBe("");
    },
  );

  it("Enter with Stop beside Send still submits through the prompt path once", async () => {
    const stop = vi.fn();
    const submit = vi.fn().mockResolvedValue(undefined);
    const textbox = mount({ inFlight: true, stop, submit });

    fireEvent.change(textbox, { target: { value: "queue this" } });
    await act(async () => {
      fireEvent.keyDown(textbox, { key: "Enter" });
    });
    expect(submit).toHaveBeenCalledExactlyOnceWith({ text: "queue this" });
    expect(stop).not.toHaveBeenCalled();
  });

  it("disables Stop and Send while a stop is in flight, and dedupes repeated clicks", async () => {
    const pending = deferred();
    const stop = vi.fn(() => pending.promise);
    const submit = vi.fn();
    const textbox = mount({ inFlight: true, stop, submit });

    fireEvent.change(textbox, { target: { value: "wait for the stop" } });
    const stopButton = screen.getByRole("button", { name: "Stop" });
    fireEvent.click(stopButton);
    fireEvent.click(stopButton);
    expect(stop).toHaveBeenCalledOnce();
    expect(stopButton).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      true,
    );
    fireEvent.keyDown(textbox, { key: "Enter" });
    expect(submit).not.toHaveBeenCalled();
    expect(textbox.value).toBe("wait for the stop");

    await act(async () => pending.resolve());
    expect(stopButton).toHaveProperty("disabled", false);
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      false,
    );
  });

  it.each([false, true])(
    "keeps the single Stop control for an empty busy draft (slim=%s)",
    (slim) => {
      mount({ inFlight: true, slim });
      expect(composerButtons()).toEqual(["Stop"]);
      expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    },
  );

  it.each(["", "idle draft"])(
    "paints no Stop when no turn is active (draft=%j)",
    (draft) => {
      const textbox = mount({ inFlight: false });
      if (draft) fireEvent.change(textbox, { target: { value: draft } });
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
      expect(composerButtons()).toEqual(["Send"]);
    },
  );

  it("regression RED: Stop stays visible and fires immediately while a pasted/sent message submit is still in flight", async () => {
    const pendingSubmit = deferred();
    const stop = vi.fn().mockResolvedValue(undefined);
    const submit = vi.fn(() => pendingSubmit.promise);
    const textbox = mount({ inFlight: true, stop, submit });

    fireEvent.change(textbox, { target: { value: "pasted follow-up" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(submit).toHaveBeenCalledOnce();

    // While submit is still pending, Stop MUST remain reachable and act immediately.
    const stopButton = screen.getByRole("button", { name: "Stop" });
    await act(async () => {
      fireEvent.click(stopButton);
    });
    expect(stop).toHaveBeenCalledOnce();

    await act(async () => pendingSubmit.resolve());
  });
});
