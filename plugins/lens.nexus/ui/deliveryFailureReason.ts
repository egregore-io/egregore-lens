// Translates Nexus delivery failure codes into plain language and classifies
// whether a failed direct message may be sent again.

export interface DeliveryFailureInput {
  readonly error?: string | null;
  readonly reason?: string | null;
  readonly recipient?: string | null;
}

export type DeliveryFailureLabelKind = "not_delivered" | "uncertain" | "waiting";
export type DeliveryResendPolicy = "resend" | "confirm_resend" | "none";

export interface DeliveryFailureInfo {
  readonly code: string | null;
  readonly reason: string | undefined;
  readonly labelKind: DeliveryFailureLabelKind;
  readonly resendPolicy: DeliveryResendPolicy;
}

const SNAKE_CODE_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
const LEADING_CODE_RE = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\s*[:\-]\s*/i;

const KNOWN_CODES: ReadonlySet<string> = new Set([
  "delivery_waiting",
  "waiting_for_peer",
  "recipient_purged",
  "peer_disconnected",
  "link_disconnected",
  "peer_offline",
  "peer_unreachable",
  "link_not_connected",
  "remote_disconnected",
  "target_dead",
  "target_unreachable",
  "provider_limit",
  "operator_action",
  "provider_error",
  "completion_timeout",
  "timed_out",
  "delivery_outcome_unknown",
  "receiver_delivery_failed",
  "contract_error",
]);

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function subject(recipient: string): string {
  return recipient || "the agent";
}

function extractExactKnownCode(text: string): string | null {
  const lower = text.toLowerCase();
  if (KNOWN_CODES.has(lower)) return lower;
  const leading = LEADING_CODE_RE.exec(text);
  if (leading) {
    const candidate = leading[1]!.toLowerCase();
    if (KNOWN_CODES.has(candidate)) return candidate;
  }
  return null;
}

function describeKnownCode(code: string, recipient: string): DeliveryFailureInfo {
  const who = subject(recipient);
  switch (code) {
    case "delivery_waiting":
    case "waiting_for_peer":
      return {
        code,
        reason: "waiting to deliver",
        labelKind: "waiting",
        resendPolicy: "none",
      };
    case "recipient_purged":
      return {
        code,
        reason: recipient ? `${recipient} has been deleted` : "that agent has been deleted",
        labelKind: "not_delivered",
        resendPolicy: "none",
      };
    case "peer_disconnected":
    case "link_disconnected":
    case "peer_offline":
    case "peer_unreachable":
    case "link_not_connected":
    case "remote_disconnected":
      return {
        code,
        reason: "the connection to that computer is gone",
        labelKind: "not_delivered",
        resendPolicy: "resend",
      };
    case "target_dead":
      return {
        code,
        reason: `${who} is no longer running`,
        labelKind: "not_delivered",
        resendPolicy: "resend",
      };
    case "target_unreachable":
      return {
        code,
        reason: `${who} could not be reached`,
        labelKind: "not_delivered",
        resendPolicy: "resend",
      };
    case "provider_limit":
      return {
        code,
        reason: `${who} hit its usage limit`,
        labelKind: "not_delivered",
        resendPolicy: "resend",
      };
    case "operator_action":
      return {
        code,
        reason: `${who} is waiting for an answer first`,
        labelKind: "not_delivered",
        resendPolicy: "resend",
      };
    case "provider_error":
      return {
        code,
        reason: recipient ? `${recipient}'s provider returned an error` : "the provider returned an error",
        labelKind: "not_delivered",
        resendPolicy: "resend",
      };
    case "completion_timeout":
    case "timed_out":
      return {
        code,
        reason: `${who} took too long to respond`,
        labelKind: "uncertain",
        resendPolicy: "confirm_resend",
      };
    case "delivery_outcome_unknown":
      return {
        code,
        reason: recipient
          ? `we couldn't confirm whether ${recipient} got this`
          : "we couldn't confirm whether it was delivered",
        labelKind: "uncertain",
        resendPolicy: "confirm_resend",
      };
    case "receiver_delivery_failed":
      return {
        code,
        reason: "it reached their machine, but the agent couldn't take it",
        labelKind: "not_delivered",
        resendPolicy: "resend",
      };
    case "contract_error":
      return {
        code,
        reason: `${who} could not take the message`,
        labelKind: "not_delivered",
        resendPolicy: "resend",
      };
    default:
      return {
        code,
        reason: code.replace(/_/g, " "),
        labelKind: "not_delivered",
        resendPolicy: "resend",
      };
  }
}

/**
 * Classifies a Nexus delivery error code or message into plain language,
 * status label kind, and resend policy. Only matches exact known codes (or a
 * leading `code:` prefix), never words inside an ordinary sentence.
 */
export function classifyDeliveryFailure(input: DeliveryFailureInput): DeliveryFailureInfo {
  const recipient = clean(input.recipient);
  const error = clean(input.error);
  const reason = clean(input.reason);

  if (error) {
    const code = extractExactKnownCode(error);
    if (code) return describeKnownCode(code, recipient);
  }

  if (reason) {
    const code = extractExactKnownCode(reason);
    if (code) return describeKnownCode(code, recipient);
    if (SNAKE_CODE_RE.test(reason)) {
      return {
        code: reason.toLowerCase(),
        reason: reason.replace(/_/g, " "),
        labelKind: "not_delivered",
        resendPolicy: "resend",
      };
    }
    return {
      code: null,
      reason,
      labelKind: "not_delivered",
      resendPolicy: "resend",
    };
  }

  if (error) {
    if (SNAKE_CODE_RE.test(error)) {
      return {
        code: error.toLowerCase(),
        reason: error.replace(/_/g, " "),
        labelKind: "not_delivered",
        resendPolicy: "resend",
      };
    }
    return {
      code: null,
      reason: error,
      labelKind: "not_delivered",
      resendPolicy: "resend",
    };
  }

  return {
    code: null,
    reason: undefined,
    labelKind: "not_delivered",
    resendPolicy: "resend",
  };
}

/** Plain-language delivery failure summary, or undefined when empty. */
export function plainDeliveryFailureReason(input: DeliveryFailureInput): string | undefined {
  return classifyDeliveryFailure(input).reason;
}
