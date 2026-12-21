// @vitest-environment jsdom
// Composer voice cleanup: after dictation stops, nexus.voice_cleanup tidies only the dictated span.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "@/ui/features/chat/chatContractContext";
import { Composer } from "@/ui/features/chat/composer/Composer";
import { ComposerDraft } from "@/ui/features/chat/composer/ComposerDraft";
import { VoiceInput } from "./VoiceInput";
import { cleanupDictation, saveDictationCleanup } from "../dictationCleanup";
import type { PluginContext } from "../plugin-api";

class Recorder {
  static isTypeSupported = (type: string) => type.startsWith("audio/webm");
  mimeType = "audio/webm;codecs=opus";
  state = "inactive";
  onstop?: () => void;
  ondataavailable?: (event: { data: Blob }) => void;
  start() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["clip"]) });
    this.onstop?.();
  }
}
vi.mock("../phoneSpeech", () => ({
  recognizePhone: (_: AbortSignal, ready: (stop: () => void) => void) =>
    new Promise<string>(resolve => ready(() => resolve("raw words"))),
}));
const route = { name: "whisper", revision: "a".repeat(64), type: "speech-to-text" };
vi.mock("../modelRegistry", () => ({
  getRegistry: async () => ({ models: [{ ...route, enabled: true }] }),
  subscribeRegistry: (_: unknown, listener: (result: unknown) => void) => {
    queueMicrotask(() => listener({ models: [{ ...route, enabled: true }] }));
    return () => {};
  },
}));

type Reply = { text: string; changed: boolean; skipped: boolean; reason: string | null; model: string | null; durationMs: number };
let cleanupReply: () => Promise<Reply>;
const reply = (text: string, extra: Partial<Reply> = {}): Reply =>
  ({ text, changed: true, skipped: false, reason: null, model: "m", durationMs: 600, ...extra });
const handle = { stream: "x".repeat(48) };
const invoke = vi.fn(async (verb: string, _args?: unknown) => {
  if (verb === "voice_cleanup") return cleanupReply();
  if (verb === "model_ready") return { warming: false };
  if (verb === "model_listen") return handle;
  if (["model_upload", "model_finish", "model_cancel"].includes(verb)) return {};
  if (verb === "model_pull") return { done: true, text: "  new words  " };
  throw Error("unexpected request");
});
const backend = { invoke } as unknown as PluginContext["backend"];
const submit = vi.fn();
function deferred() {
  let resolve!: (value: Reply) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Reply>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function mount(text = "Hello world", caret: [number, number] = [5, 5]) {
  const store = new ComposerDraft();
  store.setText(text);
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "one", scope: "primary", sessionId: "s" },
    transcript: { messages: [], rows: [] },
    composer: { submit, inFlight: false },
  });
  render(<ChatContractProvider contract={contract}>
    <Composer draftStore={store} draftAction={capture => <VoiceInput capture={capture} backend={backend} />} />
  </ChatContractProvider>);
  const input = screen.getByRole("textbox") as HTMLTextAreaElement;
  input.setSelectionRange(...caret);
  return { store, input };
}
async function dictate() {
  fireEvent.click(await screen.findByLabelText("Start voice input"));
  fireEvent.click(await screen.findByLabelText("Finish voice input"));
}
const cleanupCalls = () => invoke.mock.calls.filter(([verb]) => verb === "voice_cleanup");
const status = () => screen.queryByRole("status")?.textContent ?? "";

beforeEach(() => {
  vi.clearAllMocks();
  cleanupReply = async () => reply("fresh words");
  vi.stubGlobal("MediaRecorder", Recorder);
  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) }, configurable: true,
  });
});
afterEach(() => {
  cleanup();
  localStorage.removeItem("lens.phone.dictation");
  localStorage.removeItem("lens.nexus.dictationCleanup");
  document.documentElement.removeAttribute("data-lens-mobile");
  Reflect.deleteProperty(navigator, "mediaDevices");
  vi.unstubAllGlobals();
});

it("replaces only the dictated span with the cleaned text, showing then clearing the in-progress state", async () => {
  const pending = deferred();
  cleanupReply = () => pending.promise;
  const { store, input } = mount();
  await dictate();
  await waitFor(() => expect(input.value).toBe("Hello new words world"));
  await waitFor(() => expect(status()).toBe("Cleaning up…"));
  expect(cleanupCalls()).toEqual([["voice_cleanup", {
    transcript: "new words", context: { before: "Hello", selection: "", after: " world", cue: "sorry" },
  }]]);
  pending.resolve(reply("fresh words"));
  await waitFor(() => expect(input.value).toBe("Hello fresh words world"));
  await waitFor(() => expect(status()).toBe(""));
  // The cleaned span is no longer the exact dictation: no voice provenance rides along.
  expect(store.voiceContext).toBeUndefined();
});

it("replaces a dictated selection without touching text typed before it", async () => {
  const { input } = mount("Keep this OLD tail", [10, 13]);
  await dictate();
  await waitFor(() => expect(input.value).toBe("Keep this fresh words tail"));
  expect(cleanupCalls()[0]![1]).toMatchObject({ context: { before: "Keep this ", selection: "OLD", after: " tail" } });
});

it.each([
  ["skipped", () => Promise.resolve(reply("new words", { changed: false, skipped: true, reason: "timeout" }))],
  ["error", () => Promise.reject(new Error("nexus gateway 400"))],
  ["unauthorized", () => Promise.reject(Object.assign(new Error("HTTP 401"), { kind: "auth" }))],
])("keeps the raw transcript when cleanup is %s", async (_label, outcome) => {
  cleanupReply = outcome as () => Promise<Reply>;
  const { store, input } = mount();
  await dictate();
  await waitFor(() => expect(cleanupCalls()).toHaveLength(1));
  await waitFor(() => expect(status()).toBe(""));
  expect(input.value).toBe("Hello new words world");
  expect(store.voiceContext).toEqual({ before: "Hello", selection: "", after: " world", cue: "sorry" });
});

it("lets an edit during cleanup win and discards the late result", async () => {
  const pending = deferred();
  cleanupReply = () => pending.promise;
  const { input } = mount();
  await dictate();
  await waitFor(() => expect(status()).toBe("Cleaning up…"));
  fireEvent.change(input, { target: { value: "Hello new words world, edited" } });
  await waitFor(() => expect(status()).toBe(""));
  pending.resolve(reply("fresh words"));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(input.value).toBe("Hello new words world, edited");
});

it("sends what is shown at once when Send is pressed during cleanup", async () => {
  const pending = deferred();
  cleanupReply = () => pending.promise;
  const { input } = mount();
  await dictate();
  await waitFor(() => expect(status()).toBe("Cleaning up…"));
  fireEvent.click(screen.getByRole("button", { name: /^send/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0]![0].text).toBe("Hello new words world");
  pending.resolve(reply("fresh words"));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(input.value).toBe("");
  expect(submit).toHaveBeenCalledTimes(1);
});

it("runs the same command from the phone composer", async () => {
  document.documentElement.setAttribute("data-lens-mobile", "");
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const { input } = mount("", [0, 0]);
  expect(input.closest("[data-phone-composer]")).toBeTruthy();
  await dictate();
  await waitFor(() => expect(input.value).toBe("fresh words"));
  expect(cleanupCalls()).toEqual([["voice_cleanup", {
    transcript: "raw words", context: { before: "", selection: "", after: "", cue: "sorry" },
  }]]);
  expect(screen.getByLabelText("Send")).toBeTruthy();
});

it("does nothing when Clean up dictation is off in Settings", async () => {
  saveDictationCleanup(false);
  const { input } = mount();
  await dictate();
  await waitFor(() => expect(input.value).toBe("Hello new words world"));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(cleanupCalls()).toEqual([]);
  expect(status()).toBe("");
});

it("cleanupDictation keeps the raw transcript on timeout and abort, never throwing", async () => {
  const hang = { invoke: () => new Promise(() => {}) } as unknown as PluginContext["backend"];
  const started = Date.now();
  expect(await cleanupDictation(hang, "words", {}, new AbortController().signal, 30)).toBeNull();
  expect(Date.now() - started).toBeLessThan(1000);
  const controller = new AbortController();
  const aborted = cleanupDictation(hang, "words", {}, controller.signal);
  controller.abort();
  expect(await aborted).toBeNull();
  const ok = { invoke: async () => reply("  tidy  ") } as unknown as PluginContext["backend"];
  expect(await cleanupDictation(ok, "words", {}, new AbortController().signal)).toBe("tidy");
  expect(await cleanupDictation(ok, "x".repeat(8193), {}, new AbortController().signal)).toBeNull();
});
