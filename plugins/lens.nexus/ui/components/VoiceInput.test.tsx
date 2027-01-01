// @vitest-environment jsdom
import { HOLD_MS } from "@/ui/design/patterns/phone";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "@/ui/features/chat/chatContractContext";
import { Composer } from "@/ui/features/chat/composer/Composer";
import { ComposerDraft } from "@/ui/features/chat/composer/ComposerDraft";
import { describeDesigns } from "@/testing/composerDesigns";
import { VoiceInput } from "./VoiceInput";
import type { PluginContext } from "../plugin-api";

class Recorder {
  static current: Recorder;
  static clip = new Blob(["clip"]);
  static isTypeSupported = (type: string) => type.startsWith("audio/webm");
  mimeType = "audio/webm;codecs=opus";
  state = "inactive";
  onstop?: () => void;
  ondataavailable?: (event: { data: Blob }) => void;
  start() { this.state = "recording"; Recorder.current = this; }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: Recorder.clip });
    this.onstop?.();
  }
}
const stop = vi.fn();
vi.mock("../phoneSpeech", () => ({
  recognizePhone: (_: AbortSignal, ready: (stop: () => void) => void, preview: (text:string) => void) =>
    new Promise<string>(resolve => {
      ready(() => resolve("raw words"));
      preview("raw");
    }),
}));
const stream = { getTracks: () => [{ stop }] };
const getUserMedia = vi.fn(async () => stream);
const transcribe = vi.fn(async () => ({ text: "  new words  " }));
const route = { name: "whisper", revision: "a".repeat(64), type: "speech-to-text" };
const bind = vi.fn(async () => ({ warming: false }));
const models = vi.fn(async (): Promise<{ type: string; keyRef?: string }[]> => [{ type: "speech-to-text" }]);
const registry = vi.fn(async (): Promise<{ models: Array<Record<string, unknown>> }> => ({
  models: [{ ...route, enabled: true }],
}));
vi.mock("../modelRegistry", () => ({
  getRegistry: () => registry(),
  subscribeRegistry: (_: unknown, listener: (result: unknown) => void) => {
    let active = true;
    void models().then(entries => {
      if (active) listener({ models: entries.map(entry => ({ ...route, ...entry, enabled: !entry.keyRef })) });
    });
    return () => { active = false; };
  },
}));
const handle = { stream: "x".repeat(48) };
const answer = async (verb: string) => {
  if (verb === "model_ready") return bind();
  if (verb === "model_listen") return handle;
  if (["model_upload", "model_finish", "model_cancel"].includes(verb)) return {};
  if (verb === "model_pull") return { done: true, ...await transcribe() };
  throw Error("unexpected request");
};
const invoke = vi.fn(answer);
const backend = { invoke } as unknown as PluginContext["backend"];
const submit = vi.fn();
const draft = () => {
  const store = new ComposerDraft();
  store.setText("Hello world");
  return store;
};
function mount({ empty = false, inFlight = false, attachments = false } = {}) {
  const store = draft();
  if (empty) store.setText("");
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "one", scope: "primary", sessionId: "s" },
    transcript: { messages: [], rows: [] },
    composer: { submit, inFlight },
    ...(attachments ? { addOns: { attachments: { available: true, kinds: ["image"] as const } } } : {}),
  });
  const view = (owner: ComposerDraft) => <ChatContractProvider contract={contract}>
    <Composer draftStore={owner} draftAction={capture => <VoiceInput capture={capture} backend={backend} />} />
  </ChatContractProvider>;
  const mounted = render(view(store));
  const input = screen.getByRole("textbox") as HTMLTextAreaElement;
  input.setSelectionRange(5, 5);
  return { store, input, switchTo: (next: ComposerDraft) => mounted.rerender(view(next)) };
}
const start = async () => {
  fireEvent.click(screen.getByLabelText("Start voice input"));
  const finish = await screen.findByLabelText("Finish voice input");
  await waitFor(() => expect(finish.hasAttribute("disabled")).toBe(false));
  return finish;
};

beforeEach(() => {
  // Composer cleanup after dictation has its own suite (VoiceInput.cleanup.test.tsx).
  localStorage.setItem("lens.nexus.dictationCleanup", "off");
  Recorder.clip = new Blob(["clip"]);
  vi.clearAllMocks();
  invoke.mockImplementation(answer);
  vi.stubGlobal("MediaRecorder", Recorder);
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
});
afterEach(() => {
  cleanup();
  localStorage.removeItem("lens.phone.dictation");
  localStorage.removeItem("lens.nexus.dictationCleanup");
  document.documentElement.removeAttribute("data-lens-mobile");
  Reflect.deleteProperty(navigator, "mediaDevices");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function phone() {
  localStorage.setItem("lens.phone.dictation", "whisper");
  document.documentElement.setAttribute("data-lens-mobile", "");
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
}

describeDesigns("voice input", (design) => {
it.each([false, true])("with composer cleanup off, keeps voice provenance for Send and drops it on replacement (typed %s)", async typed => {
  phone();
  localStorage.removeItem("lens.phone.dictation");
  const { input } = mount({empty:true});
  const finish = await start();
  expect(screen.getByText("raw")).toBeTruthy();
  expect(input.placeholder).not.toBe("raw");
  expect(input.value).toBe("");
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(finish);
  await waitFor(() => expect(input.value).toBe("raw words"));
  expect(invoke).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  if (typed) fireEvent.change(input, {target:{value:"Typed instead"}});
  fireEvent.click(screen.getByRole("button", {name:/^send/i}));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0]![0].voiceContext).toEqual(typed ? undefined : {
    before:"", selection:"", after:"", cue:"sorry",
  });
});

it("does not insert a late phone result after cancellation", async () => {
  phone();
  localStorage.removeItem("lens.phone.dictation");
  const {input} = mount({empty:true});
  await start();
  fireEvent.click(screen.getByLabelText("Cancel voice input"));
  expect(input.placeholder).not.toBe("raw");
  expect(input.value).toBe("");
  expect(invoke).not.toHaveBeenCalled();
});

it("shows a retry after switching away during cold start and never records in the background", async () => {
  phone();
  bind.mockResolvedValueOnce({ warming: true });
  mount({ empty: true });
  await screen.findByLabelText("Start voice input");
  fireEvent.click(screen.getByLabelText("Start voice input"));
  await screen.findByText("Voice starting…");
  const hidden = vi.spyOn(document, "hidden", "get");
  try {
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    hidden.mockReturnValue(false);
    fireEvent(document, new Event("visibilitychange"));
    expect(screen.getByRole("status").textContent).toMatch(/tap.*mic/i);
    expect(getUserMedia).not.toHaveBeenCalled();
    await start();
    expect(getUserMedia).toHaveBeenCalledOnce();
  } finally {
    hidden.mockRestore();
  }
});

it("does not start recording while the on-demand provider warms", async () => {
  phone();
  bind.mockResolvedValueOnce({ warming: true });
  mount({ empty: true });
  fireEvent.click(await screen.findByLabelText("Start voice input"));
  await screen.findByText("Voice starting…");
  expect(screen.getByLabelText("Finish voice input").hasAttribute("disabled")).toBe(true);
  expect(screen.getByLabelText("Send what is said").hasAttribute("disabled")).toBe(true);
  expect(getUserMedia).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByLabelText("Finish voice input").hasAttribute("disabled")).toBe(false), { timeout: 4000 });
  expect(getUserMedia).toHaveBeenCalledOnce();
});

it("reuses the phone Send slot for recording, then leaves the transcript ready to send", async () => {
  phone();
  const { input } = mount({ empty: true });
  const mic = await screen.findByLabelText("Start voice input");
  const slot = mic.closest(".lens-composer-send-slot");
  expect(slot).toBeTruthy();
  expect(screen.queryByLabelText("Send")).toBeNull();
  expect(bind).not.toHaveBeenCalled();
  const finish = await start();
  expect(slot?.contains(finish)).toBe(true);
  fireEvent.click(finish);
  await waitFor(() => expect(input.value).toBe("new words"));
  expect(slot?.contains(screen.getByLabelText("Send"))).toBe(true);
  expect(screen.getByLabelText("Start voice input")).toBeTruthy();
  expect(submit).not.toHaveBeenCalled();
});

it.each([
  { entries: [] },
  { entries: [{ type: "text-to-speech" }] },
  { entries: [{ type: "speech-to-text", keyRef: "secret://missing" }] },
])("keeps Send without usable STT on phone: $entries", async ({ entries }) => {
  phone();
  models.mockResolvedValueOnce(entries);
  mount({ empty: true });
  await waitFor(() => expect(models).toHaveBeenCalledOnce());
  expect(screen.queryByLabelText("Start voice input")).toBeNull();
  expect(screen.getByLabelText("Send")).toBeTruthy();
  expect(getUserMedia).not.toHaveBeenCalled();
});

it("preserves phone Stop and attachment-only Send", async () => {
  phone();
  const { store } = mount({ empty: true, inFlight: true });
  expect(screen.getByLabelText("Stop")).toBeTruthy();
  expect(screen.queryByLabelText("Start voice input")).toBeNull();
  await waitFor(() => expect(models).toHaveBeenCalled());
  act(() => store.addAttachment({ id: "a", path: "/a.png", media_kind: "image" }));
  expect(screen.queryByLabelText("Stop")).toBeNull();
  expect(document.querySelector(".lens-composer-send-slot .lens-composer-send")).toBeTruthy();
  expect(await screen.findByLabelText("Start voice input")).toBeTruthy();
  expect(invoke).not.toHaveBeenCalled();
});

it("keeps a visible phone action during startup and recording", async () => {
  phone();
  mount({ empty: true });
  fireEvent.click(await screen.findByLabelText("Start voice input"));
  expect(document.querySelector(".lens-composer-send-slot .lens-composer-send")).toBeTruthy();
  await screen.findByLabelText("Finish voice input");
  expect(document.querySelector(".lens-composer-send-slot .lens-composer-send")).toBeTruthy();
});

/** Rests a finger on the round key until it listens. */
const hold = async (away = false) => {
  await screen.findByLabelText("Start voice input");
  const key = document.querySelector<HTMLElement>(".lens-composer-send")!;
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fireEvent.pointerDown(key, { button: 0, isPrimary: true, pointerId: 1, clientX: 300, clientY: 700 });
  act(() => void vi.advanceTimersByTime(HOLD_MS + 10));
  vi.useRealTimers();
  await waitFor(() => expect(Recorder.current?.state).toBe("recording"));
  await screen.findByText(/^Release to edit/);
  if (away) fireEvent.pointerMove(key, { pointerId: 1, clientX: 200, clientY: 700 });
  fireEvent.pointerUp(key, { pointerId: 1, clientX: away ? 200 : 300, clientY: 700 });
  fireEvent.click(key);
};

it.each([true, false])("keeps held dictation editable until Send (empty draft: %s)", async (empty) => {
  phone();
  vi.stubGlobal("PointerEvent", class extends MouseEvent {
    pointerId: number; isPrimary: boolean;
    constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerId = init.pointerId ?? 0; this.isPrimary = init.isPrimary ?? true; }
  });
  const { input } = mount({ empty });
  const original = input.value;
  await hold(true);
  await waitFor(() => expect(stop).toHaveBeenCalled());
  expect(input.value).toBe(original);
  expect(submit).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("Send what is said")).toBeNull();
  await hold();
  await waitFor(() => expect(input.value).toBe(empty ? "new words" : "Hello new words world"));
  expect(submit).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "Edited draft" } });
  const send = screen.getByLabelText("Send");
  fireEvent.pointerDown(send, { button: 0, isPrimary: true, pointerId: 2 });
  fireEvent.pointerUp(send, { pointerId: 2 });
  fireEvent.click(send);
  await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: "Edited draft" })));
  expect(submit).toHaveBeenCalledOnce();
});

it("sends the recording once when Send is tapped during dictation", async () => {
  phone();
  mount({ empty: true });
  await screen.findByLabelText("Start voice input");
  await start();
  fireEvent.click(screen.getByLabelText("Send what is said"));
  await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: "new words" })));
  expect(submit).toHaveBeenCalledOnce();
});

it("explains a browser microphone permission refusal", async () => {
  phone();
  getUserMedia.mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"));
  mount({ empty: true });
  fireEvent.click(await screen.findByLabelText("Start voice input"));
  await screen.findByText("Allow microphone access");
  expect(screen.getByLabelText("Start voice input")).toBeTruthy();
});

it("ends phone recording if typed input takes over the slot", async () => {
  phone();
  const { input } = mount({ empty: true });
  await screen.findByLabelText("Start voice input");
  await start();
  fireEvent.change(input, { target: { value: "typed" } });
  await waitFor(() => expect(stop).toHaveBeenCalledOnce());
  expect(input.value).toBe("typed");
  expect(transcribe).not.toHaveBeenCalled();
});

it("inserts at the captured desktop caret, never sends", async () => {
  const { input } = mount();
  expect(input.closest("[data-phone-composer]")).toBeNull();
  const finish = await start();
  input.setSelectionRange(11, 11);
  fireEvent.click(finish);
  await waitFor(() => expect(input.value).toBe("Hello new words world"));
  await waitFor(() => expect(input.selectionStart).toBe(15));
  expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
  expect(invoke.mock.calls).toEqual([
    ["model_ready", route], ["model_listen", {...route, before: "Hello", after: " world", selection: "", recent: ""}],
    ["model_upload", { ...handle, index: 0, audioBase64: "Y2xpcA==", mimeType: "audio/webm" }],
    ["model_finish", handle], ["model_pull", handle],
  ]);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
});

it("streams indexed frames during recording without finishing until Stop", async () => {
  mount();
  const finish = await start();
  Recorder.current.ondataavailable?.({ data: new Blob(["first"]) });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("model_upload",
    { ...handle, index: 0, audioBase64: "Zmlyc3Q=", mimeType: "audio/webm" }));
  expect(invoke).not.toHaveBeenCalledWith("model_finish", handle);
  fireEvent.click(finish);
  await waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledWith("model_upload",
    { ...handle, index: 1, audioBase64: "Y2xpcA==", mimeType: "audio/webm" });
});

it("discards a late transcript after an edit and undo", async () => {
  const { input, store } = mount();
  let complete!: (value: { text: string }) => void;
  transcribe.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  fireEvent.click(await start());
  await waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
  await act(async () => {
    store.setText("edit");
    store.setText("Hello world");
    complete({ text: "late" });
  });
  expect(input.value).toBe("Hello world");
  expect(submit).not.toHaveBeenCalled();
});

it("does not upload a recording after its draft is edited", async () => {
  const { store } = mount();
  const finish = await start();
  act(() => store.setText("new draft"));
  fireEvent.click(finish);
  await screen.findByText("Draft changed");
  expect(transcribe).not.toHaveBeenCalled();
  expect(store.getSnapshot().text).toBe("new draft");
});

it("ignores cancelled transcription even if the service finishes", async () => {
  const { input } = mount();
  let complete!: (value: { text: string }) => void;
  transcribe.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  fireEvent.click(await start());
  await waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByLabelText("Cancel voice input"));
  await act(async () => complete({ text: "late" }));
  expect(input.value).toBe("Hello world");
  expect(submit).not.toHaveBeenCalled();
});

it("cancels on a draft switch even when both drafts have identical text and revision", async () => {
  const { store, switchTo } = mount();
  await start();
  const next = draft();
  switchTo(next);
  await waitFor(() => expect(stop).toHaveBeenCalledOnce());
  expect(transcribe).not.toHaveBeenCalled();
  expect(next.getSnapshot().text).toBe(store.getSnapshot().text);
});

it("cancels before upload and releases a late microphone permission", async () => {
  mount();
  let grant!: (value: typeof stream) => void;
  getUserMedia.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
  fireEvent.click(screen.getByLabelText("Start voice input"));
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByLabelText("Cancel voice input"));
  await act(async () => grant(stream));
  expect(stop).toHaveBeenCalledOnce();
  expect(transcribe).not.toHaveBeenCalled();
});

it("does not request the microphone without an authorized destination", async () => {
  mount();
  bind.mockRejectedValueOnce(new Error("No configured destination"));
  fireEvent.click(screen.getByLabelText("Start voice input"));
  await screen.findByText("Voice unavailable");
  expect(getUserMedia).not.toHaveBeenCalled();
});

it("captures draft ownership before resolving a destination and honors cancellation", async () => {
  const { store } = mount();
  for (const cancel of [false, true]) {
    let grant!: (value: { warming: boolean }) => void;
    bind.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
    fireEvent.click(screen.getByLabelText("Start voice input"));
    await waitFor(() => expect(grant).toBeDefined());
    if (cancel) fireEvent.click(screen.getByLabelText("Cancel voice input"));
    else act(() => store.setText("edited"));
    await act(async () => grant({ warming: false }));
    expect(getUserMedia).not.toHaveBeenCalled();
  }
});

it("shows a safe failure instead of provider details", async () => {
  const { input } = mount();
  transcribe.mockRejectedValueOnce(new Error("private service information"));
  fireEvent.click(await start());
  await screen.findByText("Voice unavailable");
  expect(document.body.textContent).not.toContain("private service");
  expect(invoke).toHaveBeenCalledWith("model_cancel", handle);
  expect(input.value).toBe("Hello world");
});

it("replaces only the original selection at the one-minute deadline", async () => {
  const { input } = mount();
  input.setSelectionRange(6, 11);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => { fireEvent.click(screen.getByLabelText("Start voice input")); });
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  vi.useRealTimers();
  await waitFor(() => expect(input.value).toBe("Hello new words"));
  expect(stop).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
});

it("discards an oversized recording without upload", async () => {
  Recorder.clip = new Blob([new Uint8Array(6 * 1024 * 1024 + 1)]);
  mount();
  fireEvent.click(await start());
  await screen.findByText("Voice unavailable");
  expect(stop).toHaveBeenCalledOnce();
  expect(transcribe).not.toHaveBeenCalled();
});

it("discards audio if the page is backgrounded", async () => {
  mount();
  await start();
  fireEvent(window, new Event("pagehide"));
  await waitFor(() => expect(stop).toHaveBeenCalledOnce());
  expect(transcribe).not.toHaveBeenCalled();
});

it("surfaces actionable Voice unavailable reasons while hiding arbitrary backend errors", async () => {
  mount();

  // 1. Curated backend diagnostic (e.g. missing local runtime) surfaces directly.
  bind.mockRejectedValueOnce(
    new Error("Voice unavailable: local speech service is not running and whisper-cli was not found — check Voice settings."),
  );
  fireEvent.click(screen.getByLabelText("Start voice input"));
  await screen.findByText(/local speech service is not running and whisper-cli was not found/);

  // 2. IPC-wrapped curated diagnostic unwraps cleanly.
  bind.mockRejectedValueOnce(
    new Error("Command failed: Voice unavailable: local speech service is not running — check Voice settings."),
  );
  fireEvent.click(screen.getByLabelText("Start voice input"));
  await screen.findByText("Voice unavailable: local speech service is not running — check Voice settings.");

  // 3. Model configured with unsupported API key surfaces the specific reason.
  registry.mockResolvedValueOnce({
    models: [
      {
        ...route,
        enabled: false,
        disabledReason: "api_key_unsupported",
      },
    ],
  });
  fireEvent.click(screen.getByLabelText("Start voice input"));
  await screen.findByText(/configured model uses an API key/);

  // 4. No speech-to-text model enabled surfaces the specific reason.
  registry.mockResolvedValueOnce({ models: [] });
  fireEvent.click(screen.getByLabelText("Start voice input"));
  await screen.findByText(/no speech-to-text model is enabled/);
});

it.each(["desktop", "phone"] as const)(
  "voice dictation and image attachments coexist in every order on %s without auto-sending",
  async (surface) => {
    const attachmentA = { id: "img-a", label: "shot.png", path: "/tmp/shot.png", media_kind: "image" as const, mime_type: "image/png" };
    const attachmentB = { id: "img-b", label: "second.png", path: "/tmp/second.png", media_kind: "image" as const, mime_type: "image/png" };

    const setup = async () => {
      cleanup();
      vi.clearAllMocks();
      if (surface === "phone") phone();
      const mounted = mount({ empty: true, attachments: true });
      await screen.findByLabelText("Start voice input");
      return mounted;
    };

    // 1. Attach image first, then dictate, then Send.
    {
      const { store, input } = await setup();
      act(() => store.addAttachment(attachmentA));
      const finish = await start();
      fireEvent.click(finish);
      await waitFor(() => expect(input.value).toBe("new words"));
      expect(store.getSnapshot().attachments.map((a) => a.path)).toEqual(["/tmp/shot.png"]);
      expect(submit).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: /^send/i }));
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
      expect(submit.mock.calls[0]![0]).toMatchObject({
        text: "new words",
        attachments: [expect.objectContaining({ path: "/tmp/shot.png" })],
      });
    }

    // 2. Dictate first, then attach image, then Send.
    {
      const { store, input } = await setup();
      const finish = await start();
      fireEvent.click(finish);
      await waitFor(() => expect(input.value).toBe("new words"));
      act(() => store.addAttachment(attachmentA));
      expect(input.value).toBe("new words");
      expect(store.getSnapshot().attachments.map((a) => a.path)).toEqual(["/tmp/shot.png"]);
      expect(submit).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: /^send/i }));
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
      expect(submit.mock.calls[0]![0]).toMatchObject({
        text: "new words",
        attachments: [expect.objectContaining({ path: "/tmp/shot.png" })],
      });
    }

    // 3. Start recording, attach (and remove) an image while recording, finish, then Send.
    {
      const { store, input } = await setup();
      const finish = await start();
      act(() => store.addAttachment(attachmentA));
      act(() => store.addAttachment(attachmentB));
      act(() => store.removeAttachment(attachmentB.id));
      expect(stop).not.toHaveBeenCalled();
      expect(screen.getByLabelText("Finish voice input")).toBeTruthy();
      fireEvent.click(finish);
      await waitFor(() => expect(input.value).toBe("new words"));
      expect(store.getSnapshot().attachments.map((a) => a.path)).toEqual(["/tmp/shot.png"]);
      expect(submit).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: /^send/i }));
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
      expect(submit.mock.calls[0]![0]).toMatchObject({
        text: "new words",
        attachments: [expect.objectContaining({ path: "/tmp/shot.png" })],
      });
    }

    // 4. Start recording, finish (transcribing in flight), attach image while transcribing -> transcript lands with image.
    {
      const { store, input } = await setup();
      let resolveTranscribe!: (value: { text: string }) => void;
      transcribe.mockImplementationOnce(() => new Promise((resolve) => { resolveTranscribe = resolve; }));
      const finish = await start();
      fireEvent.click(finish);
      await waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1));
      act(() => store.addAttachment(attachmentA));
      await act(async () => { resolveTranscribe({ text: "caption after attach" }); });
      await waitFor(() => expect(input.value).toBe("caption after attach"));
      expect(store.getSnapshot().attachments.map((a) => a.path)).toEqual(["/tmp/shot.png"]);
      expect(submit).not.toHaveBeenCalled();
    }
  },
);

it("streams live desktop preview words while recording and replaces with accurate final pass without auto-sending", async () => {
  // 1. Empty desktop composer: live preview appears in placeholder as chunks stream,
  //    then final full pass lands in the composer value and clears preview.
  {
    const { input } = mount({ empty: true });
    let uploadCalls = 0;
    invoke.mockImplementation(async (verb: string) => {
      if (verb === "model_ready") return bind();
      if (verb === "model_listen") return handle;
      if (verb === "model_upload") {
        uploadCalls += 1;
        return {
          stream: handle.stream,
          preview: uploadCalls === 1 ? "first words" : "first words and more",
        };
      }
      if (["model_finish", "model_cancel"].includes(verb)) return {};
      if (verb === "model_pull") return { done: true, text: "First words and more, accurately." };
      throw Error("unexpected request");
    });

    const finish = await start();
    act(() => Recorder.current.ondataavailable?.({ data: new Blob(["c0"]) }));
    await waitFor(() => expect(input.placeholder).toBe("first words"));
    expect(input.value).toBe("");
    expect(submit).not.toHaveBeenCalled();

    act(() => Recorder.current.ondataavailable?.({ data: new Blob(["c1"]) }));
    await waitFor(() => expect(input.placeholder).toBe("first words and more"));
    expect(input.value).toBe("");

    fireEvent.click(finish);
    await waitFor(() => expect(input.value).toBe("First words and more, accurately."));
    expect(input.placeholder).not.toBe("first words and more");
    expect(submit).not.toHaveBeenCalled();
  }

  // 2. Non-empty desktop composer: live preview renders in inline preview bar while recording,
  //    then clears on finish and inserts final text at caret without touching attachments.
  {
    cleanup();
    const { store, input } = mount({ empty: false, attachments: true });
    act(() => store.addAttachment({ id: "img", path: "/tmp/pic.png", media_kind: "image" }));
    input.setSelectionRange(5, 5);
    invoke.mockImplementation(async (verb: string) => {
      if (verb === "model_ready") return bind();
      if (verb === "model_listen") return handle;
      if (verb === "model_upload") return { stream: handle.stream, preview: "live partial" };
      if (["model_finish", "model_cancel"].includes(verb)) return {};
      if (verb === "model_pull") return { done: true, text: "final accurate" };
      throw Error("unexpected request");
    });

    const finish = await start();
    act(() => Recorder.current.ondataavailable?.({ data: new Blob(["c0"]) }));
    await waitFor(() => {
      const bar = document.querySelector(".lens-composer-voice-preview");
      expect(bar?.textContent).toBe("live partial");
    });

    fireEvent.click(finish);
    await waitFor(() => expect(input.value).toBe("Hello final accurate world"));
    expect(document.querySelector(".lens-composer-voice-preview")).toBeNull();
    expect(store.getSnapshot().attachments.map((a) => a.path)).toEqual(["/tmp/pic.png"]);
    expect(submit).not.toHaveBeenCalled();
  }
});

it("starts beside Send in a narrow box, says that it records, and is stopped and sent from there", async () => {
  if (design === "today") return;
  const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() =>
    ({ width: 340, height: 40, top: 0, left: 0, right: 340, bottom: 40, x: 0, y: 0, toJSON() {} }) as DOMRect);
  try {
    const { input } = mount({ empty: true });
    fireEvent.click(await screen.findByLabelText("Start voice input"));
    const finish = await screen.findByLabelText("Finish voice input");
    expect(document.querySelector('.lens-composer-voice [role="status"]')?.textContent).toBe("Recording");
    expect(screen.getByLabelText("Cancel voice input")).toBeTruthy();
    fireEvent.click(finish);
    await waitFor(() => expect(input.value).toBe("new words"));
    expect(document.querySelector('.lens-composer-voice [role="status"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: "new words" })));
  } finally {
    rect.mockRestore();
  }
});
});
