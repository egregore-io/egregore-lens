// Tracks failed direct message resends across panes and reloads under every ID
// the row carries (`producerMessageId`, `messageId`, `outgoingRowId`).
//
// States:
// - "sending": in-flight in this runtime (in-memory, shared across all panes and remounts)
// - "sent": resend succeeded (persisted in localStorage)
// - "uncertain": resend failed with an unknown outcome such as timeout or lost connection
//   (persisted in localStorage so any retry confirms first)
import { useSyncExternalStore } from "react";

const STORAGE_KEY = "lens.nexus.resent_delivery_state";
const MAX_STORED_IDS = 500;

export type ResendDeliveryState = "idle" | "sending" | "sent" | "uncertain";
type PersistedState = "sent" | "uncertain";

const STATE_PRIORITY: Record<ResendDeliveryState, number> = {
  idle: 0,
  uncertain: 1,
  sending: 2,
  sent: 3,
};

const listeners = new Set<() => void>();
const inFlight = new Set<string>();
/** Marked "uncertain" only because their resend has begun. */
const markedAtBegin = new Set<string>();
let persisted: Map<string, PersistedState> | null = null;
let storageBound = false;

export function collectResendIds(ids: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const clean = typeof raw === "string" ? raw.trim() : "";
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function readStorage(): Map<string, PersistedState> {
  const out = new Map<string, PersistedState>();
  try {
    const raw = typeof globalThis.localStorage !== "undefined"
      ? globalThis.localStorage.getItem(STORAGE_KEY)
      : null;
    if (!raw) return out;
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [id, state] of Object.entries(parsed as Record<string, unknown>)) {
        const clean = id.trim();
        if (!clean) continue;
        if (state === "sent" || state === "uncertain") {
          out.set(clean, state);
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return out;
}

function writeStorage(map: Map<string, PersistedState>): void {
  try {
    if (typeof globalThis.localStorage === "undefined") return;
    const entries = Array.from(map.entries());
    const trimmed = entries.length > MAX_STORED_IDS
      ? entries.slice(entries.length - MAX_STORED_IDS)
      : entries;
    globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(trimmed)));
  } catch {
    // ignore storage quota/privacy errors
  }
}

function ensurePersisted(): Map<string, PersistedState> {
  if (persisted === null) {
    persisted = readStorage();
  }
  if (
    !storageBound &&
    typeof globalThis.window !== "undefined" &&
    typeof globalThis.window.addEventListener === "function"
  ) {
    storageBound = true;
    globalThis.window.addEventListener("storage", (event) => {
      if (event.key === STORAGE_KEY) {
        persisted = readStorage();
        emit();
      }
    });
  }
  return persisted;
}

function emit(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // isolate subscriber errors
    }
  }
}

function stateForSingleId(id: string): ResendDeliveryState {
  const map = ensurePersisted();
  const saved = map.get(id);
  if (saved === "sent") return "sent";
  if (inFlight.has(id)) return "sending";
  if (saved === "uncertain") return "uncertain";
  return "idle";
}

export function getDeliveryResendState(ids: ReadonlyArray<string | null | undefined>): ResendDeliveryState {
  let best: ResendDeliveryState = "idle";
  for (const id of collectResendIds(ids)) {
    const state = stateForSingleId(id);
    if (STATE_PRIORITY[state] > STATE_PRIORITY[best]) {
      best = state;
    }
  }
  return best;
}

export function beginDeliveryResend(ids: ReadonlyArray<string | null | undefined>): void {
  const keys = collectResendIds(ids);
  if (keys.length === 0) return;
  // Saved before anything is sent: a window that closes meanwhile must not offer a plain "Send again".
  const map = ensurePersisted();
  for (const id of keys) {
    inFlight.add(id);
    if (!map.has(id)) {
      map.set(id, "uncertain");
      markedAtBegin.add(id);
    }
  }
  writeStorage(map);
  emit();
}

export function completeDeliveryResend(ids: ReadonlyArray<string | null | undefined>): void {
  const keys = collectResendIds(ids);
  if (keys.length === 0) return;
  const map = ensurePersisted();
  for (const id of keys) {
    inFlight.delete(id);
    markedAtBegin.delete(id);
    map.set(id, "sent");
  }
  writeStorage(map);
  emit();
}

export function markDeliveryResendUncertain(ids: ReadonlyArray<string | null | undefined>): void {
  const keys = collectResendIds(ids);
  if (keys.length === 0) return;
  const map = ensurePersisted();
  for (const id of keys) {
    inFlight.delete(id);
    markedAtBegin.delete(id);
    if (map.get(id) !== "sent") {
      map.set(id, "uncertain");
    }
  }
  writeStorage(map);
  emit();
}

export function rollbackDeliveryResend(ids: ReadonlyArray<string | null | undefined>): void {
  const keys = collectResendIds(ids);
  if (keys.length === 0) return;
  const map = ensurePersisted();
  for (const id of keys) {
    inFlight.delete(id);
    // What was uncertain before this try stays so.
    if (markedAtBegin.delete(id) && map.get(id) === "uncertain") map.delete(id);
  }
  writeStorage(map);
  emit();
}

/**
 * Returns true only when an error proves nothing was sent (an explicit refusal).
 * Timeouts, dropped connections, and unknown failures return false so the UI
 * treats the outcome as uncertain and confirms before retrying.
 */
export function isCertainResendRefusal(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const lower = message.trim().toLowerCase();
  if (!lower) return false;
  if (
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("couldn't confirm") ||
    lower.includes("could not confirm") ||
    lower.includes("connection") ||
    lower.includes("disconnected") ||
    lower.includes("econn") ||
    lower.includes("network") ||
    lower.includes("aborted")
  ) {
    return false;
  }
  return (
    lower.includes("nothing was sent") ||
    lower.includes("was refused") ||
    lower.includes("refused") ||
    lower.includes("still starting") ||
    lower.includes("not found") ||
    lower.includes("forbidden") ||
    lower.includes("unauthorized") ||
    lower.includes("invalid")
  );
}

export function resetResentDeliveryCacheForTests(): void {
  persisted = null;
  inFlight.clear();
  markedAtBegin.clear();
}

export function useDeliveryResendState(ids: ReadonlyArray<string | null | undefined>): ResendDeliveryState {
  const key = collectResendIds(ids).join("\0");
  return useSyncExternalStore(
    (onStoreChange) => {
      listeners.add(onStoreChange);
      return () => {
        listeners.delete(onStoreChange);
      };
    },
    () => (key ? getDeliveryResendState(key.split("\0")) : "idle"),
    () => "idle",
  );
}
