// T-631: Pure formatting, deduplication, and dismiss-key helpers for Nexus
// conversation error and recording banners.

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

export function formatLoadErrorBanner(
  message: string,
  detail: string | null | undefined,
): { message: string; detail: string | null } {
  const trimmedDetail = detail?.trim() ?? "";
  if (
    !trimmedDetail ||
    normalizeBannerText(trimmedDetail) === normalizeBannerText(message)
  ) {
    return { message, detail: null };
  }
  return { message, detail: trimmedDetail };
}

export function formatQueueAuthorityBanner(
  phase: string | null | undefined,
  error: string | null | undefined,
): string {
  const trimmedPhase = phase?.trim() ?? "";
  const trimmedError = error?.trim() ?? "";
  return (
    "Live queue state unavailable" +
    (trimmedPhase ? ` (${trimmedPhase})` : "") +
    (trimmedError ? `: ${trimmedError}` : "") +
    " — queued sends may be stale; reconnecting."
  );
}

export function formatModelRetryBanner(
  errorMessage: string,
  retryError: string | null | undefined,
): string {
  const base = `Model application failed: ${errorMessage}`;
  const trimmedRetry = retryError?.trim() ?? "";
  if (
    !trimmedRetry ||
    normalizeBannerText(trimmedRetry) === normalizeBannerText(errorMessage) ||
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
  | "model-retry";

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
): Set<string> {
  const prefix = `${laneKey}\0${category}\0`;
  let changed = false;
  for (const key of dismissed) {
    if (key.startsWith(prefix)) {
      changed = true;
      break;
    }
  }
  if (!changed) return dismissed as Set<string>;
  const next = new Set<string>();
  for (const key of dismissed) {
    if (!key.startsWith(prefix)) next.add(key);
  }
  return next;
}

export interface ConversationBannerCandidate {
  id: string;
  dismissKey?: string | null;
  fullText: string;
  errorDetail?: string | null;
  priority?: number;
}

export interface ResolvedConversationBanner<T extends ConversationBannerCandidate> {
  banner: T;
  dismissKeys: readonly string[];
}

/**
 * Deduplicates active conversation banners that convey the same message or
 * underlying error detail, preserving the higher-priority banner (for example
 * one carrying an explicit retry action) and binding dismissal across any
 * collapsed duplicates so dismissing a banner never reveals an identical copy
 * underneath.
 */
export function resolveConversationBanners<T extends ConversationBannerCandidate>(
  candidates: readonly T[],
  dismissedKeys: ReadonlySet<string>,
): ResolvedConversationBanner<T>[] {
  type Slot = {
    winner: T;
    allDismissKeys: Set<string>;
    textKeys: Set<string>;
    detailKeys: Set<string>;
  };

  const slots: Slot[] = [];
  for (const candidate of candidates) {
    const normFull = normalizeBannerText(candidate.fullText);
    const normDetail = normalizeBannerText(candidate.errorDetail);
    const match = slots.find(
      (slot) =>
        (normFull !== "" &&
          (slot.textKeys.has(normFull) || slot.detailKeys.has(normFull))) ||
        (normDetail !== "" &&
          (slot.detailKeys.has(normDetail) || slot.textKeys.has(normDetail))),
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
