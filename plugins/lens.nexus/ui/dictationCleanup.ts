// Composer voice cleanup: when dictation stops, ask the Gateway to tidy the
// transcript (POST /api/v1/voice/cleanup via `nexus.voice_cleanup`). Lens never
// waits on it: any error, timeout, abort or skip keeps the raw transcript.
import { useSyncExternalStore } from "react";
import type { PluginContext } from "./plugin-api";

export const VOICE_CLEANUP_TIMEOUT_MS = 4000;
export const MAX_VOICE_TRANSCRIPT = 8192;

export type VoiceCleanupContext = { before?: string; selection?: string; after?: string; cue?: string };
export type VoiceCleanupReply = {
  text: string;
  changed: boolean;
  skipped: boolean;
  reason: string | null;
  model: string | null;
  durationMs: number;
};

/** The cleaned text, or null to keep the raw transcript. Never throws. */
export async function cleanupDictation(
  backend: PluginContext["backend"],
  transcript: string,
  context: VoiceCleanupContext,
  signal: AbortSignal,
  timeoutMs = VOICE_CLEANUP_TIMEOUT_MS,
): Promise<string | null> {
  if (signal.aborted || !transcript.trim() || transcript.length > MAX_VOICE_TRANSCRIPT) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abandon = () => {};
  const stopped = new Promise<null>(resolve => {
    abandon = () => resolve(null);
    timer = setTimeout(abandon, timeoutMs);
    signal.addEventListener("abort", abandon, { once: true });
  });
  try {
    const call = backend.invoke<VoiceCleanupReply>("voice_cleanup", { transcript, context })
      .then(reply => reply, () => null);
    const reply = await Promise.race([call, stopped]);
    if (!reply || signal.aborted || reply.skipped || typeof reply.text !== "string") return null;
    const text = reply.text.trim();
    return text ? text : null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abandon);
  }
}

// Settings · Voice · "Clean up dictation" (per device, default on).
const KEY = "lens.nexus.dictationCleanup";
let volatile: boolean | undefined;
function read(): boolean {
  if (volatile !== undefined) return volatile;
  try { return localStorage.getItem(KEY) !== "off"; } catch { return true; }
}
function subscribe(refresh: () => void) {
  window.addEventListener(KEY, refresh);
  window.addEventListener("storage", refresh);
  return () => {
    window.removeEventListener(KEY, refresh);
    window.removeEventListener("storage", refresh);
  };
}
export function dictationCleanupEnabled() {
  return read();
}
export function useDictationCleanup() {
  return useSyncExternalStore(subscribe, read, () => true);
}
export function saveDictationCleanup(on: boolean) {
  try { localStorage.setItem(KEY, on ? "on" : "off"); volatile = undefined; }
  catch { volatile = on; }
  window.dispatchEvent(new Event(KEY));
}
