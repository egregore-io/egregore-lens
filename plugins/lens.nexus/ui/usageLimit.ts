import { formatHarnessLabel } from "./components/HarnessMark";
import { KEY_REMOVED, withoutKeys } from "./keyText";

/** The provider takes no more for now. `free`: it is the free models that are used up. */
export type UsageLimit = {
  free: boolean;
  busy: boolean;
  quotaExhausted?: boolean;
  resetAt?: number;
  resetAtLabel?: string;
};

const NAMED = /\bprovider limit for s_\w+ \((RateLimit|UsageLimit|QuotaExhausted|Overloaded)\)(?:; ?reset_at_ms=(\d+))?/;
const FREE = /free[ _]?usage[ _]?limit|\bfree-limit\b/i;
const SAID = /\b(?:usage|rate)[ _]limit (?:has been )?(?:reached|exceeded)|\bquota (?:has been )?(?:exceeded|exhausted|reached)|\btoo many requests\b|\b(?:http|status|code)[ :]+429\b/i;

/** Reads a limit out of whatever carried it here: Nexus's own words, a refused start, a failed turn, or the program's text. */
export function usageLimit(
  answer: string,
  onFreeModel = false,
  status?: number,
  opts?: { quotaExhausted?: boolean; retryAfterMs?: number; resetAt?: string; ts?: number },
): UsageLimit | null {
  if (opts?.quotaExhausted === true) {
    const baseMs = typeof opts.ts === "number" && opts.ts > 0 ? opts.ts : Date.now();
    const computedResetAt =
      typeof opts.retryAfterMs === "number" && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0
        ? baseMs + opts.retryAfterMs
        : undefined;
    const resetAtLabel =
      typeof opts.resetAt === "string" && opts.resetAt.trim() ? opts.resetAt.trim() : undefined;
    return {
      free: FREE.test(answer) || onFreeModel,
      busy: false,
      quotaExhausted: true,
      ...(computedResetAt ? { resetAt: computedResetAt } : {}),
      ...(resetAtLabel ? { resetAtLabel } : {}),
    };
  }
  const named = NAMED.exec(answer);
  const said = SAID.test(answer);
  if (!named && !FREE.test(answer) && status !== 429 && !said) return null;
  const free = FREE.test(answer) || (onFreeModel && named?.[1] !== "Overloaded");
  // A rate alone passes by itself; that is no used-up allowance.
  const busy = !free && (named ? named[1] === "Overloaded" || named[1] === "RateLimit" : !said);
  const resetAt = Number(named?.[2] ?? NaN);
  return { free, busy, ...(resetAt > Date.now() && { resetAt }) };
}

function formatBackAtClock(resetAtMs: number): string {
  const d = new Date(resetAtMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** What to say. Only Nexus knows when it is over; without that nothing is promised about used-up free models. */
export function limitText({ free, busy, quotaExhausted, resetAt, resetAtLabel }: UsageLimit, kind: string, otherProgram = false): string {
  if (quotaExhausted) {
    if (resetAt) {
      return `Limit reached, back at ${formatBackAtClock(resetAt)}, your message waits.`;
    }
    if (resetAtLabel) {
      return `Limit reached, back ${resetAtLabel}, your message waits.`;
    }
    return "Limit reached, your message waits.";
  }
  const program = formatHarnessLabel(kind) ?? kind;
  const reason = free ? "You’ve used up the free models for now."
    : busy ? `${program} is busy right now.` : `You’ve reached the usage limit for ${program}.`;
  const at = resetAt && new Date(resetAt).toLocaleString([], {
    hour: "numeric", minute: "2-digit", ...(new Date(resetAt).toDateString() !== new Date().toDateString() && { weekday: "short" }),
  });
  const instead = free ? " We recommend a subscription for OpenCode." : "";
  return at ? `${reason} Nexus says it goes on at ${at}.${instead}` : free ? reason + instead
    : `${reason} Try again in a few minutes${otherProgram ? ", or choose another program" : ""}.`;
}

/** The part of a refusal a person can read, or nothing. Session names and wire codes are not that, and a key must never be seen. */
export function plainReason(answer: string): string {
  const action = /operator action required(?: for s_\w+)? \((.*)/s.exec(answer);
  const text = (action ? action[1]!.replace(/;?\s*auth_reason=\w+/, "").replace(/\)[^)]*$/, "") : answer)
    // The layers it came through, and the data behind it.
    .replace(/^(?:\s*(?:adapter error|session\/\w+ failed|internal error|error):)+/i, "").replace(/[:.]*\s*\{[\s\S]*$/, "").trim();
  if (!text || text.length > 240 || withoutKeys(answer).includes(KEY_REMOVED) || /\bs_[a-f0-9]{16,}|HarnessId|acp error code|[{}]|\bhttps?:\/\/(?:localhost|127\.)/i.test(text)) return "";
  return /[.!?…]$/.test(text) ? text : text + ".";
}
