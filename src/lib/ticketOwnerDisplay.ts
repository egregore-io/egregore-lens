// THE resolver for an owner's stored exact id (T-981 r2/r2.1), shared by the Action Board's
// owner views (re-exported from actionBoardModel) and the comment send's "owner isn't
// reachable" line, so no surface ever shows a raw agent id inline.

import { isOpaqueAgentId } from "./humanLabels";

export type TicketOwnerChoice = Readonly<{ id: string; label: string }>;
export type TicketOwnerDisplay = Readonly<{ name: string; title: string; unknown: boolean }>;

/**
 * A known agent's exact id reads as its name; a plain stored name reads as itself; an agent
 * id that no known agent has reads "Unknown agent" (or "Agent" while the agents are still
 * read, `owners` null), with the id only in the hover text.
 */
export function ticketOwnerDisplay(owners: readonly TicketOwnerChoice[] | null, id: string): TicketOwnerDisplay {
  if (!id) return { name: "", title: "", unknown: false };
  const label = owners?.find((owner) => owner.id === id)?.label;
  if (label) return { name: label, title: label, unknown: false };
  if (!isOpaqueAgentId(id)) return { name: id, title: id, unknown: false };
  return { name: owners ? "Unknown agent" : "Agent", title: id, unknown: true };
}

/**
 * The agents a project can assign a task to: linked targets keyed by exact target id.
 * An id held by more than one target is omitted so every choice resolves unambiguously.
 */
export function linkedTicketOwners(
  targets: readonly { label: string; recipient: { targetId: string }; direct?: { agentId: string } | null }[],
): TicketOwnerChoice[] {
  const owners: TicketOwnerChoice[] = [];
  for (const target of targets) {
    const id = target.recipient.targetId;
    if (!id || !target.label || owners.some((owner) => owner.id === id)) continue;
    const holders = targets.filter((other) => other.recipient.targetId === id || other.direct?.agentId === id);
    if (holders.length === 1) owners.push({ id, label: target.label });
  }
  return owners;
}

/** Human display name for an update/activity actor (`user`/`local_user` -> `You`, `system` -> `System`, `a_*` -> resolved name). */
export function formatActorDisplay(
  author: string | null | undefined,
  display: (id: string) => TicketOwnerDisplay,
): { name: string; title?: string; unknown?: boolean } {
  const clean = (author ?? "").trim();
  if (!clean) return { name: "" };
  const lower = clean.toLowerCase();
  if (lower === "user" || lower === "local_user") return { name: "You" };
  if (lower === "system") return { name: "System" };
  const resolved = display(clean);
  return {
    name: resolved.name,
    ...(resolved.unknown ? { title: resolved.title, unknown: true } : {}),
  };
}
