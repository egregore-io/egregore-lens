// A ticket's stage and status words for its chip and peek, from the column
// store (C37) the board reads: the same rule as the board's ring (a built-in
// id keeps its own stage while its column keeps the built-in's kind; any
// other column draws its kind's stage), without importing the board.
import { actionColumnOf, builtInColumns, itemKind, type ActionColumnKind } from "@/stores/actionColumns";

const KIND_STAGE: Record<ActionColumnKind, string> = {
  not_started: "todo",
  active: "in_progress",
  waiting: "blocked",
  review: "in_review",
  done: "done",
  dropped: "cancelled",
};

let builtIn: Map<string, ActionColumnKind> | null = null;
const builtInKinds = () => (builtIn ??= new Map(builtInColumns("").columns.map((column) => [column.id, column.kind])));

type Ticket = { status: string; egregoreProjectId?: string | null };

export function ticketStage(ticket: Ticket): string {
  const kind = itemKind(ticket);
  return builtInKinds().get(ticket.status) === kind ? ticket.status : KIND_STAGE[kind];
}

export function ticketStatusLabel(ticket: Ticket): string {
  return actionColumnOf(ticket)?.name ?? builtInColumns("").columns.find((column) => column.id === ticket.status)?.name ?? ticket.status;
}
