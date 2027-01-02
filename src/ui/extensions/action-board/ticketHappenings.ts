import type { ActionItemUpdate, BoardActivityEvent, BoardEvent, BoardReviewRound } from "@/runtime/types/projects";
import { activityGroup, ticketEvents, ticketEventKindLabel, type TicketEvent } from "./ticketEvents";

type Base = { id: string; at: number; who: string };
/** One thing that happened on a ticket, oldest first. What people say to each other is not here. */
export type Happening =
  | Base & { kind: "note"; word: string; event: TicketEvent }
  | Base & { kind: "review"; passed: boolean; text: string; findings: readonly string[]; round?: number; receipt?: string | null; repro?: string | null; source?: string }
  | Base & { kind: "line"; event: TicketEvent }
  /** Work of one kind by one agent, in one go. */
  | Base & { kind: "work"; group: string; rows: TicketEvent[] };

export const happenedFilters = {
  all: "Everything",
  reviews: "Reviews",
  work: "Work",
  changes: "Changes to it",
} as const;
export type HappenedFilter = keyof typeof happenedFilters;

const filterOf: Record<Happening["kind"], HappenedFilter> = { note: "work", work: "work", review: "reviews", line: "changes" };
export const happenedMatches = (row: Happening, filter: HappenedFilter) => filter === "all" || filterOf[row.kind] === filter;

const passed = (verdict: unknown) => {
  const word = String(verdict ?? "").trim().toUpperCase();
  return word === "PASS" ? true : word === "HOLD" ? false : null;
};

export function ticketHappenings(
  itemId: string,
  updates: readonly ActionItemUpdate[],
  history: readonly BoardEvent[],
  rounds: readonly BoardReviewRound[],
  tools: readonly BoardActivityEvent[] = [],
): Happening[] {
  const roundOf = new Map(history.filter((event) => event.type === "review.verdict")
    .map((event) => ["board:" + event.id, String(event.payload.roundRef ?? "")]));
  const told = new Set<string>();
  const out: Happening[] = [];
  for (const event of ticketEvents(itemId, updates, history, tools)) {
    const { eventId: id, timestampMs: at, agentId: who, kind } = event;
    const base = { id, at, who };
    if (kind === "review.verdict") {
      const ref = roundOf.get(id);
      const round = rounds.find((candidate) => candidate.roundRef === ref);
      const verdict = passed(round?.verdict ?? history.find((row) => "board:" + row.id === id)?.payload.verdict);
      if (verdict !== null) {
        if (round) told.add(round.roundRef);
        const body = history.find((row) => "board:" + row.id === id)?.payload.body;
        out.push({
          ...base, kind: "review", passed: verdict, findings: [],
          who: round?.reviewerId || who,
          text: round?.body || (typeof body === "string" ? body : ""),
          round: round?.round, receipt: round?.receipt, repro: round?.repro,
        });
        continue;
      }
    }
    if (kind === "passed" || kind === "held") {
      out.push({ ...base, kind: "review", passed: kind === "passed", text: event.summary, findings: event.detailLines ?? [], source: id });
      continue;
    }
    const group = activityGroup(kind);
    if (group) out.push({ ...base, kind: "work", group, rows: [event] });
    else if (event.auto || id.startsWith("board:")) out.push({ ...base, kind: "line", event });
    else out.push({ ...base, kind: "note", word: kind === "note" ? "" : ticketEventKindLabel(kind), event });
  }
  // A verdict whose event is not kept any more is still a verdict.
  for (const round of rounds) {
    const verdict = passed(round.verdict);
    if (verdict === null || told.has(round.roundRef)) continue;
    out.push({
      id: "round:" + round.roundRef, at: Math.round((round.updatedAt || round.createdAt) * 1000), who: round.reviewerId ?? "",
      kind: "review", passed: verdict, text: round.body ?? "", findings: [], round: round.round, receipt: round.receipt, repro: round.repro,
    });
  }
  out.sort((a, b) => a.at - b.at);
  const joined: Happening[] = [];
  const verdicts = new Set(out.flatMap((row) => row.kind === "review" && row.text ? [oneLine(row.text)] : []));
  for (const found of out) {
    let row = found;
    if (row.kind === "note" && DONE_CHECK.test(row.event.summary)) {
      // The review says the same right beside it. Otherwise it stays, without the name of its round.
      if (verdicts.has(oneLine(row.event.summary.replace(DONE_CHECK, "")))) continue;
      row = { ...row, event: { ...row.event, summary: row.event.summary.replace(DONE_CHECK, "Done-check $1. ").trim() } };
    }
    const last = joined.at(-1);
    if (row.kind === "work" && last?.kind === "work" && last.group === row.group && last.who === row.who && sameDay(last.at, row.at)) {
      last.rows.push(...row.rows);
      last.at = row.at;
    } else joined.push(row);
  }
  return joined;
}

const DONE_CHECK = /^Done-check (\w+) \[[^\]]*\]\s*/;
const oneLine = (text: string) => text.split(/\s+/).filter(Boolean).join(" ");

export const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

export function dayWord(at: number, now = Date.now()): string {
  if (sameDay(at, now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(at, yesterday.getTime())) return "Yesterday";
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Date(at).toLocaleDateString([], { day: "numeric", month: "long", ...(sameYear ? {} : { year: "numeric" }) });
}

const WORK_WORDS: Record<string, [one: string, many: string]> = {
  Edits: ["change to a file", "changes to files"],
  Commands: ["command", "commands"],
  Tests: ["test run", "test runs"],
  Git: ["step in Git", "steps in Git"],
  Builds: ["build", "builds"],
};

/** "2 builds", and how they went where that is known. */
export function workWords(group: string, rows: readonly TicketEvent[]): string {
  const [one, many] = WORK_WORDS[group] ?? [group.toLowerCase(), group.toLowerCase()];
  const ended = rows.filter((row) => row.exitCode != null);
  const failed = ended.filter((row) => row.exitCode !== 0).length;
  const known = !["Edits", "Git"].includes(group) && ended.length === rows.length;
  const count = rows.length === 1 ? "" : rows.length === 2 ? "both " : "all ";
  const how = !known ? "" : failed === 0 ? `, ${count}passed` : failed === rows.length ? `, ${count}failed` : `, ${failed} failed`;
  return `${rows.length} ${rows.length === 1 ? one : many}${how}`;
}

/** The latest verdict sent it back and nothing has asked for another look since. */
export function sentBack(rows: readonly Happening[]): Extract<Happening, { kind: "review" }> | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (row.kind === "review") return row.passed ? null : row;
    if (row.kind !== "work" && ["sent_to_review", "review.started"].includes(row.event.kind)) return null;
  }
  return null;
}
