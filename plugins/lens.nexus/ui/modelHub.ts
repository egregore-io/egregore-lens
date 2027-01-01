import type { PluginContext } from "./plugin-api";
import { captureVoice } from "./voiceCapture";

type Backend = PluginContext["backend"];
type Handle = {stream: string};

export async function dictate(backend: Backend, binding: string, signal: AbortSignal,
  onRecording: (stop: () => void) => void, onFinish: () => void, current: () => boolean,
  context: {before: string; selection: string; after: string; recent: string},
  trace?: (stage: string) => void,
  onPreview?: (text: string) => void,
  onStream?: (stream: MediaStream) => void) {
  signal.throwIfAborted();
  const handle = await backend.invoke<Handle>("model_listen", {...JSON.parse(binding), ...context});
  const release = cancellation(backend, handle, signal);
  trace?.("listen");
  let done = false;
  let index = 0;
  try {
    signal.throwIfAborted();
    if (!current()) throw Error("Draft changed");
    await captureVoice(signal, onRecording, async (audioBase64, mimeType) => {
      signal.throwIfAborted();
      if (!current()) throw Error("Draft changed");
      const ack = await backend.invoke<{ stream?: string; preview?: string }>(
        "model_upload",
        {...handle, audioBase64, mimeType, index: index++},
      );
      if (index === 1) trace?.("upload");
      if (ack?.preview && !signal.aborted && current()) {
        onPreview?.(ack.preview);
      }
    }, onStream);
    signal.throwIfAborted();
    if (!current()) throw Error("Draft changed");
    onFinish();
    await backend.invoke("model_finish", handle);
    trace?.("finish");
    for (;;) {
      signal.throwIfAborted();
      const reply = await backend.invoke<Frame>("model_pull", handle);
      signal.throwIfAborted();
      if (reply.failed) throw Error("Transcription failed");
      if (reply.done) {
        trace?.("pull");
        done = true;
        return reply.text.trim();
      }
    }
  } finally {
    release(done);
  }
}
type Frame = {done: boolean; failed: boolean; warming?: boolean; audioBase64: string; text: string};

function cancellation(backend: Backend, handle: Handle, signal: AbortSignal) {
  const cancel = () => { void backend.invoke("model_cancel", handle).catch(() => {}); };
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, {once: true});
  return (done: boolean) => {
    signal.removeEventListener("abort", cancel);
    if (!done && !signal.aborted) cancel();
  };
}

import { emitNexusPluginLog } from "./chatStreamLog";

function decodeAudioBase64(b64: string): Uint8Array | null {
  const cleaned = b64.replace(/\s+/g, "");
  const rem = cleaned.length % 4;
  if (rem === 1) return null;
  const padded = rem === 0 ? cleaned : cleaned + "=".repeat(4 - rem);
  try {
    return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  } catch (error) {
    emitNexusPluginLog({
      component: "lens.nexus.speech",
      event: "speech.audio_base64_decode_failed",
      level: "warn",
      outcome: "skip",
      summary: "Skipped malformed base64 audio frame in speakSentence",
      data: {
        length: b64.length,
        error: error instanceof Error ? error.message : String(error),
      },
    });
    return null;
  }
}

export async function* speakSentence(backend: Backend, binding: string, text: string, signal: AbortSignal,
  more = false, onWarming?: () => void) {
  signal.throwIfAborted();
  const route = JSON.parse(binding);
  const handle = await backend.invoke<Handle>("model_speak", {
    ...route, text, ...(more && route.name === "Codex realtime" ? { more } : {}),
  });
  const release = cancellation(backend, handle, signal);
  let done = false;
  try {
    while (!done) {
      signal.throwIfAborted();
      const frame = await backend.invoke<Frame>("model_pull", handle);
      signal.throwIfAborted();
      if (frame.failed) throw Error("Speech unavailable");
      if (frame.warming) onWarming?.();
      done = frame.done;
      if (frame.audioBase64) {
        const bytes = decodeAudioBase64(frame.audioBase64);
        if (bytes) yield bytes;
      }
    }
  } finally {
    release(done);
  }
}
