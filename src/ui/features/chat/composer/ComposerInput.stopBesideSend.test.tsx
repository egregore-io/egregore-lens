// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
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

import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "../chatContractContext";
import { ComposerInBar as ComposerInput, describeDesigns } from "@/testing/composerDesigns";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function mount({
  inFlight,
  stop = vi.fn(),
  submit = vi.fn(),
}: {
  inFlight: boolean;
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
      <ComposerInput />
    </ChatContractProvider>,
  );
  return screen.getByRole("textbox") as HTMLTextAreaElement;
}

function composerButtons() {
  return Array.from(
    document.querySelectorAll<HTMLButtonElement>("button.lens-composer-send"),
  ).map((button) => button.getAttribute("aria-label"));
}

describeDesigns("ComposerInput single Stop/Send button switches with draft", () => {
  afterEach(cleanup);

  // one button in the send slot — Stop while working with an empty box,
  // Send once there is text, switching back to Stop when cleared.
  it(
    "switches a single button between Stop (empty) and Send (with text) while busy, never rendering both",
    async () => {
      const stop = vi.fn().mockResolvedValue(undefined);
      const submit = vi.fn().mockResolvedValue(undefined);
      const textbox = mount({ inFlight: true, stop, submit });

      // Empty busy composer shows only Stop.
      expect(composerButtons()).toEqual(["Stop"]);

      // Typing text switches the single button to Send (no second button).
      fireEvent.change(textbox, { target: { value: "pasted next input" } });
      expect(composerButtons()).toEqual(["Send"]);
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();

      // Clearing the draft switches the single button back to Stop.
      fireEvent.change(textbox, { target: { value: "" } });
      expect(composerButtons()).toEqual(["Stop"]);
      expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      });
      expect(stop).toHaveBeenCalledOnce();
      expect(submit).not.toHaveBeenCalled();

      // Typing again switches back to Send and submits once.
      fireEvent.change(textbox, { target: { value: "pasted next input" } });
      expect(composerButtons()).toEqual(["Send"]);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(submit).toHaveBeenCalledExactlyOnceWith({
        text: "pasted next input",
      });
      expect(stop).toHaveBeenCalledOnce();
      expect(textbox.value).toBe("");
      expect(composerButtons()).toEqual(["Stop"]);
    },
  );

  it("Enter with a draft while busy still submits through the prompt path once", async () => {
    const stop = vi.fn();
    const submit = vi.fn().mockResolvedValue(undefined);
    const textbox = mount({ inFlight: true, stop, submit });

    fireEvent.change(textbox, { target: { value: "queue this" } });
    expect(composerButtons()).toEqual(["Send"]);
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

    const stopButton = screen.getByRole("button", { name: "Stop" });
    fireEvent.click(stopButton);
    fireEvent.click(stopButton);
    expect(stop).toHaveBeenCalledOnce();
    expect(stopButton).toHaveProperty("disabled", true);

    // Typing while stop is in flight switches to a disabled Send and blocks Enter.
    fireEvent.change(textbox, { target: { value: "wait for the stop" } });
    expect(composerButtons()).toEqual(["Send"]);
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      true,
    );
    fireEvent.keyDown(textbox, { key: "Enter" });
    expect(submit).not.toHaveBeenCalled();
    expect(textbox.value).toBe("wait for the stop");

    await act(async () => pending.resolve());
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      false,
    );
  });

  it(
    "keeps the single Stop control for an empty busy draft",
    () => {
      mount({ inFlight: true });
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

  it("keeps Send locked while follow-up submit settles, then returns to Stop once settled", async () => {
    const pendingSubmit = deferred();
    const stop = vi.fn().mockResolvedValue(undefined);
    const submit = vi.fn(() => pendingSubmit.promise);
    const textbox = mount({ inFlight: true, stop, submit });

    fireEvent.change(textbox, { target: { value: "pasted follow-up" } });
    expect(composerButtons()).toEqual(["Send"]);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(submit).toHaveBeenCalledOnce();

    // While submit is settling, keep single disabled Send so a double-click cannot hit Stop.
    expect(composerButtons()).toEqual(["Send"]);
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", true);

    await act(async () => pendingSubmit.resolve());

    // Once settled and box is empty while still working, Stop returns and fires immediately.
    expect(composerButtons()).toEqual(["Stop"]);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    });
    expect(stop).toHaveBeenCalledOnce();
  });

  it("is one button with two signs: it keeps the focus and the old sign flies off", () => {
    const moved: Element[] = [];
    Element.prototype.animate = function (this: Element) {
      moved.push(this);
      return { cancel: vi.fn(), pause: vi.fn(), play: vi.fn() } as unknown as Animation;
    } as typeof Element.prototype.animate;
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    try {
      const textbox = mount({ inFlight: true });
      const button = screen.getByRole("button", { name: "Stop" });
      button.focus();
      fireEvent.change(textbox, { target: { value: "next" } });
      expect(screen.getByRole("button", { name: "Send" })).toBe(button);
      expect(document.activeElement).toBe(button);
      expect(moved.filter((one) => button.contains(one))).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(Element.prototype, "animate");
    }
  });

  it("a press that began on Send never stops the turn", async () => {
    const stop = vi.fn();
    const textbox = mount({ inFlight: true, stop });
    fireEvent.change(textbox, { target: { value: "next" } });
    const send = screen.getByRole("button", { name: "Send" });
    await act(async () => { fireEvent.click(send, { detail: 1 }); });
    fireEvent.click(screen.getByRole("button", { name: "Stop" }), { detail: 2 });
    fireEvent.change(textbox, { target: { value: "more" } });
    fireEvent.pointerDown(screen.getByRole("button", { name: "Send" }));
    fireEvent.change(textbox, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Stop" }), { detail: 1 });
    expect(stop).not.toHaveBeenCalled();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Stop" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Stop" }), { detail: 1 }); });
    expect(stop).toHaveBeenCalledOnce();
  });

  it("Space held on Send while the box empties never stops the turn, and a new press on Stop does", async () => {
    const stop = vi.fn();
    const textbox = mount({ inFlight: true, stop });
    fireEvent.change(textbox, { target: { value: "next" } });
    fireEvent.keyDown(screen.getByRole("button", { name: "Send" }), { key: " " });
    fireEvent.change(textbox, { target: { value: "" } });
    const button = screen.getByRole("button", { name: "Stop" });
    fireEvent.keyDown(button, { key: " ", repeat: true });
    fireEvent.keyUp(button, { key: " " });
    fireEvent.click(button, { detail: 0 });
    expect(stop).not.toHaveBeenCalled();
    fireEvent.keyDown(button, { key: " " });
    fireEvent.keyUp(button, { key: " " });
    await act(async () => { fireEvent.click(button, { detail: 0 }); });
    expect(stop).toHaveBeenCalledOnce();
  });
});
