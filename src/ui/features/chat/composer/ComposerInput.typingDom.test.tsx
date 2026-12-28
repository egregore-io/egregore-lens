// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildChatContract, createUnavailableChatAddOns } from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";
import { ComposerInput } from "./ComposerInput";
import { ComposerDraft } from "./ComposerDraft";

function makeContract() {
  const unavailable = createUnavailableChatAddOns("not available");
  return buildChatContract({
    core: {
      identity: { chatId: "chat-1", scope: "primary", sessionId: "session-1" },
      transcript: {
        hydrationStatus: "idle",
        messages: [],
        projectionMode: "current_surface",
        rows: [],
        snapshot: null,
        toolCalls: [],
        viewport: null,
      },
      composer: { mode: "stream", placeholder: "Message", readonly: false, submit: vi.fn() },
      lifecycle: {
        activeSessionMeta: null,
        bootError: null,
        inFlight: false,
        ready: true,
        status: "ready",
      },
    },
    addOns: unavailable,
  });
}

function spyDefaultValue(textarea: HTMLTextAreaElement) {
  const orig = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "defaultValue")!;
  const setSpy = vi.fn();
  Object.defineProperty(textarea, "defaultValue", {
    configurable: true,
    get: () => orig.get!.call(textarea),
    set: (value: string) => {
      setSpy(value);
      orig.set!.call(textarea, value);
    },
  });
  return setSpy;
}

function spyValue(textarea: HTMLTextAreaElement) {
  const orig = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!;
  const setSpy = vi.fn();
  Object.defineProperty(textarea, "value", {
    configurable: true,
    get: () => orig.get!.call(textarea),
    set: (value: string) => {
      setSpy(value);
      orig.set!.call(textarea, value);
    },
  });
  return setSpy;
}

describe("ComposerInput textarea DOM writes while typing", () => {
  afterEach(cleanup);
  it("never mutates defaultValue or redundantly writes value during typing, paste, IME, and undo/redo", () => {
    const store = new ComposerDraft();
    render(
      <ChatContractProvider contract={makeContract()}>
        <ComposerInput placeholder="Message" draftStore={store} />
      </ChatContractProvider>,
    );
    const textarea = screen.getByPlaceholderText("Message") as HTMLTextAreaElement;

    const defaultValueSpy = spyDefaultValue(textarea);
    const valueSpy = spyValue(textarea);

    for (const next of ["h", "he", "hel", "hell", "hello"]) {
      fireEvent.change(textarea, { target: { value: next } });
    }
    expect(textarea.value).toBe("hello");
    expect(store.getSnapshot().text).toBe("hello");
    expect(defaultValueSpy).not.toHaveBeenCalled();
    // Testing Library calls the prototype setter directly; our code adds 0 value writes while typing.
    expect(valueSpy).not.toHaveBeenCalled();

    fireEvent.compositionStart(textarea);
    fireEvent.compositionUpdate(textarea, { data: "か" });
    fireEvent.change(textarea, { target: { value: "hello か" } });
    fireEvent.compositionEnd(textarea, { data: "漢" });
    fireEvent.change(textarea, { target: { value: "hello 漢" } });
    expect(textarea.value).toBe("hello 漢");
    expect(store.getSnapshot().text).toBe("hello 漢");
    expect(defaultValueSpy).not.toHaveBeenCalled();

    fireEvent.paste(textarea);
    fireEvent.change(textarea, { target: { value: "hello 漢 pasted block" } });
    expect(textarea.value).toBe("hello 漢 pasted block");
    expect(store.getSnapshot().text).toBe("hello 漢 pasted block");
    expect(defaultValueSpy).not.toHaveBeenCalled();

    valueSpy.mockClear();
    fireEvent.change(textarea, { target: { value: "hello 漢" } });
    fireEvent.change(textarea, { target: { value: "hello 漢 pasted block" } });
    expect(valueSpy).not.toHaveBeenCalled();
    expect(defaultValueSpy).not.toHaveBeenCalled();
  });

  it("syncs external draft updates (quote, dictation, @ insert, clear after send) without touching defaultValue", () => {
    const store = new ComposerDraft();
    render(
      <ChatContractProvider contract={makeContract()}>
        <ComposerInput placeholder="Message" draftStore={store} />
      </ChatContractProvider>,
    );
    const textarea = screen.getByPlaceholderText("Message") as HTMLTextAreaElement;
    const defaultValueSpy = spyDefaultValue(textarea);

    act(() => {
      store.setText("quoted text from outside");
    });
    expect(textarea.value).toBe("quoted text from outside");
    expect(defaultValueSpy).not.toHaveBeenCalled();

    act(() => {
      store.setText("quoted text from outside @alice ");
    });
    expect(textarea.value).toBe("quoted text from outside @alice ");
    expect(defaultValueSpy).not.toHaveBeenCalled();

    act(() => {
      store.setText("");
    });
    expect(textarea.value).toBe("");
    expect(defaultValueSpy).not.toHaveBeenCalled();
  });

  it("syncs controlled value prop updates without rewriting defaultValue", () => {
    const contract = makeContract();
    const { rerender } = render(
      <ChatContractProvider contract={contract}>
        <ComposerInput placeholder="Message" value="one" onChange={() => {}} />
      </ChatContractProvider>,
    );
    const textarea = screen.getByPlaceholderText("Message") as HTMLTextAreaElement;
    expect(textarea.value).toBe("one");

    const defaultValueSpy = spyDefaultValue(textarea);
    rerender(
      <ChatContractProvider contract={contract}>
        <ComposerInput placeholder="Message" value="two" onChange={() => {}} />
      </ChatContractProvider>,
    );
    expect(textarea.value).toBe("two");
    expect(defaultValueSpy).not.toHaveBeenCalled();
  });

  it("keeps textarea.value empty after a wrapping form resets without touching defaultValue", () => {
    const store = new ComposerDraft();
    render(
      <ChatContractProvider contract={makeContract()}>
        <form data-testid="wrap">
          <ComposerInput placeholder="Message" draftStore={store} />
        </form>
      </ChatContractProvider>,
    );
    const textarea = screen.getByPlaceholderText("Message") as HTMLTextAreaElement;
    const form = screen.getByTestId("wrap") as HTMLFormElement;
    const defaultValueSpy = spyDefaultValue(textarea);

    fireEvent.change(textarea, { target: { value: "unsent draft" } });
    expect(textarea.value).toBe("unsent draft");

    act(() => {
      form.reset();
    });
    expect(textarea.value).toBe("");
    expect(defaultValueSpy).not.toHaveBeenCalled();
  });

  it("preserves mid-text caret on external update and never overwrites an open IME composition", () => {
    const store = new ComposerDraft();
    render(
      <ChatContractProvider contract={makeContract()}>
        <ComposerInput placeholder="Message" draftStore={store} />
      </ChatContractProvider>,
    );
    const textarea = screen.getByPlaceholderText("Message") as HTMLTextAreaElement;
    const defaultValueSpy = spyDefaultValue(textarea);

    fireEvent.change(textarea, { target: { value: "hello world" } });
    textarea.focus();
    textarea.setSelectionRange(5, 5);

    // External update while caret is in the middle must keep caret at index 5.
    act(() => {
      store.setText("hello brave world");
    });
    expect(textarea.value).toBe("hello brave world");
    expect(textarea.selectionStart).toBe(5);
    expect(textarea.selectionEnd).toBe(5);
    expect(defaultValueSpy).not.toHaveBeenCalled();

    // Open IME composition: external updates must never overwrite node.value mid-composition.
    fireEvent.compositionStart(textarea);
    fireEvent.change(textarea, { target: { value: "hello brave world か" } });
    act(() => {
      store.setText("external overwrite attempt");
    });
    expect(textarea.value).toBe("hello brave world か");
    fireEvent.compositionEnd(textarea, { data: "漢" });
    fireEvent.change(textarea, { target: { value: "hello brave world 漢" } });
    expect(textarea.value).toBe("hello brave world 漢");
    expect(store.getSnapshot().text).toBe("hello brave world 漢");
    expect(defaultValueSpy).not.toHaveBeenCalled();
  });

  it("reconciles visible and submitted draft on form reset and IME composition end without trailing change", async () => {
    const store = new ComposerDraft();
    const send = vi.fn<(text: string) => Promise<void>>(async () => {});
    render(
      <ChatContractProvider contract={makeContract()}>
        <form data-testid="reset-form">
          <ComposerInput placeholder="Message" draftStore={store} onSubmit={send} />
        </form>
      </ChatContractProvider>,
    );
    const textarea = screen.getByPlaceholderText("Message") as HTMLTextAreaElement;
    const form = screen.getByTestId("reset-form") as HTMLFormElement;
    const defaultValueSpy = spyDefaultValue(textarea);

    // Form reset clears both visible textarea and submitted draft so Enter sends nothing.
    fireEvent.change(textarea, { target: { value: "unsent draft" } });
    act(() => {
      form.reset();
    });
    await act(async () => {});
    expect(textarea.value).toBe("");
    await act(async () => {
      fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    });
    expect(send).not.toHaveBeenCalled();
    expect(defaultValueSpy).not.toHaveBeenCalled();

    // IME composition end without a trailing change reconciles draft with visible text before Enter.
    fireEvent.compositionStart(textarea);
    fireEvent.change(textarea, { target: { value: "か" } });
    act(() => {
      store.setText("external");
    });
    fireEvent.compositionEnd(textarea, { data: "か" });
    await act(async () => {});
    expect(textarea.value).toBe("か");
    await act(async () => {
      fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toBe("か");
    expect(defaultValueSpy).not.toHaveBeenCalled();
  });

  it("isolates textarea DOM and late IME compositionEnd or trailing change when draftStore switches", async () => {
    const contract = makeContract();
    const storeA = new ComposerDraft();
    const storeB = new ComposerDraft();
    storeB.setText("B unsent");

    const { rerender } = render(
      <ChatContractProvider contract={contract}>
        <ComposerInput placeholder="Message" draftStore={storeA} />
      </ChatContractProvider>,
    );
    const nodeA = screen.getByPlaceholderText("Message") as HTMLTextAreaElement;
    fireEvent.compositionStart(nodeA);
    fireEvent.change(nodeA, { target: { value: "A か" } });
    expect(storeA.getSnapshot().text).toBe("A か");

    // Switch to draft B while A's composition is open.
    rerender(
      <ChatContractProvider contract={contract}>
        <ComposerInput placeholder="Message" draftStore={storeB} />
      </ChatContractProvider>,
    );
    const nodeB = screen.getByPlaceholderText("Message") as HTMLTextAreaElement;
    expect(nodeB).not.toBe(nodeA);
    expect(nodeB.value).toBe("B unsent");

    // Late compositionEnd and trailing change on A's old textarea must not leak into B.
    fireEvent.compositionEnd(nodeA, { data: "か" });
    fireEvent.change(nodeA, { target: { value: "A 漢" } });
    await act(async () => {});
    expect(nodeB.value).toBe("B unsent");
    expect(storeB.getSnapshot().text).toBe("B unsent");
    expect(storeA.getSnapshot().text).toBe("A か");
  });
});
