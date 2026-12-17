// A peer's Nexus took a DM (it shows delivered) but its agent then could not
// take the turn. The peer reports that back as a notification DM from
// "peer.delivery.failure" whose body is bounded JSON naming the original
// message (`localMessageId`, the id this Gateway gave the operator's DM).
// The report is drawn as Not delivered on that message; a report that names
// no message shown here becomes one readable line, never raw JSON.

export const PEER_DELIVERY_FAILURE_SENDER = "peer.delivery.failure";

/** Why the message did not land. The report carries a fixed code only, never
 * the provider's error text. */
export const PEER_DELIVERY_FAILURE_REASON =
  "it reached their machine, but the agent couldn't take it";

export type PeerDeliveryFailureReport = {
  /** The original DM's message id on this Gateway, when the report names one. */
  localMessageId: string | null;
};

type ReportEntry = { from?: unknown; body?: unknown; fromKind?: unknown };

function token(value: unknown): string | null {
  return typeof value === "string" && value.trim() && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)
    ? value.trim()
    : null;
}

/** The report a history entry carries, or null when the entry is an ordinary
 * message. A report whose body can't be read still counts as a report (with
 * no message to match), so its JSON is never drawn as a message. */
export function peerDeliveryFailureOf(entry: ReportEntry): PeerDeliveryFailureReport | null {
  if (entry.from !== PEER_DELIVERY_FAILURE_SENDER) return null;
  // The Gateway marks these rows as notifications; another kind is not a report.
  if (entry.fromKind !== undefined && entry.fromKind !== null && entry.fromKind !== "notification") return null;
  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = typeof entry.body === "string" ? JSON.parse(entry.body) : null;
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    body = null;
  }
  const valid = body?.errorCode === "receiver_delivery_failed";
  return { localMessageId: valid ? token(body?.localMessageId) : null };
}

/** The line drawn for a report that names no message shown here. */
export function peerDeliveryFailureLine(recipient: string | null): string {
  const who = recipient?.trim();
  return who
    ? `A message to ${who} was not delivered: it reached their machine, but the agent couldn't take it.`
    : "A message was not delivered: it reached the other machine, but the agent couldn't take it.";
}
