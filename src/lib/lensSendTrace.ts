// Diagnostics only. No content, credentials, lane names or runtime authority.
type Trace = { traceId: string; tapAt: number };
let current: Trace | undefined;
const bound = new Map<string, Trace>();

function fresh(): Trace {
  const tapAt = Date.now();
  try {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    return { traceId: Array.from(bytes, b => b.toString(16).padStart(2, "0")).join(""), tapAt };
  } catch {
    // A diagnostic ID missing on an old WebView must not prevent a send.
    return { traceId: "", tapAt };
  }
}

/** Capture only the synchronous dispatch, never an unrelated send during an await. */
export function traceComposerSend<T>(send: () => T): T {
  if (typeof document === "undefined" || !document.documentElement.hasAttribute("data-lens-mobile")) return send();
  const previous = current;
  const trace = fresh();
  current = trace;
  try { console.info("lens-send", JSON.stringify({ stage: "phone.tap", ...trace })); } catch { /* log only */ }
  try {
    return send();
  } finally {
    current = previous;
  }
}

// A prepared prompt may be dispatched asynchronously. Preserve its tap by
// exact client key. An interrupted row's automatic resend has a different ID.
export function bindSendTrace(clientId?: string) {
  if (!clientId || !current) return;
  if (bound.size >= 128) bound.delete(bound.keys().next().value!);
  bound.set(clientId, current);
  current = undefined;
}

export function takeSendTrace(args: Record<string, unknown>): Trace {
  const key = args.clientMessageId;
  if (typeof key === "string") {
    const trace = bound.get(key);
    bound.delete(key);
    if (trace && Date.now() - trace.tapAt < 60_000) return trace;
  }
  const trace = current;
  current = undefined;
  return trace ?? fresh();
}
