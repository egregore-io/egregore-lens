// THE resolver for an owner's stored exact id (T-981 r2/r2.1), shared by the Action Board's
// owner views (re-exported from actionBoardModel) and the comment send's "owner isn't
// reachable" line, so no surface ever shows a raw agent id inline.

export type TicketOwnerChoice = Readonly<{ id: string; label: string }>;
export type TicketOwnerDisplay = Readonly<{ name: string; title: string; unknown: boolean }>;

/** A Nexus agent id ("a_s_…", "a_…"): stored by the Owner picker, never shown inline. */
const AGENT_ID = /^a_[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * A known agent's exact id reads as its name; a plain stored name reads as itself; an agent
 * id that no known agent has reads "Unknown agent" (or "Agent" while the agents are still
 * read, `owners` null), with the id only in the hover text.
 */
export function ticketOwnerDisplay(owners: readonly TicketOwnerChoice[] | null, id: string): TicketOwnerDisplay {
  if (!id) return { name: "", title: "", unknown: false };
  const label = owners?.find((owner) => owner.id === id)?.label;
  if (label) return { name: label, title: label, unknown: false };
  if (!AGENT_ID.test(id)) return { name: id, title: id, unknown: false };
  return { name: owners ? "Unknown agent" : "Agent", title: id, unknown: true };
}
