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
/** Authoritative replacement messageId observed in Nexus history, keyed by original ID. */
const authoritativeReplacements = new Map<string, string>();
let persisted: Map<string, PersistedState> | null = null;
let storageBound = false;

export type CrossDeviceResendTarget = {
  originalMessageId: string;
  originalIds?: readonly string[];
  recipient?: string | null;
  recipientAgentId?: string | null;
};

export type AuthoritativeResentRef = {
  originalIds: string[];
  recipient: string | null;
  recipientAgentId: string | null;
};

const IDEMPOTENCY_TOKEN_MAX = 128;

function hashTokenHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function sanitizeIdempotencyPart(raw: string): string {
  return raw.trim().replace(/[^A-Za-z0-9._:-]+/g, "_");
}

/**
 * Deterministic cross-device idempotency key for resending one failed DM to one
 * recipient. Independent devices clicking Send again on the same failed message
 * produce the exact same key so Nexus commits a single authoritative replacement,
 * while two distinct originals with identical text produce distinct keys.
 */
export function buildCrossDeviceResendKey(
  originalMessageId: string,
  recipientKey?: string | null,
): string {
  const cleanOriginal = originalMessageId.trim();
  const cleanRecipient = typeof recipientKey === "string" ? recipientKey.trim() : "";
  const safeOriginal = sanitizeIdempotencyPart(cleanOriginal);
  const safeRecipient = sanitizeIdempotencyPart(cleanRecipient);
  const needsHash =
    safeOriginal !== cleanOriginal ||
    safeRecipient !== cleanRecipient;
  const candidate = safeRecipient
    ? `lens-dm-resend:${safeOriginal}:${safeRecipient}`
    : `lens-dm-resend:${safeOriginal}`;
  if (!needsHash && candidate.length <= IDEMPOTENCY_TOKEN_MAX) {
    return candidate;
  }
  const digest = `${hashTokenHex(cleanOriginal)}${hashTokenHex(`${cleanOriginal}\0${cleanRecipient}`)}`;
  const prefix = `lens-dm-resend:${safeOriginal.slice(0, 48)}:${digest}`;
  return prefix.slice(0, IDEMPOTENCY_TOKEN_MAX);
}

/** Metadata attached to a resent DM so every device can reconcile authoritative status. */
export function buildCrossDeviceResendMetadata(
  target: CrossDeviceResendTarget,
): Record<string, unknown> {
  const originalMessageId = target.originalMessageId.trim();
  const extraIds = collectResendIds(target.originalIds ?? []).filter(
    (id) => id !== originalMessageId,
  );
  const recipient = typeof target.recipient === "string" ? target.recipient.trim() : "";
  const recipientAgentId =
    typeof target.recipientAgentId === "string" ? target.recipientAgentId.trim() : "";
  return {
    resentOf: originalMessageId,
    ...(extraIds.length > 0 ? { resentOfIds: extraIds } : {}),
    ...(recipient ? { resentRecipient: recipient } : {}),
    ...(recipientAgentId ? { resentRecipientAgentId: recipientAgentId } : {}),
  };
}

/** Extract cross-device resend pointers from a Nexus DM entry's metadata. */
export function extractAuthoritativeResentRefs(
  metadata: unknown,
): AuthoritativeResentRef | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const record = metadata as Record<string, unknown>;
  const resentOf =
    typeof record.resentOf === "string" && record.resentOf.trim()
      ? record.resentOf.trim()
      : null;
  const extra = Array.isArray(record.resentOfIds)
    ? record.resentOfIds.filter((v): v is string => typeof v === "string")
    : [];
  const originalIds = collectResendIds([resentOf, ...extra]);
  if (originalIds.length === 0) return null;
  const recipient =
    typeof record.resentRecipient === "string" && record.resentRecipient.trim()
      ? record.resentRecipient.trim()
      : null;
  const recipientAgentId =
    typeof record.resentRecipientAgentId === "string" && record.resentRecipientAgentId.trim()
      ? record.resentRecipientAgentId.trim()
      : null;
  return { originalIds, recipient, recipientAgentId };
}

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
  if (authoritativeReplacements.has(id)) return "sent";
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

/** Promote failed/uncertain original IDs to authoritative "sent" once Nexus
 * history contains their committed replacement message. */
export function reconcileAuthoritativeResends(
  ids: ReadonlyArray<string | null | undefined>,
  replacementMessageId: string,
): void {
  const cleanReplacement = replacementMessageId.trim();
  const keys = collectResendIds(ids);
  if (!cleanReplacement || keys.length === 0) return;
  const map = ensurePersisted();
  let changed = false;
  for (const id of keys) {
    if (authoritativeReplacements.get(id) !== cleanReplacement) {
      authoritativeReplacements.set(id, cleanReplacement);
      changed = true;
    }
    if (inFlight.delete(id)) changed = true;
    markedAtBegin.delete(id);
    if (map.get(id) !== "sent") {
      map.set(id, "sent");
      changed = true;
    }
  }
  if (changed) {
    writeStorage(map);
    emit();
  }
}

export function getAuthoritativeResentReplacement(
  ids: ReadonlyArray<string | null | undefined>,
): string | null {
  for (const id of collectResendIds(ids)) {
    const replacement = authoritativeReplacements.get(id);
    if (replacement) return replacement;
  }
  return null;
}

export function resetResentDeliveryCacheForTests(): void {
  persisted = null;
  inFlight.clear();
  markedAtBegin.clear();
  authoritativeReplacements.clear();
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
