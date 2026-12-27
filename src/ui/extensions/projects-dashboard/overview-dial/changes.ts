// What happened to a project's tickets, read from the records the Action Board
// keeps: a ticket was made, went to another stage, or was closed. Days and
// hours are those of the person's own clock.
import { actionColumnsFor, builtInActionColumns, knownActionItemKind, type ProjectActivityEntry } from "@/ui/extensions/host";

export type ChangeKind = "closed" | "new" | "review" | "started" | "blocked";
export type Change = Readonly<{
  id: string; kind: ChangeKind; at: number; ticketId: string | null; ref: string | null; actor: string | null; title: string;
}>;
export type ChangeDay = Readonly<{ start: number; hours: readonly number[]; rows: readonly Change[]; known: boolean }>;
export type ChangeEntry = Pick<ProjectActivityEntry, "id" | "kind" | "actor" | "summary" | "created_at" | "ticket_id" | "ticket_ref">;

export const CHANGE_DAYS = 14;
const HOUR = 3_600_000;
/** One write closes a ticket and records its move; the two carry nearly the same time. */
const SAME_WRITE = 2_000;

const ofStage = { active: "started", review: "review", waiting: "blocked", done: "closed" } as const;
const said: Record<ChangeKind, [one: string, many: string]> = {
  closed: ["Closed", "closed"], new: ["New", "new"], review: ["Went to review", "went to review"],
  started: ["Started", "started"], blocked: ["Got stuck", "got stuck"],
};
const ORDER: readonly ChangeKind[] = ["closed", "new", "review", "started", "blocked"];

export const changeWord = (kind: ChangeKind) => said[kind][0];

/** Midnight that many days before the day of `now`. */
export function dayStart(now: number, before = 0) {
  const day = new Date(now);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - before).getTime();
}

/** Where a recorded move went ("Todo → In Progress", "Moved to Done"), as the stage's id. */
function movedTo(summary: string, projectId: string): string | null {
  const said = /^(?:Moved to\s+|.*(?:->|→)\s*)(.+)$/i.exec(summary.trim())?.[1]?.trim().toLowerCase();
  if (!said) return null;
  const id = said.replace(/[\s-]+/g, "_");
  const stages = [...actionColumnsFor(projectId).columns, ...builtInActionColumns(projectId).columns];
  return stages.find(stage => stage.id.toLowerCase() === said || stage.id === id || stage.name.trim().toLowerCase() === said)?.id ?? null;
}

function kindOf(entry: ChangeEntry, projectId: string): ChangeKind | null {
  if (entry.kind === "ticket_created") return "new";
  if (entry.kind === "ticket_closed") return "closed";
  // Where it came from may be a stage the board no longer has; where it went is what counts.
  const status = entry.kind === "status_change" ? movedTo(entry.summary, projectId) : null;
  if (!status || status === "paused") return null;
  const stage = knownActionItemKind({ status, egregoreProjectId: projectId } as Parameters<typeof knownActionItemKind>[0]);
  return stage && stage in ofStage ? ofStage[stage as keyof typeof ofStage] : null;
}

/** The records as changes, newest first. A move that says nothing new about a ticket is left out. */
export function changesOf(entries: readonly ChangeEntry[], projectId: string): Change[] {
  const moves = new Map<string, number[]>();
  const rows: Change[] = [];
  const ordered = [...entries].sort((a, b) => Number(a.kind === "ticket_closed") - Number(b.kind === "ticket_closed"));
  for (const entry of ordered) {
    const kind = kindOf(entry, projectId);
    if (!kind) continue;
    if (kind === "closed" && entry.ticket_id) {
      const known = moves.get(entry.ticket_id) ?? [];
      if (entry.kind === "ticket_closed" && known.some(at => Math.abs(at - entry.created_at) < SAME_WRITE)) continue;
      moves.set(entry.ticket_id, [...known, entry.created_at]);
    }
    rows.push({
      id: entry.id, kind, at: entry.created_at, ticketId: entry.ticket_id ?? null, ref: entry.ticket_ref ?? null,
      actor: entry.actor?.trim() || null, title: entry.summary.replace(/^(?:Created|Closed) /, ""),
    });
  }
  return rows.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
}

/** Two weeks, today last. Days before `since` are not known. */
export function changeDays(rows: readonly Change[], now: number, since: number): ChangeDay[] {
  const starts = Array.from({ length: CHANGE_DAYS + 1 }, (_, i) => dayStart(now, CHANGE_DAYS - 1 - i));
  return starts.slice(0, CHANGE_DAYS).map((start, i) => {
    const own = rows.filter(row => row.at >= start && row.at < starts[i + 1]);
    const hours = Array<number>(24).fill(0);
    for (const row of own) hours[new Date(row.at).getHours()]++;
    return { start, hours, rows: own, known: start >= since };
  });
}

/** The last 24 hours of the clock, the current one last. */
export function lastHours(rows: readonly Change[], now: number): number[] {
  const hours = Array<number>(24).fill(0);
  const current = new Date(now).setMinutes(0, 0, 0);
  for (const { at } of rows) {
    const ago = Math.max(0, Math.ceil((current - at) / HOUR));
    if (ago >= 0 && ago < 24) hours[23 - ago]++;
  }
  return hours;
}

/** "3 closed, 20 new and 4 went to review." */
export function changeWords(rows: readonly Change[]) {
  const parts = ORDER.flatMap(kind => {
    const count = rows.filter(row => row.kind === kind).length;
    return count ? [`${count} ${said[kind][1]}`] : [];
  });
  if (!parts.length) return "Nothing happened.";
  const last = parts.pop();
  return `${parts.length ? `${parts.join(", ")} and ` : ""}${last}.`;
}

const ending = (day: number) => (day % 100 > 10 && day % 100 < 14 ? "th" : ["th", "st", "nd", "rd"][day % 10] ?? "th");

export function dayTitle(start: number, now: number) {
  if (start === dayStart(now)) return "Today";
  if (start === dayStart(now, 1)) return "Yesterday";
  const day = new Date(start);
  return `${day.toLocaleDateString("en-GB", { weekday: "long" })} the ${day.getDate()}${ending(day.getDate())}`;
}

/** A value between the hours, so a line runs smoothly over them. */
export function between(hours: readonly number[], place: number) {
  const at = Math.max(0, Math.min(hours.length - 1, place)), left = Math.floor(at), part = at - left;
  const next = hours[Math.min(hours.length - 1, left + 1)];
  return hours[left] + (next - hours[left]) * part * part * (3 - 2 * part);
}
