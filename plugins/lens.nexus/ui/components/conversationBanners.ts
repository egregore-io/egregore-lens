// Pure formatting, deduplication, and dismiss-key helpers for Nexus
// conversation error and recording banners.
import { humanErrorMessage } from "@/lib/humanErrors";

import type { NexusDeliveryStatusEvent } from "../sessionStreamStore";
import { signInRefusal } from "../signInRefusal";

// Only the bound lane's latest delivery can explain a missing reply. Never
// interpret the contents of a message as a request to sign in.
export function lastFailure(
  deliveries: ReadonlyMap<string, NexusDeliveryStatusEvent>,
  harness: string,
): NexusDeliveryStatusEvent | null {
  let last: NexusDeliveryStatusEvent | undefined;
  for (const event of deliveries.values()) {
    if (!last || event.ts >= last.ts) last = event;
  }
  return !last || last.state !== "failed" || (last.harness && last.harness !== harness) ? null : last;
}

export function acpSignInFailure(
  deliveries: ReadonlyMap<string, NexusDeliveryStatusEvent>,
  harness: string,
): NexusDeliveryStatusEvent | null {
  const last = lastFailure(deliveries, harness);
  if (!last) return null;
  const reason = last.reason ?? "";
  if (/gateway|nexus sign[ -]?in|sign in to nexus/i.test(reason)) return null;
  return (last.kind === "turn_error" && (/\bauth_reason=sign_in_required\b/.test(reason) || !["sign_in", null].includes(signInRefusal(reason)))) || (last.kind === "proxy_error" && last.errorKind === "auth" && last.status === 401) ||
    /\boperator action required\b.*(?:\bauth_reason=(?:expired|invalid_key|no_credit)\b|acp error code (?:-32000|401)\b)/i.test(reason) ||
    /\bharness\.auth\.sign_in_required\b|\bsession\/(?:new|prompt) failed:\s*Authentication required\b|\bAuthentication required: provider authentication required\b|\bopenai authentication failed \(401\)/i.test(reason)
    ? last : null;
}

export const RECORDING_PAUSED_PREFIX =
  "Recording paused — saved history remains available.";

export function normalizeBannerText(text: string | null | undefined): string {
  if (!text) return "";
  return text
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/, "")
    .toLowerCase();
}

export function formatRecordingWarningBanner(warning: string): {
  primary: string;
  detail: string | null;
} {
  const trimmed = warning.trim();
  if (!trimmed) {
    return { primary: RECORDING_PAUSED_PREFIX, detail: null };
  }
  const normalized = normalizeBannerText(trimmed);
  if (normalized === normalizeBannerText(RECORDING_PAUSED_PREFIX)) {
    return { primary: RECORDING_PAUSED_PREFIX, detail: null };
  }
  if (normalized.startsWith("recording paused")) {
    return { primary: trimmed, detail: null };
  }
  return { primary: RECORDING_PAUSED_PREFIX, detail: trimmed };
}

export function recordingWarningErrorDetail(formatted: {
  primary: string;
  detail: string | null;
}): string {
  if (formatted.detail) return formatted.detail;
  const trimmed = formatted.primary.trim();
  const normPrefix = normalizeBannerText(RECORDING_PAUSED_PREFIX);
  if (normalizeBannerText(trimmed) === normPrefix) {
    return trimmed;
  }
  const withoutStdPrefix =
    /^recording paused\s*[—:-]\s*saved history remains available\.?(?:\s*[—:-]\s*|\s+)(.+)$/i.exec(
      trimmed,
    );
  if (withoutStdPrefix?.[1]) {
    return withoutStdPrefix[1].trim();
  }
  const prefixed = /^recording paused(?:\s*[—:-]\s*|\s+)(.+)$/i.exec(trimmed);
  if (prefixed?.[1]) {
    return prefixed[1].trim();
  }
  return trimmed;
}

export function formatLoadErrorBanner(
  message: string,
  detail: string | null | undefined,
): { message: string; detail: string | null } {
  const rawDetail = detail?.trim() ?? "";
  // Never surface raw GatewayError (HTTP 400: invalid_cursor) wire diagnostics
  // directly to the user; logs carry the exact failure detail.
  // The recording fallback was tried too (runtime readSessionHistoryOrRecording).
  const recordingAlsoFailed = rawDetail.includes("The saved recording could not be read either");
  const trimmedDetail = /gatewayerror\s*\(\s*http\s+\d+/i.test(rawDetail)
    ? recordingAlsoFailed
      ? "Saved history could not be loaded right now, and this session's saved recording could not be read either."
      : "Saved history could not be loaded right now."
    : rawDetail;
  if (
    !trimmedDetail ||
    normalizeBannerText(trimmedDetail) === normalizeBannerText(message)
  ) {
    return { message, detail: null };
  }
  return { message, detail: trimmedDetail };
}

export function formatQueueAuthorityBanner(
  _phase: string | null | undefined,
  error: string | null | undefined,
): string {
  const cleanedError = error ? humanErrorMessage(error, "").trim() : "";
  return (
    "Live queue state unavailable" +
    (cleanedError ? `: ${cleanedError}` : "") +
    " — queued sends may be stale; reconnecting."
  );
}

export function formatModelRetryBanner(
  errorMessage: string,
  retryError: string | null | undefined,
): string {
  const cleanedError = humanErrorMessage(errorMessage, "Model application failed.");
  const base = `Model application failed: ${cleanedError}`;
  const trimmedRetry = retryError ? humanErrorMessage(retryError, "").trim() : "";
  if (
    !trimmedRetry ||
    normalizeBannerText(trimmedRetry) === normalizeBannerText(cleanedError) ||
    normalizeBannerText(trimmedRetry) === normalizeBannerText(base)
  ) {
    return base;
  }
  return `${base} — ${trimmedRetry}`;
}

export type ConversationBannerCategory =
  | "recording-warning"
  | "load-error"
  | "queue-authority"
  | "model-retry"
  | "stream-error"
  | "harness-signin"
  | "no-answer"
  | "lifecycle";

/** A live observe stream parked on a repeating server error (WS 1011). */
export function formatStreamErrorBanner(closeReason: string | null | undefined): string {
  const reason = closeReason?.trim();
  return reason
    ? `Live updates stopped: the Gateway stream keeps failing (${reason}).`
    : "Live updates stopped: the Gateway stream keeps failing.";
}

export function bannerDismissKey(
  laneKey: string,
  category: ConversationBannerCategory,
  signature: string,
): string {
  return `${laneKey}\0${category}\0${normalizeBannerText(signature)}`;
}

export function pruneDismissedCategory(
  dismissed: ReadonlySet<string>,
  laneKey: string,
  category: ConversationBannerCategory,
  keepKey?: string | null,
): Set<string> {
  const prefix = `${laneKey}\0${category}\0`;
  let changed = false;
  for (const key of dismissed) {
    if (key.startsWith(prefix) && key !== keepKey) {
      changed = true;
      break;
    }
  }
  if (!changed) return dismissed as Set<string>;
  const next = new Set<string>();
  for (const key of dismissed) {
    if (!key.startsWith(prefix) || key === keepKey) next.add(key);
  }
  return next;
}

export interface ConversationBannerCandidate {
  id: string;
  dismissKey?: string | null;
  fullText: string;
  errorDetail?: string | null;
  /**
   * Incident group allowed to collapse duplicate copies that share the same
   * underlying `errorDetail` (for example, a history load failure and its
   * matching recording-paused notice). Banners in different groups never
   * collapse into one another even when they report identical transport text
   * such as "gateway timeout".
   */
  dedupeGroup?: string | null;
  priority?: number;
}

export interface ResolvedConversationBanner<T extends ConversationBannerCandidate> {
  banner: T;
  dismissKeys: readonly string[];
}

function effectiveDedupeGroup(candidate: ConversationBannerCandidate): string {
  if (candidate.dedupeGroup) return candidate.dedupeGroup;
  if (candidate.id === "recording-warning" || candidate.id === "load-error") {
    return "history-recording";
  }
  return candidate.id;
}

/**
 * Deduplicates active conversation banners that represent known copies of the
 * same incident (same `dedupeGroup` sharing an underlying `errorDetail`, or
 * identical banner text within the same group), preserving the higher-priority
 * banner (for example one carrying an explicit retry action) and binding
 * dismissal only across collapsed copies in that incident group. Independent
 * operations and warnings (such as configured-prompt retry or live queue
 * authority) keep their own slots and independent dismissal even if they share
 * generic error text like "gateway timeout".
 */
export function resolveConversationBanners<T extends ConversationBannerCandidate>(
  candidates: readonly T[],
  dismissedKeys: ReadonlySet<string>,
): ResolvedConversationBanner<T>[] {
  type Slot = {
    group: string;
    winner: T;
    allDismissKeys: Set<string>;
    textKeys: Set<string>;
    detailKeys: Set<string>;
  };

  const slots: Slot[] = [];
  for (const candidate of candidates) {
    const group = effectiveDedupeGroup(candidate);
    const normFull = normalizeBannerText(candidate.fullText);
    const normDetail = normalizeBannerText(candidate.errorDetail);
    const match = slots.find(
      (slot) =>
        slot.group === group &&
        ((normFull !== "" &&
          (slot.textKeys.has(normFull) || slot.detailKeys.has(normFull))) ||
          (normDetail !== "" &&
            (slot.detailKeys.has(normDetail) || slot.textKeys.has(normDetail)))),
    );
    if (match) {
      if (candidate.dismissKey) match.allDismissKeys.add(candidate.dismissKey);
      if (normFull) match.textKeys.add(normFull);
      if (normDetail) match.detailKeys.add(normDetail);
      if ((candidate.priority ?? 0) > (match.winner.priority ?? 0)) {
        match.winner = candidate;
      }
      continue;
    }
    const allDismissKeys = new Set<string>();
    if (candidate.dismissKey) allDismissKeys.add(candidate.dismissKey);
    const textKeys = new Set<string>();
    if (normFull) textKeys.add(normFull);
    const detailKeys = new Set<string>();
    if (normDetail) detailKeys.add(normDetail);
    slots.push({
      group,
      winner: candidate,
      allDismissKeys,
      textKeys,
      detailKeys,
    });
  }

  const visible: ResolvedConversationBanner<T>[] = [];
  for (const slot of slots) {
    const winnerKey = slot.winner.dismissKey;
    if (winnerKey && dismissedKeys.has(winnerKey)) {
      continue;
    }
    visible.push({
      banner: slot.winner,
      dismissKeys: [...slot.allDismissKeys],
    });
  }
  return visible;
}

// --- state signatures for silenceable status banners ----------------
//
// A signature names the STATE a banner reports, not the chat it is in, so the
// same incident seen from two chats has one signature and "Silence until it
// changes" holds across them. Lane-specific noise (URLs, ids, counts) is
// folded out; the reason code / error class stays.

/** The error class of a banner detail: lower-cased, with URLs, ids and numbers folded. */
export function bannerErrorClass(text: string | null | undefined): string {
  const normalized = normalizeBannerText(text);
  if (!normalized) return "";
  return normalized
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/g, "<url>")
    .replace(/\b[a-z]{1,4}_(?=[a-z0-9]*\d)[a-z0-9]{6,}\b/g, "<id>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<id>")
    .replace(/\b[0-9a-f]{12,}\b/g, "<id>")
    .replace(/\d+(?:\.\d+)?/g, "#")
    .replace(/(["'`]).*?\1/g, "<value>");
}

/** Recording paused: its reason code (e.g. "gateway recording retryable: upstream_unavailable"). */
export function recordingPausedSignature(warning: string): string {
  return bannerErrorClass(recordingWarningErrorDetail(formatRecordingWarningBanner(warning))) || "paused";
}

/** History outage: the read error's class, never the chat name in the message. */
export function historyOutageSignature(detail: string | null | undefined): string {
  return bannerErrorClass(detail) || "unavailable";
}

/** Live queue degraded: its phase plus the error class. */
export function liveQueueSignature(
  phase: string | null | undefined,
  error: string | null | undefined,
): string {
  return `${normalizeBannerText(phase) || "degraded"}|${bannerErrorClass(error)}`;
}
