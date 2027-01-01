/**
 * Centralized user-facing error sanitizer for Lens.
 * Strips Electron IPC wrappers, Python exception classes, wire command IDs,
 * raw HTTP JSON payloads, and JS runtime exception internals so UI banners,
 * alerts, and toasts show calm, actionable human text while full diagnostics
 * stay in logs.
 */

const HTTP_STATUS_COPY: Record<number, string> = {
  400: "The request was not valid.",
  401: "Sign-in is required.",
  403: "You do not have permission for this action.",
  404: "The requested item was not found.",
  409: "This conflicts with the current state. Refresh and try again.",
  422: "Some details could not be accepted.",
  429: "Too many requests. Please wait a moment and try again.",
  500: "The service ran into an unexpected problem.",
  502: "The service is temporarily unavailable.",
  503: "The service is temporarily unavailable.",
  504: "The service took too long to respond.",
};

const JS_RUNTIME_INTERNALS =
  /\b(?:Cannot read propert(?:y|ies) of (?:undefined|null)|is not a function|is not iterable|Maximum update depth exceeded|Unexpected token .* in JSON|Failed to fetch|Load failed)\b/i;

const TRACEBACK_MARKER = /Traceback \(most recent call last\):/i;

function extractJsonMessage(raw: string): string | null {
  const start = raw.indexOf("{");
  if (start < 0) return null;
  const candidate = raw.slice(start).trim();
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    for (const key of ["message", "detail", "error_message"]) {
      const value = parsed[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    const err = parsed.error;
    if (typeof err === "string" && err.trim() && !/^[a-z0-9_.-]+$/i.test(err.trim())) {
      return err.trim();
    }
    if (err && typeof err === "object" && typeof (err as Record<string, unknown>).message === "string") {
      const msg = String((err as Record<string, unknown>).message).trim();
      if (msg) return msg;
    }
  } catch {
    const match = /"(?:message|detail)"\s*:\s*"([^"]+)"/.exec(candidate);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  return null;
}

function stripTransportPrefixes(raw: string): string {
  let text = raw.trim();
  if (!text) return "";

  if (TRACEBACK_MARKER.test(text)) {
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    text = lines[lines.length - 1] ?? "";
  }

  for (let i = 0; i < 6; i += 1) {
    const before = text;
    text = text
      .replace(/^Uncaught \(in promise\)\s*/i, "")
      .replace(/^Error invoking remote method '[^']*':\s*/i, "")
      .replace(/^(?:Error|RuntimeError|ValueError|TypeError|SyntaxError|KeyError|OSError|PermissionError|PluginCommandError|NexusUpstreamError|CliError):\s*/i, "")
      .replace(/^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+:\s*/i, "")
      .trim();
    if (text === before) break;
  }
  return text;
}

/**
 * Turn any caught error (IPC rejection, Python bridge error, Nexus HTTP error,
 * or JS exception) into concise, human-safe text.
 */
export function humanErrorMessage(error: unknown, fallback = "Something went wrong. Please try again."): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : error == null
          ? ""
          : String(error);

  let text = stripTransportPrefixes(raw);
  if (!text) return fallback;

  if (/Electron bridge is busy/i.test(text) || /invoke queue capacity exceeded/i.test(text)) {
    return "Lens is busy right now. Please try again in a moment.";
  }
  if (/^Lens backend bridge is not available/i.test(text)) {
    return "The app backend is unavailable right now.";
  }
  if (/timed out after \d+\s*ms/i.test(text) || /^.+ timed out$/i.test(text)) {
    return "The request timed out. Please try again.";
  }
  if (/^.+ was not admitted$/i.test(text)) {
    return "The request could not be accepted right now.";
  }

  // Known structured Lens refusals: never show wire codes, ticket/item IDs, or PAYLOAD JSON.
  if (/\bduplicate_ticket_blocked\b/i.test(text)) {
    return "A similar task already exists on the board.";
  }

  // Known Nexus command/session refusals: replace wire internals with plain words.
  if (/\b(?:idempotency key|command id) already belongs to a different command request\b/i.test(text)) {
    return "This message couldn't be resent under its previous request because the agent's session changed. Send it again as a new message.";
  }
  if (/expectedSessionId\/expectedRuntimeId did not become active/i.test(text)) {
    return "The agent did not finish starting up in time.";
  }
  if (/cannot retry a prompt whose delivery outcome is uncertain/i.test(text)) {
    return "We couldn't confirm whether this message arrived, so it cannot be retried automatically.";
  }
  if (/target runtime stopped before delivery/i.test(text)) {
    return "The agent's session stopped before this message was delivered.";
  }

  // Strip trailing PAYLOAD JSON blobs and leading [lens:...] wire code tags.
  const payloadIdx = text.search(/\s*PAYLOAD:\s*[\[{]/);
  if (payloadIdx >= 0) {
    text = text.slice(0, payloadIdx).trim();
  }
  text = text.replace(/^\[lens:[a-z0-9_.:-]+\]\s*/i, "").trim();
  if (!text) return fallback;

  const gatewayHttp = /^nexus gateway (\d{3}) on [^\s:]+:\s*(.*)$/i.exec(text);
  if (gatewayHttp) {
    const status = Number(gatewayHttp[1]);
    const body = gatewayHttp[2] ?? "";
    const jsonMsg = extractJsonMessage(body);
    if (jsonMsg) return stripTransportPrefixes(jsonMsg) || HTTP_STATUS_COPY[status] || fallback;
    return HTTP_STATUS_COPY[status] ?? `Nexus Gateway request failed (HTTP ${status}).`;
  }

  if (/^nexus gateway (?:is )?unreachable\b/i.test(text)) {
    return "Couldn't reach the Nexus Gateway. Check that it is running and try again.";
  }

  if (/no healthy nexus gateway|candidates tried:|nexus gateway not configured/i.test(text)) {
    return "The local Nexus service is not reachable right now.";
  }

  if (text.startsWith("{") && text.endsWith("}")) {
    const jsonMsg = extractJsonMessage(text);
    if (jsonMsg) return stripTransportPrefixes(jsonMsg) || fallback;
    return fallback;
  }

  if (JS_RUNTIME_INTERNALS.test(text)) {
    return fallback;
  }

  // Collapse raw multi-line stack traces to the first meaningful line.
  if (text.includes("\n    at ")) {
    text = text.split("\n")[0]?.trim() || "";
    if (!text || JS_RUNTIME_INTERNALS.test(text)) return fallback;
  }

  return text || fallback;
}
