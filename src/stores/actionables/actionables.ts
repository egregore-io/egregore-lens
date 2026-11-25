// Actionables (Owner 2026-11-25: "actionables are decisions, tickets or
// anything that requires me"): ONE list of everything waiting on the person
// for a project, from the stores' real data, so the Overview, the inbox and a
// future header mark read the same thing.
//
// Kinds, and the signal each one rests on:
// - decision: an open decision of the project's Decisions board (it awaits
//   the person's answer by definition);
// - ticket: an open ticket assigned to the person (not in the backlog),
//   including one in review with them;
// - discussion: an open comment thread on a ticket whose latest entry came
//   from an agent (or a reply door): a question to the person, unanswered;
// - terminal: permission prompts and agent questions forwarded from Nexus
//   (T-118). NOT BUILT: the slot exists, nothing fills it yet.
// A mock-up or document awaiting the person's comments is not listed: the
// store keeps no record of such a request.
//
// Each entry: its kind, title, who asks, how long it has waited, and the one
// action it needs (decide, review, answer, install, do). Longest waiting first.
import { itemKind, type ActionColumnKind } from "@/stores/actionColumns/actionColumns";

/**
 * Who "you" is. The store keeps no identity for the person using Lens; the
 * board's agents assign the person's tickets to this name (`assignee.id`).
 */
export const PERSON_ASSIGNEES: ReadonlySet<string> = new Set(["earl", "you", "me", "operator"]);

export function isPersonAssignee(id: string | null | undefined): boolean {
  return Boolean(id) && PERSON_ASSIGNEES.has(String(id).trim().toLowerCase());
}

export type ActionableKind = "decision" | "ticket" | "discussion" | "terminal";
export type ActionableAction = "decide" | "review" | "answer" | "install" | "do";

export type ActionableTarget =
  | Readonly<{ kind: "decision"; decisionId: string; ref: string }>
  | Readonly<{ kind: "ticket"; taskId: string; ref: string | null }>
  | Readonly<{ kind: "discussion"; taskId: string; ref: string | null; threadId: string }>
  | Readonly<{ kind: "terminal"; requestId: string }>;

export type Actionable = Readonly<{
  /** Stable across reads. */
  key: string;
  kind: ActionableKind;
  /** The alias shown before the title (T-25, D-45), when it has one. */
  ref: string | null;
  title: string;
  /** Who asks (or passed it): an agent's name; null when the store does not say. */
  askedBy: string | null;
  /** Since when it has waited (epoch ms), and for how long at `now`. */
  since: number;
  waitedMs: number;
  action: ActionableAction;
  /** The hover words: why it waits on the person. */
  why: string;
  target: ActionableTarget;
}>;

/** What the source reads of a ticket (a persisted action item). */
export type ActionableTicket = Readonly<{
  id: string;
  ref?: string | null;
  title: string;
  description: string;
  status: string;
  egregoreProjectId?: string | null;
  assignee: Readonly<{ type?: string; id: string }>;
  origin?: Readonly<{ type?: string; id: string }> | null;
  createdAt: number;
  updatedAt: number;
  completedAt?: number | null;
  statusChangedAt?: number | null;
}>;

/** What the source reads of an open decision. */
export type ActionableDecision = Readonly<{
  id: string;
  ref: string;
  title: string;
  askedBy?: Readonly<{ type?: string; label?: string; id?: string }> | null;
  createdAt: number;
}>;

/** What the source reads of a ticket's comment thread (a project thread row). */
export type ActionableDiscussion = Readonly<{
  taskId: string;
  threadId: string;
  state?: string;
  latest: Readonly<{ id: string; preview: string; author: unknown; createdAt: number }> | null;
}>;

/** A terminal request forwarded from Nexus (T-118: not built; the slot only). */
export type ActionableTerminalRequest = Readonly<{ id: string; title: string; askedBy: string | null; createdAt: number }>;

export type ActionablesInput = Readonly<{
  projectId: string;
  now: number;
  tickets: readonly ActionableTicket[];
  decisions: readonly ActionableDecision[];
  discussions: readonly ActionableDiscussion[];
  terminalRequests?: readonly ActionableTerminalRequest[];
}>;

const OPEN: ReadonlySet<ActionColumnKind> = new Set(["not_started", "active", "waiting", "review"]);

const kindOf = (ticket: ActionableTicket) => itemKind({ status: ticket.status, egregoreProjectId: ticket.egregoreProjectId ?? "" });

/** The description's "Now:" line (the board's four-part shape), plain. */
function nowLine(description: string): string {
  const match = /^\s*(?:\*\*|__)?now:(?:\*\*|__)?\s*(.*)$/im.exec(description);
  return match ? match[1]!.replace(/\*\*|__/g, "").trim() : "";
}

function ticketAction(ticket: ActionableTicket): { action: ActionableAction; why: string } {
  if (kindOf(ticket) === "review") return { action: "review", why: "In review with you: review this build" };
  // The ticket's own words ask for an install (the board's Now line).
  if (/\binstall\b/i.test(nowLine(ticket.description))) return { action: "install", why: "Assigned to you: it waits for your install" };
  return { action: "do", why: "Assigned to you" };
}

function authorOf(entry: unknown): { kind?: string; label?: string } {
  return entry && typeof entry === "object" ? (entry as { kind?: string; label?: string }) : {};
}

export function projectActionables(input: ActionablesInput): Actionable[] {
  const { projectId, now } = input;
  const mine = input.tickets.filter((ticket) => (ticket.egregoreProjectId ?? "") === projectId);
  const byId = new Map(mine.map((ticket) => [ticket.id, ticket]));
  const out: Actionable[] = [];
  const add = (entry: Omit<Actionable, "waitedMs">) => out.push({ ...entry, waitedMs: Math.max(0, now - entry.since) });

  for (const decision of input.decisions) {
    add({
      key: `decision:${decision.id}`, kind: "decision", ref: decision.ref, title: decision.title,
      // A decision the person put on the board themself names no asker.
      askedBy: decision.askedBy?.type === "user" ? null : decision.askedBy?.label || decision.askedBy?.id || null,
      since: decision.createdAt,
      action: "decide", why: "An open decision: it waits for your answer",
      target: { kind: "decision", decisionId: decision.id, ref: decision.ref },
    });
  }
  for (const ticket of mine) {
    if (!OPEN.has(kindOf(ticket)) || ticket.status === "backlog" || !isPersonAssignee(ticket.assignee.id)) continue;
    const { action, why } = ticketAction(ticket);
    add({
      key: `ticket:${ticket.id}`, kind: "ticket", ref: ticket.ref ?? null, title: ticket.title,
      askedBy: ticket.origin?.id && !isPersonAssignee(ticket.origin.id) ? ticket.origin.id : null,
      since: ticket.statusChangedAt ?? ticket.completedAt ?? ticket.updatedAt,
      action, why, target: { kind: "ticket", taskId: ticket.id, ref: ticket.ref ?? null },
    });
  }
  for (const thread of input.discussions) {
    const ticket = byId.get(thread.taskId);
    const author = authorOf(thread.latest?.author);
    if (!ticket || !thread.latest || thread.state === "closed" || !OPEN.has(kindOf(ticket))) continue;
    if (author.kind !== "agent" && author.kind !== "reply_door") continue;
    add({
      key: `discussion:${thread.threadId}`, kind: "discussion", ref: ticket.ref ?? null, title: ticket.title,
      askedBy: author.label || null, since: thread.latest.createdAt,
      action: "answer", why: `${author.label || "An agent"} asked: ${thread.latest.preview}`,
      target: { kind: "discussion", taskId: ticket.id, ref: ticket.ref ?? null, threadId: thread.threadId },
    });
  }
  for (const request of input.terminalRequests ?? []) {
    add({
      key: `terminal:${request.id}`, kind: "terminal", ref: null, title: request.title, askedBy: request.askedBy,
      since: request.createdAt, action: "answer", why: "A terminal asks you",
      target: { kind: "terminal", requestId: request.id },
    });
  }
  return out.sort((a, b) => a.since - b.since || a.key.localeCompare(b.key));
}

/** How long, as the board writes it: 33m, 4h, 2d. */
export function formatWaited(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
