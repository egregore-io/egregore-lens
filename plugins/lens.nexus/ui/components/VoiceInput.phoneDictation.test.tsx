// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "@/ui/features/chat/chatContractContext";
import { Composer } from "@/ui/features/chat/composer/Composer";
const mobileConnection = vi.hoisted(() => {
  let status: "connecting" | "connected" | "reconnecting" | "disconnected" = "connected";
  const listeners = new Set<() => void>();
  return {
    get: () => status,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next: "connecting" | "connected" | "reconnecting" | "disconnected") => {
      status = next;
      for (const listener of [...listeners]) listener();
    },
  };
});

vi.mock("@/runtime/mobile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/mobile")>();
  return {
    ...actual,
    getMobileConnectionStatus: () => mobileConnection.get(),
    subscribeMobileConnection: (listener: () => void) => mobileConnection.subscribe(listener),
  };
});

import { ComposerDraft } from "@/ui/features/chat/composer/ComposerDraft";
import { VoiceInput } from "./VoiceInput";
import type { PluginContext } from "../plugin-api";

type SpeechResult = { isFinal: boolean; 0: { transcript: string } };
class FakeSpeechRecognition {
  static instances: FakeSpeechRecognition[] = [];
  lang = "";
  interimResults = false;
  continuous = false;
  onstart: (() => void) | null = null;
  onresult: ((event: { results: SpeechResult[] }) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  start = vi.fn(() => {
    FakeSpeechRecognition.instances.push(this);
  });
  stop = vi.fn(() => {
    this.onend?.();
  });
  abort = vi.fn();
}

const submit = vi.fn(async () => {});
const backend = {
  invoke: vi.fn(async () => ({ models: [] })),
} as unknown as PluginContext["backend"];

function enablePhoneMode() {
  localStorage.removeItem("lens.phone.dictation");
  document.documentElement.setAttribute("data-lens-mobile", "true");
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal("SpeechRecognition", FakeSpeechRecognition);
  mobileConnection.set("connected");
}

function makeContract(
  inFlight: boolean,
  messages: Array<{ id: string; role: "assistant" | "user"; content: string; timestamp: number }> = [],
) {
  return createChatPlaneContract().buildConversation({
    identity: { chatId: "phone-chat", scope: "primary", sessionId: "s-1" },
    transcript: {
      messages,
      rows: [],
    },
    composer: { submit, inFlight },
  });
}

beforeEach(() => {
  FakeSpeechRecognition.instances = [];
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  localStorage.removeItem("lens.phone.dictation");
  document.documentElement.removeAttribute("data-lens-mobile");
  mobileConnection.set("connected");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("phone dictation survives incoming messages while recording", () => {
  it("keeps recording uninterrupted when an incoming message flips inFlight to true mid-sentence", async () => {
    enablePhoneMode();
    const store = new ComposerDraft();

    const renderView = (
      inFlight: boolean,
      messages: Array<{ id: string; role: "assistant" | "user"; content: string; timestamp: number }> = [],
    ) => (
      <ChatContractProvider contract={makeContract(inFlight, messages)}>
        <Composer
          draftStore={store}
          draftAction={(capture) => <VoiceInput capture={capture} backend={backend} />}
        />
      </ChatContractProvider>
    );

    const view = render(renderView(false, []));
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;

    // 1. User taps mic on empty phone composer and starts speaking.
    fireEvent.click(screen.getByLabelText("Start voice input"));
    expect(FakeSpeechRecognition.instances).toHaveLength(1);
    const rec = FakeSpeechRecognition.instances[0]!;
    act(() => {
      rec.onstart?.();
      rec.onresult?.({
        results: [{ isFinal: true, 0: { transcript: "First half of sentence" } }],
      });
    });
    expect(await screen.findByLabelText("Finish voice input")).toBeTruthy();

    // 2. An incoming agent turn/message arrives while user is still speaking (inFlight -> true).
    view.rerender(
      renderView(true, [{ id: "m1", role: "assistant", content: "Agent update arrived", timestamp: Date.now() }]),
    );

    // Dictation MUST NOT abort or unmount; Finish voice input stays active.
    expect(rec.abort).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Finish voice input")).toBeTruthy();
    expect(screen.queryByLabelText("Stop")).toBeNull();

    // 3. User finishes speaking and taps Finish -> all words are preserved in the draft.
    act(() => {
      rec.onresult?.({
        results: [
          { isFinal: true, 0: { transcript: "First half of sentence" } },
          { isFinal: true, 0: { transcript: "and second half" } },
        ],
      });
    });
    fireEvent.click(screen.getByLabelText("Finish voice input"));

    await waitFor(() =>
      expect(input.value).toBe("First half of sentence and second half"),
    );
    expect(rec.abort).not.toHaveBeenCalled();
  });

  it("keeps recording uninterrupted across a transient mobile relay disconnect/reconnect", async () => {
    enablePhoneMode();
    const store = new ComposerDraft();

    const view = render(
      <ChatContractProvider contract={makeContract(false, [])}>
        <Composer
          draftStore={store}
          draftAction={(capture) => <VoiceInput capture={capture} backend={backend} />}
        />
      </ChatContractProvider>,
    );
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;

    fireEvent.click(screen.getByLabelText("Start voice input"));
    const rec = FakeSpeechRecognition.instances[0]!;
    act(() => {
      rec.onstart?.();
      rec.onresult?.({
        results: [{ isFinal: true, 0: { transcript: "Still dictating" } }],
      });
    });
    expect(await screen.findByLabelText("Finish voice input")).toBeTruthy();

    // Transient mobile WebSocket drop + reconnect while dictating.
    act(() => mobileConnection.set("reconnecting"));
    expect(rec.abort).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Finish voice input")).toBeTruthy();
    act(() => mobileConnection.set("connected"));

    // Finish dictation and confirm words land cleanly in the draft.
    fireEvent.click(screen.getByLabelText("Finish voice input"));
    await waitFor(() => expect(input.value).toBe("Still dictating"));
    expect(view.container).toBeTruthy();
  });

  it("automatically recovers from a transient mid-recording audio interruption without losing words", async () => {
    vi.useFakeTimers();
    enablePhoneMode();
    const store = new ComposerDraft();

    render(
      <ChatContractProvider contract={makeContract(false, [])}>
        <Composer
          draftStore={store}
          draftAction={(capture) => <VoiceInput capture={capture} backend={backend} />}
        />
      </ChatContractProvider>,
    );
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;

    fireEvent.click(screen.getByLabelText("Start voice input"));
    const first = FakeSpeechRecognition.instances[0]!;
    act(() => {
      first.onstart?.();
      first.onresult?.({
        results: [{ isFinal: true, 0: { transcript: "Before notification" } }],
      });
    });
    expect(screen.getByLabelText("Finish voice input")).toBeTruthy();

    // Incoming OS notification sound causes a transient audio-capture interruption.
    act(() => {
      first.onerror?.({ error: "audio-capture" });
    });

    // Recognizer restarts cleanly after short backoff instead of ending dictation.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(FakeSpeechRecognition.instances).toHaveLength(2);
    const second = FakeSpeechRecognition.instances[1]!;
    act(() => {
      second.onstart?.();
      second.onresult?.({
        results: [{ isFinal: true, 0: { transcript: "after notification" } }],
      });
    });
    expect(screen.getByLabelText("Finish voice input")).toBeTruthy();

    // Tap Finish -> both halves are preserved seamlessly.
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Finish voice input"));
      await Promise.resolve();
    });
    expect(input.value).toBe("Before notification after notification");
  });

  it("recovers native Android lensSpeech port from mid-dictation busy/audio-capture errors and keeps recording", async () => {
    vi.useFakeTimers();
    enablePhoneMode();
    const port = {
      postMessage: vi.fn<(data: string) => void>(),
      onmessage: null as ((event: { data: string }) => void) | null,
    };
    vi.stubGlobal("lensSpeech", port);
    const store = new ComposerDraft();

    render(
      <ChatContractProvider contract={makeContract(false, [])}>
        <Composer
          draftStore={store}
          draftAction={(capture) => <VoiceInput capture={capture} backend={backend} />}
        />
      </ChatContractProvider>,
    );
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;

    const sendNative = (callIndex: number, type: string, payload: { text?: string; error?: string } = {}) => {
      const id = JSON.parse(port.postMessage.mock.calls[callIndex]![0]).id;
      port.onmessage?.({ data: JSON.stringify({ id, type, ...payload }) });
    };

    fireEvent.click(screen.getByLabelText("Start voice input"));
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    act(() => {
      sendNative(0, "ready");
      sendNative(0, "final", { text: "Part one" });
    });
    expect(screen.getByLabelText("Finish voice input")).toBeTruthy();

    // Pause restart fires attempt 2; incoming notification interrupts attempt 2 with busy.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(port.postMessage).toHaveBeenCalledTimes(2);
    act(() => {
      sendNative(1, "error", { error: "busy" });
    });

    // Recovers automatically on attempt 3 without dropping "Part one".
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(port.postMessage).toHaveBeenCalledTimes(3);
    act(() => {
      sendNative(2, "ready");
      sendNative(2, "partial", { text: "part two" });
    });

    await act(async () => {
      fireEvent.click(screen.getByLabelText("Finish voice input"));
    });
    act(() => {
      sendNative(2, "final", { text: "part two" });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(input.value).toBe("Part one part two");
  });

  it("preserves confirmed words if browser-originated aborted errors exhaust transient retries", async () => {
    vi.useFakeTimers();
    enablePhoneMode();
    const store = new ComposerDraft();

    render(
      <ChatContractProvider contract={makeContract(false, [])}>
        <Composer
          draftStore={store}
          draftAction={(capture) => <VoiceInput capture={capture} backend={backend} />}
        />
      </ChatContractProvider>,
    );
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;

    fireEvent.click(screen.getByLabelText("Start voice input"));
    const first = FakeSpeechRecognition.instances[0]!;
    act(() => {
      first.onstart?.();
      first.onresult?.({
        results: [{ isFinal: true, 0: { transcript: "Saved words" } }],
      });
      first.onerror?.({ error: "aborted" });
    });

    // Exhaust all 3 transient retries (200ms, 400ms, 800ms).
    for (const delay of [250, 450, 850]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay);
      });
      const latest = FakeSpeechRecognition.instances.at(-1)!;
      act(() => {
        latest.onerror?.({ error: "aborted" });
      });
    }
    await act(async () => {
      await Promise.resolve();
    });

    // Confirmed words are preserved in the draft and ready to send (never discarded).
    expect(input.value).toBe("Saved words");
    expect(screen.getByLabelText("Send")).toBeTruthy();
  });
});
