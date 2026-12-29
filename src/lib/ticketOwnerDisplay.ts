// THE resolver for an owner's stored exact id (r2.1), shared by the Action Board's
// owner views (re-exported from actionBoardModel) and the comment send's "owner isn't
// reachable" line, so no surface ever shows a raw agent id inline.

import { isOpaqueAgentId, isOpaquePersonId } from "./humanLabels";

/**
 * What an agent's face is drawn from, everywhere in Lens: its name. Only one
 * whose name is not known keeps its stored id.
 */
export function agentFaceSeed(name: string, id?: string | null): string {
  return !name || name === "Agent" || name === "Unknown agent" || name === "Person" || name === "Unknown person"
    ? id || name
    : name;
}

export type TicketOwnerChoice = Readonly<{
  id: string;
  label: string;
  kind?: "you" | "person" | "agent";
  jiraLinked?: boolean;
  avatarUrl?: string;
}>;
export type TicketOwnerDisplay = Readonly<{ name: string; title: string; unknown: boolean }>;

/**
 * Resolves either an exact registered owner id or an unambiguous
 * case-insensitive match against a registered agent's label.
 */
export function resolveRegisteredOwnerLabel(
  owners: readonly TicketOwnerChoice[] | null,
  raw: string,
): string | null {
  if (!raw || !owners?.length) return null;
  const exact = owners.find((owner) => owner.id === raw)?.label;
  if (exact) return exact;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  const matchedLabels = new Set<string>();
  for (const owner of owners) {
    if (owner.label.trim().toLowerCase() === lower) {
      matchedLabels.add(owner.label.trim());
    }
  }
  return matchedLabels.size === 1 ? [...matchedLabels][0] : null;
}

/**
 * A known agent or person's exact id or written name reads as its registered name; an
 * unregistered plain stored name reads as itself; an opaque id that no known owner has
 * reads "Unknown agent" / "Unknown person" (or "Agent" / "Person" while loading),
 * with the id only in the hover text.
 */
export function ticketOwnerDisplay(owners: readonly TicketOwnerChoice[] | null, id: string): TicketOwnerDisplay {
  if (!id) return { name: "", title: "", unknown: false };
  const label = resolveRegisteredOwnerLabel(owners, id);
  if (label) return { name: label, title: label, unknown: false };
  if (isOpaquePersonId(id)) {
    return { name: owners ? "Unknown person" : "Person", title: id, unknown: true };
  }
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
