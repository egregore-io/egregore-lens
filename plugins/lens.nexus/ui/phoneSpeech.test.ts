// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { recognizePhone } from "./phoneSpeech";

class WebSpeech {
  static current: WebSpeech;
  start = vi.fn(() => { WebSpeech.current = this; });
  stop = vi.fn();
  abort = vi.fn();
  interimResults = false;
  lang = "";
  onstart?: () => void;
  onresult?: (e: { results: unknown[] }) => void;
  onerror?: (e: { error: string }) => void;
  onend?: () => void;
}
function result(transcript: string, isFinal = false) {
  return { 0: { transcript }, isFinal };
}
function bridge() {
  const port = {
    postMessage: vi.fn<(data: string) => void>(),
    onmessage: null as ((event: { data: string }) => void) | null,
  };
  vi.stubGlobal("lensSpeech", port);
  return port;
}
function record() {
  const controller = new AbortController();
  const preview = vi.fn();
  const recording = vi.fn<(stop: () => void) => void>();
  const promise = recognizePhone(controller.signal, recording, preview);
  return { promise, controller, preview, recording };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(["webkitSpeechRecognition", "SpeechRecognition"])("starts %s in the tap, replaces partials and keeps finals only", async key => {
  vi.stubGlobal(key, WebSpeech);
  const { promise, preview, recording } = record();
  const api = WebSpeech.current;
  expect(api.start).toHaveBeenCalledOnce();
  expect(api.interimResults).toBe(true);
  expect(api.lang).toBe(navigator.language);
  api.onstart!();
  api.onresult!({ results: [result("open lens")] });
  api.onresult!({ results: [result("Open Lens", true), result(" tick")] });
  expect(preview.mock.calls).toEqual([["open lens"], ["Open Lens tick"]]);
  recording.mock.calls[0][0]();
  expect(api.stop).toHaveBeenCalledOnce();
  api.onresult!({ results: [result("Open Lens", true), result("ticket", true)] });
  api.onend!();
  await expect(promise).resolves.toBe("Open Lens ticket");
  expect(api.abort).not.toHaveBeenCalled();
});

it("preserves confirmed transcripts on spontaneous end; unconfirmed words stay out", async () => {
  vi.stubGlobal("SpeechRecognition", WebSpeech);
  const { promise } = record();
  const api = WebSpeech.current;
  api.onstart!();
  api.onresult!({ results: [result("Ticket", true), result("maybe")] });
  api.onend!();
  await expect(promise).resolves.toBe("Ticket");
});

it("keeps preceding final words when a continuous session ends with silence", async () => {
  vi.stubGlobal("SpeechRecognition", WebSpeech);
  const { promise } = record();
  const api = WebSpeech.current;
  api.onstart!();
  api.onresult!({ results: [result("Finished.", true)] });
  api.onerror!({ error: "no-speech" });
  await expect(promise).resolves.toBe("Finished.");
});

it("prefers the native port, ignores other sessions and releases the listener", async () => {
  const port = bridge();
  vi.stubGlobal("SpeechRecognition", WebSpeech);
  const { promise, preview, recording } = record();
  const start = JSON.parse(port.postMessage.mock.calls[0][0]);
  expect(start).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), action: "start", lang: navigator.language });
  const deliver = (type: string, text = "", id = start.id) => port.onmessage!({ data: JSON.stringify({ id, type, text }) });
  deliver("ready");
  deliver("partial", "ignored", "old");
  deliver("partial", "draft");
  expect(preview.mock.calls).toEqual([["draft"]]);
  recording.mock.calls[0][0]();
  expect(JSON.parse(port.postMessage.mock.calls[1][0])).toEqual({ ...start, action: "stop" });
  deliver("final", "Final words");
  await expect(promise).resolves.toBe("Final words");
  expect(port.onmessage).toBeNull();
});

it("never starts an overlapping native session or routes its late callbacks", async () => {
  const port = bridge();
  const { controller, promise, preview } = record();
  const old = port.onmessage!;
  await expect(record().promise).rejects.toMatchObject({ name: "NotFoundError" });
  controller.abort();
  await expect(promise).rejects.toMatchObject({ name: "AbortError" });
  expect(JSON.parse(port.postMessage.mock.calls[1][0]).action).toBe("cancel");
  old({ data: JSON.stringify({ ...JSON.parse(port.postMessage.mock.calls[0][0]), type: "partial", text: "late" }) });
  expect(preview).not.toHaveBeenCalled();
});

it("cancels on background and discards late words", async () => {
  vi.stubGlobal("SpeechRecognition", WebSpeech);
  const { promise, preview } = record();
  const api = WebSpeech.current;
  const late = api.onresult!;
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  await expect(promise).rejects.toMatchObject({ name: "AbortError" });
  expect(api.abort).toHaveBeenCalledOnce();
  late({ results: [result("late", true)] });
  expect(preview).not.toHaveBeenCalled();
});

it("bounds startup and finalization without auto-restarting", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("SpeechRecognition", WebSpeech);
  for (const ready of [false, true]) {
    const { promise } = record();
    const api = WebSpeech.current;
    if (ready) api.onstart!();
    vi.advanceTimersByTime(75_000);
    await expect(promise).rejects.toMatchObject({ name: "TimeoutError" });
    expect(api.abort).toHaveBeenCalledOnce();
    expect(api.stop.mock.calls).toHaveLength(ready ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
  }
});

it.each([["not-allowed","NotAllowedError"], ["network","NetworkError"], ["audio-capture","NotFoundError"],
  ["language-not-supported","NotSupportedError"]])("normalizes %s errors", async (error, name) => {
  vi.stubGlobal("SpeechRecognition", WebSpeech);
  const { promise } = record();
  WebSpeech.current.onerror!({ error });
  await expect(promise).rejects.toMatchObject({ name });
});

it("returns an empty final on no speech and refuses an unsupported browser", async () => {
  await expect(record().promise).rejects.toMatchObject({ name: "NotSupportedError" });
  vi.stubGlobal("SpeechRecognition", WebSpeech);
  const { promise } = record();
  WebSpeech.current.onerror!({ error: "no-speech" });
  await expect(promise).resolves.toBe("");
});
