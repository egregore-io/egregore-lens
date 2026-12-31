// Plain-language error formatting for Start, Resume, Restart, Stop, and account switch.
// Main text names the agent, states what did not work, and says what to do next —
// never raw IDs, HTTP paths, JSON payloads, or internal action names. Technical text
// is scrubbed of secrets and shown only behind a collapsible Details disclosure.

export type AgentActionKind = "start" | "resume" | "restart" | "stop" | "account_switch";

export type PlainAgentActionError = {
  /** Which agent + what did not work (plain words, no IDs or JSON). */
  summary: string;
  /** What the person should do now. */
  nextStep: string;
  /** Single primary retry button label (null when outcome is uncertain so we never double-start). */
  retryLabel: string | null;
  /** True when Nexus did not confirm whether the action succeeded. */
  uncertain: boolean;
  /** Combined plain message (`summary + " " + nextStep`). */
  message: string;
  /** Secret-scrubbed technical error text, shown only behind Details. */
  technicalDetail: string | null;
};

export const PLAIN_ACTION_ERROR_SYMBOL = Symbol.for("lens.plainActionError");

export type AttachedPlainError = {
  message: string;
  technicalDetail: string | null;
  actionLabel?: string;
  onAction?: () => void;
};

/** Scrub API keys, tokens, and bearer credentials from technical error text. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]")
    .replace(/\b(sk-ant-[A-Za-z0-9_-]{6,}|sk-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9]{12,}|nx_op_[A-Za-z0-9_-]{6,})\b/g, "[redacted]")
    .replace(/("(?:api[_-]?key|token|secret|password|authorization|access[_-]?token|refresh[_-]?token)"\s*:\s*")([^"]*)(")/gi, "$1[redacted]$3")
    .replace(/(\b(?:api[_-]?key|token|secret|password|authorization)\s*=\s*)([^\s&;,]+)/gi, "$1[redacted]");
}

function rawErrorText(error: unknown): string {
  if (typeof error === "string") return error.trim();
  if (error instanceof Error) return (error.message || String(error)).trim();
  if (error && typeof error === "object" && "message" in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  if (error == null) return "";
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function extractHttpStatus(error: unknown, raw: string): number | null {
  if (error && typeof error === "object") {
    const obj = error as Record<string, unknown>;
    for (const k of ["status", "httpStatus", "statusCode"]) {
      const v = obj[k];
      if (typeof v === "number" && v >= 100 && v < 600) return v;
    }
  }
  const m = /\bnexus gateway (\d{3})\b|\bHTTP\s+(\d{3})\b/i.exec(raw);
  if (m) return Number(m[1] ?? m[2]);
  return null;
}

function extractErrorCode(error: unknown): string {
  if (error && typeof error === "object") {
    const obj = error as Record<string, unknown>;
    for (const k of ["code", "errorCode", "kind"]) {
      if (typeof obj[k] === "string" && obj[k]) return String(obj[k]).toLowerCase();
    }
  }
  return "";
}

function cleanAgentName(name: string | null | undefined): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "";
  if (/^(a_s_|s_|m_|agent_|sess_)[0-9a-f_-]{6,}$/i.test(trimmed)) return "";
  return trimmed;
}

/** True when an error indicates the request may have succeeded on Nexus without confirmation. */
export function isUncertainActionError(error: unknown, reason?: string | null): boolean {
  const raw = [rawErrorText(error), reason ?? ""].join(" ").toLowerCase();
  const code = extractErrorCode(error);
  const status = extractHttpStatus(error, raw);
  return (
    status === 504 ||
    code === "etimedout" ||
    code === "timeout" ||
    code === "outcome_unconfirmed" ||
    code === "exit_unconfirmed" ||
    /timed?\s*out|timeout|outcome unknown|outcome_unconfirmed|exit_unconfirmed|etimedout/i.test(raw)
  );
}

function actionHeading(action: AgentActionKind, agent: string, uncertain: boolean): string {
  const who = agent || "the agent";
  if (uncertain) {
    switch (action) {
      case "start":
        return agent ? `Could not confirm whether ${agent} started.` : "Could not confirm whether the agent started.";
      case "resume":
        return agent ? `Could not confirm whether ${agent} resumed.` : "Could not confirm whether the agent resumed.";
      case "restart":
        return agent ? `Could not confirm whether ${agent} restarted.` : "Could not confirm whether the agent restarted.";
      case "stop":
        return agent ? `Could not confirm whether ${agent} stopped.` : "Could not confirm whether the agent stopped.";
      case "account_switch":
        return agent
          ? `Could not confirm whether ${agent}'s account switched.`
          : "Could not confirm whether the account switched.";
    }
  }
  switch (action) {
    case "start":
      return `Could not start ${who}.`;
    case "resume":
      return `Could not resume ${who}.`;
    case "restart":
      return `Could not restart ${who}.`;
    case "stop":
      return `Could not stop ${who}.`;
    case "account_switch":
      return agent ? `Could not switch account for ${agent}.` : "Could not switch account.";
  }
}

function retryLabelFor(action: AgentActionKind, uncertain: boolean): string | null {
  if (uncertain) return null;
  switch (action) {
    case "start":
      return "Start again";
    case "resume":
      return "Start again";
    case "restart":
      return "Restart again";
    case "stop":
      return "Stop again";
    case "account_switch":
      return "Try again";
  }
}

function classifyCause(
  error: unknown,
  raw: string,
  reason: string,
  action: AgentActionKind,
  uncertain: boolean,
): { why: string | null; nextStep: string } {
  const lower = raw.toLowerCase();
  const reasonLower = reason.toLowerCase();
  const code = extractErrorCode(error);
  const status = extractHttpStatus(error, raw);

  // 1. Remote computer is watch-only (non-Owner peer link).
  if (/owner peer link|watch[- ]only|read[- ]only peer/i.test(lower)) {
    return {
      why: "This agent runs on a computer that Lens may only watch.",
      nextStep: "Ask the owner of that computer to run this action.",
    };
  }

  // 2. Agent's program is not installed (check BEFORE 404/not-found so "claude: command not found" never misclassifies).
  if (
    code === "enoent" ||
    code === "missing_harness" ||
    /command not found|not installed|is not recognized as an internal|spawn\s+\S+\s+enoent|executable.*not found|binary.*not found/i.test(
      lower,
    )
  ) {
    return {
      why: "The agent's program is not installed on this computer.",
      nextStep: "Install it, then start again.",
    };
  }

  // 3. Agent's provider account is signed out / expired (distinct from Nexus sign-in).
  if (
    reasonLower === "sign_in_required" ||
    /\bauth_reason=sign_in_required\b/.test(lower) ||
    // Replace this exact diagnostic with the Nexus missing-credential code once available.
    /fail-closed plugin 'accounts' on 'session\.credentials': not found: account '[^'\r\n]+' has no harness credential store file and no sealed api key\b/.test(lower) ||
    /harness\.auth|auth_reason=expired|needs_setup|key has expired|account.*signed out|provider.*login|acp.*authentication required|session\/new failed.*auth|codex.*login|claude.*login|antigravity.*key|api[_ ]?key.*(?:expired|invalid|missing)/i.test(
      lower,
    ) ||
    reasonLower === "auth_required"
  ) {
    return {
      why: "The agent's account is signed out.",
      nextStep: "Sign in to its account in Accounts, then try again.",
    };
  }

  // 4. Operator lacks permission / authority in Nexus (distinct from Nexus sign-in).
  if (
    status === 403 ||
    /operator lifecycle authority|agent:lifecycle|permission denied|insufficient scope|\bforbidden\b/i.test(lower)
  ) {
    return {
      why: "You do not have permission to do this.",
      nextStep: "Check your Nexus permissions, or ask an administrator.",
    };
  }

  // 5. Payload too large (HTTP 413).
  if (status === 413 || /payload[_ ]too[_ ]large|request entity too large|body limit/i.test(lower)) {
    return {
      why: "The request was too large for Nexus.",
      nextStep:
        action === "start"
          ? "Shorten the starting message or remove large files, then start again."
          : "Open a new session if the context is too large, or check Details.",
    };
  }

  // 6. Agent name already taken.
  if (/already taken|duplicate name|name.*already exists/i.test(lower)) {
    return {
      why: "That agent name is already taken.",
      nextStep: "Choose a different name and start again.",
    };
  }

  // 7. Nexus sign-in required (HTTP 401 or explicit Gateway auth failure).
  if (status === 401 || /gateway authentication required|nexus.*sign in|unauthenticated/i.test(lower)) {
    return {
      why: "Lens is not signed in to Nexus.",
      nextStep: "Sign in to Nexus and try again.",
    };
  }

  // 8. Provider rate limit (HTTP 429).
  if (status === 429 || /rate[_ -]?limit|too many requests/i.test(lower)) {
    return {
      why: "The provider rate limit was reached.",
      nextStep: "Wait a moment or switch accounts, then try again.",
    };
  }

  // 8b. Specific known lifecycle holds/conflicts before generic busy.
  if (/background\s+work\b|background\s+(?:process|job|task)s?\s+(?:still\s+)?running/i.test(lower)) {
    return {
      why: "Background work is still running for this agent.",
      nextStep: "Wait for it to finish, then try again.",
    };
  }
  if (/\bsubagents?\s+(?:still\s+)?running/i.test(lower) || reasonLower === "subagents") {
    return {
      why: "Subagents are still running for this agent.",
      nextStep: "Wait for them to finish, then try again.",
    };
  }
  if (/pending\s+input/i.test(lower) || reasonLower === "pending_input") {
    return {
      why: "There is queued input waiting for this agent.",
      nextStep: "Wait for it to finish, then try again.",
    };
  }
  if (/unsent\s+draft|draft[_ ]present/i.test(lower) || reasonLower === "draft_present") {
    return {
      why: "There is an unsent draft in the agent's terminal.",
      nextStep: "Send or clear the draft, then try again.",
    };
  }
  if (/approval[_ ]pending|approval\s+pending/i.test(lower) || reasonLower === "approval_pending") {
    return {
      why: "An approval is waiting for an answer.",
      nextStep: "Answer the approval, then try again.",
    };
  }
  if (/external[_ ]holder/i.test(lower)) {
    return {
      why: "Another program is currently holding this agent's session.",
      nextStep: "Close that program or check Details, then try again.",
    };
  }

  // 9. Busy / conflict (HTTP 409 or structured busy reason).
  if (status === 409 || reasonLower === "busy" || /active turn|already running|conflict/i.test(lower)) {
    return {
      why: "Another action is already running for this agent.",
      nextStep: "Wait a moment for it to finish, then try again.",
    };
  }

  // 10. Agent / session not found in Nexus (HTTP 404 or explicit agent/session missing).
  if (status === 404 || /no such agent|agent.*not found|session.*not found|recipient_purged|missing session/i.test(lower)) {
    return {
      why: "Nexus could not find this agent.",
      nextStep: "Refresh the list or start a new agent.",
    };
  }

  // 11. Nexus unreachable (network / socket / 502 / 503).
  if (
    status === 502 ||
    status === 503 ||
    code === "econnrefused" ||
    code === "enotfound" ||
    /econnrefused|gateway.*offline|could not reach nexus|broken pipe/i.test(lower)
  ) {
    return {
      why: "Lens could not reach Nexus.",
      nextStep: "Check that Nexus is running, then try again.",
    };
  }

  // 12. Uncertain / timed out — do NOT advise starting again blindly.
  if (uncertain) {
    return {
      why: null,
      nextStep: "Check whether the agent is already running before trying again.",
    };
  }

  // 13. Structured bad request (HTTP 400 / 422).
  if (status === 400 || status === 422 || code === "invalid_params") {
    return {
      why: "Nexus rejected the request.",
      nextStep:
        action === "account_switch"
          ? "Check the selected account and try again."
          : "Check the agent settings and try again.",
    };
  }

  // Fallback: never guess a cause from stray words.
  return {
    why: null,
    nextStep: "Try again, or open Details for more information.",
  };
}

/** Format a failed/uncertain Start, Resume, Restart, Stop, or account switch in plain words. */
export function formatAgentActionError(input: {
  action: AgentActionKind;
  agentName?: string | null;
  error?: unknown;
  reason?: string | null;
  detail?: string | null;
  uncertain?: boolean;
}): PlainAgentActionError {
  const agent = cleanAgentName(input.agentName);
  const rawErr = rawErrorText(input.error);
  const rawReason = (input.reason ?? "").trim();
  const rawDetail = (input.detail ?? "").trim();
  const combinedRaw = [rawErr, rawReason, rawDetail].filter(Boolean).join(" — ");
  const uncertain = Boolean(input.uncertain) || isUncertainActionError(input.error, rawReason);

  const heading = actionHeading(input.action, agent, uncertain);
  const { why, nextStep } = classifyCause(input.error, combinedRaw, rawReason, input.action, uncertain);
  const summary = why ? `${heading} ${why}` : heading;
  const retryLabel = retryLabelFor(input.action, uncertain);
  const scrubbed = combinedRaw ? redactSecrets(combinedRaw) : null;

  return {
    summary,
    nextStep,
    retryLabel,
    uncertain,
    message: `${summary} ${nextStep}`,
    technicalDetail: scrubbed,
  };
}

/**
 * Attach plain-language presentation to an error before passing it to `ctx.fail`,
 * so Lens's toast host renders plain words + Details (+ optional retry button)
 * instead of `"Nexus: nexus.agent_launch failed ..."`.
 */
export function attachPlainActionError<E>(
  error: E,
  formatted: PlainAgentActionError,
  onRetry?: () => void,
): E {
  const target = error instanceof Error ? error : new Error(rawErrorText(error) || formatted.summary);
  try {
    Object.defineProperty(target, PLAIN_ACTION_ERROR_SYMBOL, {
      value: {
        message: formatted.message,
        technicalDetail: formatted.technicalDetail,
        ...(onRetry && formatted.retryLabel ? { actionLabel: formatted.retryLabel, onAction: onRetry } : {}),
      } satisfies AttachedPlainError,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // Non-extensible error object; fall back cleanly.
  }
  return target as unknown as E;
}

/** True when a user-facing string leaks raw internal IDs, API routes, JSON, or action keys. */
export function containsTechnicalLeak(text: string): boolean {
  return (
    /\ba_s_[0-9a-f]{4,}/i.test(text) ||
    /\bs_[0-9a-f]{6,}/i.test(text) ||
    /\/api\/v\d+\//i.test(text) ||
    /nexus\.(agent_launch|agent_lifecycle|identity_attach_account)/i.test(text) ||
    /nexus gateway \d{3}/i.test(text) ||
    /\{["']?[a-z_]+["']?\s*:/i.test(text)
  );
}
