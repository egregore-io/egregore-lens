import { useRef } from "react";
import { resolveAgentActivity } from "./agentActivity";
import type { NexusMember } from "./model";

/** Who works now, as one word that is the same until somebody begins or stops. */
export function workingSessions(members: readonly NexusMember[]): string {
  return members.filter((member) => resolveAgentActivity({ member }).working).map((member) => member.sessionId).join(" ");
}

export type Rank = Readonly<{ waiting: boolean; unseen: boolean; working: boolean }>;
export const rankOf = ({ waiting, unseen, working }: Rank) => (waiting ? 4 : 0) + (unseen ? 2 : 0) + (working ? 1 : 0);

/** First who waits, then who has something unread, then who works; in each by name. */
export function orderByNews<T extends { name: string }>(rows: readonly T[], rank: (row: T) => number): T[] {
  const ranks = new Map(rows.map((row) => [row, rank(row)]));
  return [...rows].sort((a, b) => ranks.get(b)! - ranks.get(a)! || a.name.localeCompare(b.name));
}

/** Everybody by what they have to say. Whoever is opened keeps the place it was pressed at: its messages are read now, but its line does not run away. */
export function useSteadyOrder(
  members: readonly NexusMember[], atWork: string,
  unseen: (member: NexusMember) => boolean, waits: (member: NexusMember) => boolean, isOpen: (member: NexusMember) => boolean,
): readonly NexusMember[] {
  const working = new Set(atWork.split(" "));
  const last = useRef(new Map<string, number>());
  const held = useRef<{ session: string; rank: number } | null>(null);
  const open = members.find(isOpen)?.sessionId ?? null;
  const now = new Map(members.map((member) => [member.sessionId, rankOf({ waiting: waits(member), unseen: unseen(member), working: working.has(member.sessionId) })]));
  if (!open) held.current = null;
  else if (held.current?.session !== open) held.current = { session: open, rank: last.current.get(open) ?? now.get(open) ?? 0 };
  if (held.current) now.set(held.current.session, held.current.rank);
  last.current = now;
  return orderByNews(members, (member) => now.get(member.sessionId) ?? 0);
}
