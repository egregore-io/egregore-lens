import type { ProjectDecisionsOwner } from "@/ports";
import type { AgentAddress } from "./needsYouRequest";

/**
 * Rows per read for the Needs you panel (product default: five cards, then
 * "+N more"; C43 allows 1..100). Change it here only.
 */
export const NEEDS_YOU_PAGE_SIZE = 5;

const DECISION_REF = /^D-[1-9][0-9]*$/;
const MAX_OPTIONS = 8;

export type AdmittedDecisionOption = Readonly<{
  key: string;
  label: string;
  description: string;
  recommended: boolean;
}>;

/** One open decision as the host admitted it: plain frozen values only. */
export type AdmittedDecision = Readonly<{
  id: string;
  ref: string;
  projectId: string | null;
  title: string;
  /** Plain text, shown verbatim (never markdown). */
  context: string;
  options: readonly AdmittedDecisionOption[];
  recommendation: string;
  /** Kept for later slices; S1 always records the local user. */
  askedBy: Readonly<{ type: "user" | "agent"; id: string; label: string }>;
  asker?: Readonly<{ kind: "person" | "agent" | "system"; id: string }> | null;
  linkedTicketId?: string | null;
  createdAt: number;
  /** The stored revision this row was read at; an answer is committed only at it. */
  revision: number;
}>;

/**
 * What the panel shows. `unavailable`: no source, no reader, a provider that
 * is not ready, or a provider fault. `loading`, `failed` and `unavailable`
 * are an UNKNOWN count; `stale` is the last known one, marked.
 */
export type NeedsYouView =
  | Readonly<{ state: "unavailable" }>
  | Readonly<{ state: "loading" }>
  | Readonly<{ state: "failed"; error: string }>
  | Readonly<{
      state: "current" | "stale";
      decisions: readonly AdmittedDecision[];
      openTotal: number;
      readAt: number;
      error?: string;
    }>;

/** What the user gave as the answer: one of the stored options, or their own words. */
export type DecisionAnswer =
  | Readonly<{ kind: "option"; key: string; note?: string }>
  | Readonly<{ kind: "text"; text: string }>
  /** The stored recommended option, with nothing picked. */
  | Readonly<{ kind: "approve"; note?: string }>;

/**
 * Where a decision's notes go (the agent who is asked about it), supplied by
 * the dashboard host per decision. `recipientLabel` null: nobody to send to.
 * `send` reports honestly: sent, or saved here but not sent, or refused.
 */
export type DecisionNoteSender = Readonly<{
  recipientLabel: string | null;
  /** A recorded answer's recipient identity, held from the click for its outcome send (when `outcomeRecipientKey` is absent). */
  recipientKey?: string | null;
  outcomeRecipientLabel?: string | null;
  outcomeRecipientKey?: string | null;
  outcomeUnreachableReason?: string | null;
  /**
   * Who a Discuss note's text would go to now, for the Send label only: names,
   * owner first. Never pins the send: Send resolves the owner and each @mention from live data.
   */
  audience?(text: string): Readonly<{ labels: readonly string[]; unreachable?: readonly string[] }>;
  /** The one who asked, as the way to their chat needs it; null while no live agent is known. */
  agent?: AgentAddress | null;
  /** Why there is nobody to send to (no live owner, store unreadable…), when there is a reason. */
  reason?: string | null;
  /**
   * A Discuss note (no `expected`), or a recorded answer's outcome (`purpose: "outcome"`, with
   * the outcome recipient held from the click). A Discuss note's result is per recipient:
   * `sentTo` (Nexus accepted), `notSent` (Nexus's error text), `unreachable` (not a live agent).
   */
  send(
    text: string,
    expected?: { recipientKey: string | null; purpose?: "outcome"; revision?: number },
  ): Promise<
    | Readonly<{
        ok: true;
        threadRef: string;
        sentTo?: readonly string[];
        pending?: readonly string[];
        notSent?: readonly Readonly<{ label: string; error: string }>[];
        unreachable?: readonly Readonly<{ label: string; role?: "owner" | "mention"; reason: string }>[];
      }>
    | Readonly<{ ok: false; message: string; saved: boolean }>
  >;
}>;

/** The outcome of a recorded answer or a removal, said by the panel: the card itself leaves the list. */
export type DecisionNotice = Readonly<{
  tone: "error" | "done";
  text: string;
  /** A removal that can be put back: the decision at the revision the removal left it. */
  undo?: DecisionAtRevision;
  notification?: { detail: string; retry: () => Promise<DecisionNotice> };
  /** Who was told of a recorded answer. */
  to?: string;
  /** Why nobody could be told of it. */
  unsent?: string;
}>;

/** A hook the host passes down (always the same function), called once per open decision card. */
export type UseDecisionNoteSender = (decision: AdmittedDecision) => DecisionNoteSender | null;

/** The result of one answer or reopen, in words the row can show. */
export type DecisionWriteOutcome =
  /** `revision`: the stored revision after the write, when the store returned it. */
  | Readonly<{ ok: true; revision?: number }>
  | Readonly<{ ok: false; message: string }>;

/** What a reopen needs: the decision and the revision it is at. */
export type DecisionAtRevision = Readonly<{ id: string; ref: string; revision: number }>;

/** Decided rows read for the Decisions tab (C43 allows 1..100 per page). */
export const DECIDED_PAGE_SIZE = 100;

/** One decided decision: its question, the current answer and the revision shown. */
export type DecidedDecision = Readonly<{
  asker?: AdmittedDecision["asker"];
  id: string;
  ref: string;
  title: string;
  /** The chosen option as "(a) label", or the written answer. */
  answer: string;
  selectedOption?: Readonly<{ key: string; label: string }>;
  note: string;
  decidedAt: number;
  revision: number;
}>;

/** `failed` and `unavailable` are UNKNOWN, never "none decided"; `stale` is the last read, marked. */
export type DecidedView =
  | Readonly<{ state: "unavailable" }>
  | Readonly<{ state: "loading" }>
  | Readonly<{ state: "failed"; error: string }>
  | Readonly<{
      state: "current" | "stale";
      /** Newest decided first. */
      decisions: readonly DecidedDecision[];
      total: number;
      error?: string;
    }>;

function admitAsker(value: unknown): AdmittedDecision["asker"] {
  let asking: AdmittedDecision["asker"] = null;
  if (value != null) {
    const identity = record(value, "returned malformed asking metadata");
    const kind = identity.kind;
    if (kind !== "person" && kind !== "agent" && kind !== "system") refuse("returned malformed asking identity kind");
    const id = text(identity.id, "returned malformed asking identity");
    if (!id || id.length > 256 || /[\x00-\x1f\x7f]/.test(id)) refuse("returned malformed asking identity");
    asking = Object.freeze({kind, id});
  }
  return asking;
}

function admitDecided(raw: unknown, projectId: string | null): DecidedDecision {
  const row = record(raw, "returned a malformed row");
  const id = text(row.id, "returned a malformed row");
  const ref = text(row.ref, "returned a malformed row");
  const title = text(row.title, "returned a malformed row");
  if (!id || !DECISION_REF.test(ref)) refuse("returned a malformed row");
  if (row.state !== "decided") refuse("returned a row that is not decided");
  if (projectId !== null && row.project_id !== projectId) refuse("returned a row of another project");
  const revision = row.revision;
  const decidedAt = row.decided_at;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) {
    refuse("returned a row without a revision");
  }
  if (typeof decidedAt !== "number" || !Number.isFinite(decidedAt)) refuse("returned a decided row without a time");
  const event = record(row.answer, "returned a decided row without an answer");
  const key = event.option_key;
  const label = event.option_label;
  const written = event.text;
  let answer: string;
  if (typeof key === "string" && key) {
    answer = typeof label === "string" && label ? `(${key}) ${label}` : `(${key})`;
  } else if (typeof written === "string" && written) {
    answer = written;
  } else {
    refuse("returned a decided row without an answer");
  }
  const note = typeof event.note === "string" ? event.note : "";
  const asker = admitAsker(row.asker);
  const selectedOption = typeof key === "string" && key && typeof label === "string" && label
    ? Object.freeze({ key, label }) : null;
  return Object.freeze({ id, ref, title, answer, note, decidedAt, revision,
    ...(asker && { asker }), ...(selectedOption && { selectedOption }) });
}

/**
 * Admit one page of decided decisions for a scope. Anything that is not a
 * decided row of that scope makes the whole page `failed` (unknown), never a
 * shorter list.
 */
export function admitDecidedDecisions(raw: unknown, projectId: string | null): DecidedView {
  try {
    const page = record(raw, "returned no page");
    const rows = page.decisions;
    if (!Array.isArray(rows) || rows.length > DECIDED_PAGE_SIZE) refuse("returned a malformed page");
    const counts = record(page.counts, "returned a malformed page");
    const total = counts.decided;
    if (typeof total !== "number" || !Number.isInteger(total) || total < rows.length) {
      refuse("returned a malformed total");
    }
    const decisions: DecidedDecision[] = [];
    for (let index = 0; index < rows.length; index += 1) decisions.push(admitDecided(rows[index], projectId));
    decisions.sort((left, right) => right.decidedAt - left.decidedAt);
    return Object.freeze({ state: "current" as const, decisions: Object.freeze(decisions), total });
  } catch (error) {
    return Object.freeze({
      state: "failed" as const,
      error: error instanceof Refused ? `The decided list ${error.message}.` : "The decided list could not be read.",
    });
  }
}

export type DecisionsAdmission =
  | Readonly<{ ok: true; view: NeedsYouView }>
  | Readonly<{ ok: false; reason: string }>;

class Refused extends Error {}

function refuse(reason: string): never {
  throw new Refused(reason);
}

function record(value: unknown, reason: string): Record<string, unknown> {
  if (!value || typeof value !== "object") refuse(reason);
  return value as Record<string, unknown>;
}

function text(value: unknown, reason: string): string {
  if (typeof value !== "string") refuse(reason);
  return value;
}

function admitOption(raw: unknown, recommendedKey: string | null): AdmittedDecisionOption {
  const option = record(raw, "returned a malformed option");
  const key = text(option.key, "returned a malformed option");
  const label = text(option.label, "returned a malformed option");
  const description = text(option.description, "returned a malformed option");
  if (!key) refuse("returned a malformed option");
  return Object.freeze({ key, label, description, recommended: recommendedKey !== null && key === recommendedKey });
}

function admitDecision(raw: unknown, owner: ProjectDecisionsOwner): AdmittedDecision {
  const row = record(raw, "returned a malformed row");
  const id = text(row.id, "returned a malformed row");
  const ref = text(row.ref, "returned a malformed row");
  const state = row.state;
  const projectId = row.project_id;
  const title = text(row.title, "returned a malformed row");
  const context = text(row.context, "returned a malformed row");
  const options = row.options;
  const recommendedKey = row.recommended_key;
  const recommendation = text(row.recommendation, "returned a malformed row");
  const askedBy = record(row.asked_by, "returned a malformed row");
  const createdAt = row.created_at;
  const revision = row.revision;
  if (!id) refuse("returned a row without an id");
  if (!DECISION_REF.test(ref)) refuse("returned a row with a malformed alias");
  if (state !== "open") refuse("returned a row that is not open");
  if (projectId !== null && typeof projectId !== "string") refuse("returned a malformed row");
  if (owner.scope.kind === "project" && projectId !== owner.scope.projectId) {
    refuse("returned a row of another project");
  }
  if (recommendedKey !== null && typeof recommendedKey !== "string") refuse("returned a malformed row");
  if (!Array.isArray(options)) refuse("returned a malformed row");
  const optionCount = options.length;
  if (optionCount > MAX_OPTIONS) refuse("returned more than eight options");
  const admittedOptions: AdmittedDecisionOption[] = [];
  for (let index = 0; index < optionCount; index += 1) {
    admittedOptions.push(admitOption(options[index], recommendedKey));
  }
  const askerType = askedBy.type;
  if (askerType !== "user" && askerType !== "agent") refuse("returned a malformed row");
  const asker = Object.freeze({
    type: askerType,
    id: text(askedBy.id, "returned a malformed row"),
    label: text(askedBy.label, "returned a malformed row"),
  });
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) refuse("returned a malformed row");
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) {
    refuse("returned a row without a revision");
  }
  const asking = admitAsker(row.asker);
  return Object.freeze({
    id,
    ref,
    projectId,
    title,
    context,
    options: Object.freeze(admittedOptions),
    recommendation,
    askedBy: asker,
    asker: asking,
    linkedTicketId: typeof row.linked_ticket_id === "string" ? row.linked_ticket_id : null,
    createdAt,
    revision,
  });
}

function admit(raw: unknown, owner: ProjectDecisionsOwner): NeedsYouView {
  const snapshot = record(raw, "returned no snapshot");
  if (snapshot.owner !== owner) refuse("returned another owner's snapshot");
  const state = snapshot.state;
  if (state === "loading") return Object.freeze({ state: "loading" as const });
  if (state === "failed") {
    return Object.freeze({ state: "failed" as const, error: text(snapshot.error, "returned a failure without words") });
  }
  if (state !== "current" && state !== "stale") refuse("returned an unknown state");
  const rows = snapshot.decisions;
  const openTotal = snapshot.openTotal;
  const readAt = snapshot.readAt;
  const error = state === "stale" ? text(snapshot.error, "returned a stale snapshot without words") : undefined;
  if (!Array.isArray(rows)) refuse("returned a malformed page");
  const count = rows.length;
  if (!owner.readNextPage && count > owner.limit) refuse("returned more rows than its page");
  const decisions: AdmittedDecision[] = [];
  for (let index = 0; index < count; index += 1) decisions.push(admitDecision(rows[index], owner));
  if (typeof openTotal !== "number" || !Number.isInteger(openTotal) || openTotal < count) {
    refuse("returned a malformed total");
  }
  if (typeof readAt !== "number" || !Number.isFinite(readAt)) refuse("returned a malformed read time");
  return Object.freeze({
    state,
    decisions: Object.freeze(decisions),
    openTotal,
    readAt,
    ...(error === undefined ? {} : { error }),
  });
}

/**
 * Admit a provider snapshot for `owner` (C35 "Decisions source"). Every
 * provider field is read ONCE into plain frozen values; anything that is not
 * the current owner's open first page is refused with a fixed host reason
 * (never provider text). A throwing getter is contained as a refusal.
 */
export function admitProjectDecisionsSnapshot(raw: unknown, owner: ProjectDecisionsOwner): DecisionsAdmission {
  try {
    return Object.freeze({ ok: true as const, view: admit(raw, owner) });
  } catch (error) {
    return Object.freeze({
      ok: false as const,
      reason: error instanceof Refused ? error.message : "returned an unreadable snapshot",
    });
  }
}

type CountLabel = Readonly<{ text: string | null; name: string }>;

function openWords(count: number): string {
  return `${count} open ${count === 1 ? "decision" : "decisions"}`;
}

/** The panel header's count chip. `text: null` hides it (confirmed zero only). */
export function needsYouCount(view: NeedsYouView): CountLabel {
  if (view.state === "current") {
    return view.openTotal === 0
      ? { text: null, name: "No open decisions" }
      : { text: `${view.openTotal} open`, name: openWords(view.openTotal) };
  }
  if (view.state === "stale") {
    return { text: `${view.openTotal} open`, name: `${openWords(view.openTotal)}, not current` };
  }
  return { text: "?", name: "Open decisions unknown" };
}

/** The Decisions tab's chip: a number only for a confirmed count above zero. */
export function decisionsTabCount(view: NeedsYouView): CountLabel {
  if (view.state === "current") {
    return view.openTotal === 0
      ? { text: null, name: "Decisions, none open" }
      : { text: String(view.openTotal), name: `Decisions, ${view.openTotal} open` };
  }
  if (view.state === "stale") return { text: "?", name: "Decisions, open count not current" };
  return { text: "?", name: "Decisions, open count unknown" };
}

/** Open decisions the panel does not show: the backend's total minus the rows read with it. */
export function needsYouMore(view: NeedsYouView): number {
  if (view.state !== "current" && view.state !== "stale") return 0;
  return Math.max(0, view.openTotal - view.decisions.length);
}

export function decisionOptionName(option: AdmittedDecisionOption): string {
  return `(${option.key}) ${option.label}${option.recommended ? ", recommended" : ""}`;
}

export function isoTime(ms: number): string | undefined {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function fullTime(ms: number): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

export function clockTime(ms: number): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
