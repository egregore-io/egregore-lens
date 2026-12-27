import { formatHarnessLabel } from "./components/HarnessMark";
import { refusalText, signInRefusal, type SignInRefusal } from "./signInRefusal";
import { limitText, plainReason, usageLimit, type UsageLimit } from "./usageLimit";

/** Why a message got no answer, whether its start was refused or its turn failed later. */
export type Refusal =
  | { kind: "limit"; limit: UsageLimit }
  | { kind: "account"; why: SignInRefusal }
  | { kind: "no-connection" }
  | { kind: "unknown"; reason: string };

const NO_CONNECTION = /\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|getaddrinfo)\b|\bfetch failed\b|\bnetwork (?:error|is unreachable|connection (?:lost|was lost))|\b(?:no|not connected to the) internet\b|\b(?:could not|couldn.t|unable to|failed to) (?:resolve|connect|reach)\b|\bdns (?:error|lookup)/i;

// Said of a turn. Of a start the same words only mean that Lens stopped waiting.
const CUT_OFF = /\btimed?[ -]?out\b|\bdisconnected\b|(?<!\bacp )\bconnection (?:was |has been )?(?:interrupted|aborted|reset|closed|lost)\b/i;

const STOPPED = /^(?:(?:the |this )?(?:strict )?(?:acp )?(?:(?:prompt|turn)(?: turn)? )?(?:(?:was|has been) )?(?:cancell?ed|interrupted|aborted)|(?:.*\b)?(?:cancell?ed|interrupted|aborted) by (?:the )?user)\.?$/i;

/** Whether a turn ended because somebody stopped it. Nexus knows, but only its words reach Lens. So it takes words that
 * say nothing else, or, right after Stop was pressed here (`afterStop`), any that speak of it. */
export function saysStopped(answer: string, afterStop = false): boolean {
  return STOPPED.test(plainReason(answer)) || (afterStop && /\b(?:cancell?ed|interrupted|aborted)\b/i.test(answer));
}

/** The line in the chat for a turn that was stopped, which is no failure. `saidNo`: its last question was refused here. */
export function sayStopped(saidNo: boolean): string {
  return saidNo ? "You said no, so the agent stopped here." : "Stopped.";
}

/** `turn`: a turn that failed, with what the event itself says about it. */
export function readRefusal(
  answer: string,
  onFreeModel = false,
  turn?: {
    status?: number;
    errorKind?: string;
    errorCode?: string;
    quotaExhausted?: boolean;
    retryAfterMs?: number;
    resetAt?: string;
    ts?: number;
  },
): Refusal {
  const { status, quotaExhausted, retryAfterMs, resetAt, ts } = turn ?? {};
  const limit = usageLimit(answer, onFreeModel, status, {
    quotaExhausted,
    retryAfterMs,
    resetAt,
    ts,
  });
  if (limit) return { kind: "limit", limit };
  const why = signInRefusal(answer);
  if (why) return { kind: "account", why };
  // Not reaching Nexus is something else, and said elsewhere.
  if (turn && (turn.errorKind === "network" || turn.errorKind === "timeout" || NO_CONNECTION.test(turn.errorCode ?? "") || CUT_OFF.test(answer))) {
    return { kind: "no-connection" };
  }
  if (NO_CONNECTION.test(answer) && !/nexus gateway unreachable/i.test(answer)) return { kind: "no-connection" };
  return { kind: "unknown", reason: plainReason(answer) };
}

/** One sentence, the same on the opening page and in the chat it becomes. */
export function sayRefusal(refusal: Refusal, { program, name, keys, to = "start", otherProgram }: {
  program: string; name: string; keys?: boolean; to?: "start" | "continue"; otherProgram?: boolean;
}): string {
  const label = formatHarnessLabel(program) ?? program;
  switch (refusal.kind) {
    case "limit": return limitText(refusal.limit, program, otherProgram);
    case "account": return refusalText(refusal.why, label, to, keys);
    case "no-connection": return `${label} could not reach its provider. Check your internet connection, then try again.`;
    case "unknown": return `${name} could not answer.${refusal.reason && " " + refusal.reason}`;
  }
}
