import { useMemo, type ReactNode } from "react";
import { openWrittenTarget, readSeatedSurfaces, useSeatedSurfaces } from "@/ui/extensions/host";
import type { ActionItem } from "./actionBoardModel";
import "./ticketSeats.css";

/** Places on a ticket for other plug-ins: a tab of its own with a mark on it, and a strip on the card.
 * The board knows nothing of what stands there. A plug-in that is off leaves nothing behind. */

type Seated = Pick<ActionItem, "id" | "ref" | "egregoreProjectId">;

function useParams({ id, ref, egregoreProjectId }: Seated) {
  return useMemo(() => ({ itemId: id, ticket: ref ?? null, projectId: egregoreProjectId || null, open: openWrittenTarget }), [id, ref, egregoreProjectId]);
}

export type TicketTab = { id: string; label: string; mark: ReactNode; body: ReactNode };

/** The tabs other plug-ins add to this ticket. `body` is drawn only while its tab is open. */
export function useTicketTabs(item: Seated): readonly TicketTab[] {
  const tabs = useSeatedSurfaces("ticket-tab");
  const marks = useSeatedSurfaces("ticket-mark");
  const params = useParams(item);
  return tabs.map(({ pluginId, surfaceId, label, Render }) => ({
    id: `${pluginId}:${surfaceId}`,
    label,
    mark: marks.filter((mark) => mark.pluginId === pluginId).map((mark) => <mark.Render key={mark.surfaceId} params={params} />),
    body: <Render key={item.id} params={params} />,
  }));
}

/** What other plug-ins say of a ticket on its card. */
export function TicketCardSeats({ item }: { item: Seated }) {
  const seats = useSeatedSurfaces("ticket-card");
  const params = useParams(item);
  if (!seats.length) return null;
  return <span className="ticket-card-seats">{seats.map(({ pluginId, surfaceId, Render }) => <Render key={`${pluginId}:${surfaceId}`} params={params} />)}</span>;
}

const NONE: readonly string[] = [];
let formsRead: { of: ReturnType<typeof readSeatedSurfaces>; forms: readonly string[]; patterns: readonly RegExp[] } = { of: [], forms: NONE, patterns: [] };

function shownElsewhere() {
  const of = readSeatedSurfaces("ticket-tab");
  if (of !== formsRead.of) {
    const forms = of.flatMap((surface) => surface.showsNotes);
    formsRead = {
      of, forms: forms.length ? forms : NONE,
      patterns: forms.map((form) => new RegExp(`^${form.split("*").map((part) => part.replace(/[\\^$.|?+()[\]{}]/g, "\\$&")).join("[^]*")}$`)),
    };
  }
  return formsRead;
}

/** Forms of notes (with * for any text) that a tab of another plug-in shows itself: the updates leave them out. */
export function useNotesShownElsewhere(): readonly string[] {
  useSeatedSurfaces("ticket-tab");
  return shownElsewhere().forms;
}

/** The same, asked once. */
export const notesShownElsewhere = (): readonly string[] => shownElsewhere().forms;

export function isNoteShownElsewhere(note: { kind: string; body: string; auto?: boolean }): boolean {
  return note.kind === "note" && !note.auto && shownElsewhere().patterns.some((pattern) => pattern.test(note.body));
}
