// Actionables ("actionables are decisions, tickets or
// anything that requires me"): ONE list of everything waiting on the person
// for a project, from the stores' real data, so the Overview, the inbox and a
// future header mark read the same thing.
//
// Kinds, and the signal each one rests on:
// - decision: an open decision of the project's Decisions board (it awaits
//   the person's answer by definition);
// - ticket: a ticket assigned to the person whose status is not terminal
//   (not done, not dropped), including one in review with them. Ready routes
// to the closer, not the builder: PM-only handoffs do not wait on Operator;
// - discussion: an open thread on an open ticket whose latest entry was
//   ADDRESSED TO the person (one of its recipients is the person) and that
//   they have not answered since (it is still the latest entry). An agent's
// entry sent to nobody never counts: on the real board in the earlier design agents
//   move ticket history and progress lines into discussions (51 rows of
// "manager · Answer", none a question). The store records no recipient for
//   an agent's relayed entry yet, so the caller marks `addressedToPerson`
//   only where it knows; today nothing qualifies;
// - terminal: permission prompts and agent questions forwarded from Nexus
//. NOT BUILT: the slot exists, nothing fills it yet.
// A mock-up or document awaiting the person's comments is not listed: the
// store keeps no record of such a request.
//
// One entry per ticket at most: a question on a ticket that is already listed
// adds its reason to that entry. Each entry: its kind, title, who asks, how
// long it has waited, its reasons (shown on the row) and the one action it
// needs (decide, review, answer, install, do). Longest waiting first.
import { isOpaqueInternalId } from "@/lib/humanLabels";
import { itemKind, type ActionColumnKind } from "@/stores/actionColumns/actionColumns";
import { needsOversight } from "@/runtime/types/boardStatus";

/**
 * Who "you" is. The store keeps no identity for the person using Lens; the
 * board's agents assign the person's tickets to this name (`assignee.id`).
 */
export const PERSON_ASSIGNEES: ReadonlySet<string> = new Set(["you", "me", "operator"]);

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
  /** Exact asking agent id when recorded by the store; used for C40 recipient preselection. */
  askerId?: string | null;
  /** Since when it has waited (epoch ms), and for how long at `now`. */
  since: number;
  waitedMs: number;
  action: ActionableAction;
  /** Why it waits on the person, short, shown on the row (several when merged on one ticket). */
  reasons: readonly string[];
  /** The hover words: the reasons in full. */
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
  scheduledStart?: string;
  scheduledEnd?: string;
  metadata?: Readonly<Record<string, string | number | boolean | null>>;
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
  latest: Readonly<{
    id: string;
    preview: string;
    author: unknown;
    createdAt: number;
    /** One of this entry's recipients is the person (it was sent to them). Absent: not known, not counted. */
    addressedToPerson?: boolean;
  }> | null;
}>;

/** A terminal request forwarded from Nexus (not built; the slot only). */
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

const stripBriefFormatting = (text: string) => text.replace(/\*\*|__/g, "").trim();
const briefHeaderMatch = (line: string, word: string) =>
  new RegExp(`^\\s*(?:\\*\\*|__)?${word}(?:\\s*\\([^)\\n]*\\))?\\s*:(?:\\*\\*|__)?\\s*(.*)$`, "i").exec(line);

/** The board's four-part shape: the "Now:" paragraph and the "Left:" items, plain. */
export function ticketBrief(description: string): { now: string; left: string[] } | null {
  const lines = description.split("\n");
  const sectionHead = /^\s*(?:---|(?:\*\*|__)?[A-Z][\w ]{0,30}(?:\s*\([^)\n]*\))?\s*:(?:\*\*|__)?)/;
  const nowAt = lines.findIndex((line) => briefHeaderMatch(line, "now"));
  const leftAt = lines.findIndex((line) => briefHeaderMatch(line, "left"));
  if (nowAt < 0 && leftAt < 0) return null;
  const nowParts: string[] = [];
  if (nowAt >= 0) {
    const firstNow = stripBriefFormatting(briefHeaderMatch(lines[nowAt]!, "now")![1]!);
    if (firstNow) nowParts.push(firstNow);
    for (const line of lines.slice(nowAt + 1)) {
      if (!line.trim() || sectionHead.test(line)) break;
      nowParts.push(stripBriefFormatting(line));
    }
  }
  const now = nowParts.join(" ");
  const left: string[] = [];
  if (leftAt >= 0) {
    const first = stripBriefFormatting(briefHeaderMatch(lines[leftAt]!, "left")![1]!);
    if (first) left.push(first);
    for (const line of lines.slice(leftAt + 1)) {
      // The list runs until a blank line or the next section.
      if (!line.trim() || sectionHead.test(line)) break;
      left.push(stripBriefFormatting(line.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "")));
    }
  }
  return now || left.length ? { now, left } : null;
}

/** The description's "Now:" summary (including dated headers such as "Now (date):"), plain. */
function nowLine(description: string): string {
  return ticketBrief(description)?.now ?? "";
}

/** First line of the "Now:" header alone, for compatibility with persisted single-line tokens. */
function nowFirstLine(description: string): string {
  for (const line of description.split("\n")) {
    const match = briefHeaderMatch(line, "now");
    if (match) return stripBriefFormatting(match[1]!);
  }
  return "";
}

function ticketAction(ticket: ActionableTicket): { action: ActionableAction; reason: string; why: string } {
  if (needsOversight(ticket.status))
    return { action: "review", reason: "Needs oversight", why: "Needs oversight: check the changes and accept or send back" };
  if (kindOf(ticket) === "review") return { action: "review", reason: "In review with you", why: "In review with you: review this build" };
  // The ticket's own words ask for an install (the board's Now line).
  if (/\binstall\b/i.test(nowLine(ticket.description))) return { action: "install", reason: "Assigned to you", why: "Assigned to you: it waits for your install" };
  return { action: "do", reason: "Assigned to you", why: "Assigned to you" };
}

const TERMINAL: ReadonlySet<ActionColumnKind> = new Set(["done", "dropped"]);

function authorOf(entry: unknown): { kind?: string; label?: string; id?: string } {
  return entry && typeof entry === "object" ? (entry as { kind?: string; label?: string; id?: string }) : {};
}

/** Persist the person's answer to this install request and its exact window on the ticket. */
export function installWindowReviewMetadata(ticket: ActionableTicket, decision: "approved" | "deferred") {
  const start = ticket.scheduledStart || "";
  return {
    ...ticket.metadata,
    installWindowDecision: decision,
    installWindowRequest: nowLine(ticket.description),
    installWindowStart: start,
    installWindowEnd: ticket.scheduledEnd || "",
    installWindowDeferredUntil: decision === "deferred" ? new Date(start).getTime() : null,
  };
}

/** One ticket rule for the Overview, Projects Center and the Action Board. */
export function ticketWaitsOnPerson(ticket: ActionableTicket, now: number): boolean {
  const kind = kindOf(ticket);
  if (TERMINAL.has(kind) || ticket.status === "ready_for_pm") return false;
  if (needsOversight(ticket.status)) return true;
  if (!isPersonAssignee(ticket.assignee.id)) return false;
  const metadata = ticket.metadata;
  const fullNow = nowLine(ticket.description);
  const firstNow = nowFirstLine(ticket.description);
  const requestMatches =
    metadata?.installWindowRequest === fullNow ||
    (firstNow !== "" && metadata?.installWindowRequest === firstNow);
  if (!metadata?.installWindowDecision || ticketAction(ticket).action !== "install" ||
    !requestMatches ||
    metadata.installWindowStart !== (ticket.scheduledStart || "") ||
    metadata.installWindowEnd !== (ticket.scheduledEnd || "")) return true;
  if (metadata.installWindowDecision === "approved") return false;
  return !(metadata.installWindowDecision === "deferred" &&
    typeof metadata.installWindowDeferredUntil === "number" && now < metadata.installWindowDeferredUntil);
}

/**
 * The one question rule: an open thread whose latest entry was addressed TO
 * the person (one of its recipients is the person) by someone else, so they
 * have not answered since. Not known (`addressedToPerson` absent) never counts.
 */
export function entryAsksPerson(
  state: string | null | undefined,
  latest: Readonly<{ author: unknown; addressedToPerson?: boolean }> | null | undefined,
): boolean {
  return state !== "closed" && latest?.addressedToPerson === true && authorOf(latest.author).kind !== "user";
}

export function projectActionables(input: ActionablesInput): Actionable[] {
  const { projectId, now } = input;
  const mine = input.tickets.filter((ticket) => (ticket.egregoreProjectId ?? "") === projectId);
  const byId = new Map(mine.map((ticket) => [ticket.id, ticket]));
  const out: Actionable[] = [];
  const add = (entry: Omit<Actionable, "waitedMs">) => out.push({ ...entry, waitedMs: Math.max(0, now - entry.since) });

  for (const decision of input.decisions) {
    add({
      key: `decision:${decision.id}`, kind: "decision", ref: decision.ref, title: decision.title, reasons: ["Open decision"],
      // A decision the person put on the board themself names no asker.
      askedBy: decision.askedBy?.type === "user"
        ? null
        : (decision.askedBy?.label && !isOpaqueInternalId(decision.askedBy.label) ? decision.askedBy.label : null),
      askerId: decision.askedBy?.type === "user" ? null : decision.askedBy?.id || null,
      since: decision.createdAt,
      action: "decide", why: "An open decision: it waits for your answer",
      target: { kind: "decision", decisionId: decision.id, ref: decision.ref },
    });
  }
  const perTicket = new Map<string, number>();
  for (const ticket of mine) {
    if (!ticketWaitsOnPerson(ticket, now)) continue;
    const { action, reason, why } = ticketAction(ticket);
    perTicket.set(ticket.id, out.length);
    const asker = ticket.origin?.id && !isPersonAssignee(ticket.origin.id) ? ticket.origin.id : null;
    add({
      key: `ticket:${ticket.id}`, kind: "ticket", ref: ticket.ref ?? null, title: ticket.title, reasons: [reason],
      askedBy: asker,
      askerId: asker,
      since: ticket.statusChangedAt ?? ticket.completedAt ?? ticket.updatedAt,
      action, why, target: { kind: "ticket", taskId: ticket.id, ref: ticket.ref ?? null },
    });
  }
  for (const thread of input.discussions) {
    const ticket = byId.get(thread.taskId);
    const author = authorOf(thread.latest?.author);
    if (!ticket || !thread.latest || !OPEN.has(kindOf(ticket))) continue;
    // Sent TO the person, by someone else, and still the last word (no answer from them since).
    if (!entryAsksPerson(thread.state, thread.latest)) continue;
    const asked = `${author.label || "An agent"} asked: ${thread.latest.preview}`;
    const at = perTicket.get(ticket.id);
    if (at !== undefined) {
      // One entry per ticket: the question joins the ticket's reasons (once).
      const entry = out[at]!;
      if (!entry.reasons.includes("Asked you")) out[at] = { ...entry, reasons: [...entry.reasons, "Asked you"], why: `${entry.why}. ${asked}` };
      continue;
    }
    perTicket.set(ticket.id, out.length);
    add({
      key: `discussion:${thread.threadId}`, kind: "discussion", ref: ticket.ref ?? null, title: ticket.title, reasons: ["Asked you"],
      askedBy: author.label || null, askerId: author.id || null, since: thread.latest.createdAt,
      action: "answer", why: asked,
      target: { kind: "discussion", taskId: ticket.id, ref: ticket.ref ?? null, threadId: thread.threadId },
    });
  }
  for (const request of input.terminalRequests ?? []) {
    add({
      key: `terminal:${request.id}`, kind: "terminal", ref: null, title: request.title, askedBy: request.askedBy, reasons: ["Terminal asks"],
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
