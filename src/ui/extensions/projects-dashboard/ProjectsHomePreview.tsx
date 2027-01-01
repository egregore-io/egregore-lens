// C-127: a project card's peek. Its purpose and up to four of its active
// tickets, each with Open (the ticket as an overlay), above the
// project's Needs you list. Done, dropped and subtask rows never show here.
import { Ticket } from "lucide-react";
import {
  actionItemKind,
  openReferenceOverlay,
  countedActionItems,
  isActionItemOpen,
  useLayoutPortOptional,
  type PersistedActionItem,
  type ProjectMeta,
} from "@/ui/extensions/host";
import { Button } from "@/ui/design/primitives";
import { EmptyState } from "@/ui/design/patterns";

export const PREVIEW_TICKET_LIMIT = 4;

const KIND_ORDER: Record<string, number> = { active: 0, review: 1, waiting: 2, not_started: 3 };
export const KIND_LABEL: Record<string, string> = { active: "In progress", review: "In review", waiting: "Waiting", not_started: "Not started" };

/** The project's open tickets (stories and standalone tickets), most active first. */
export const previewTickets = (projectId: string, items: readonly PersistedActionItem[]) => openTicketsOf(projectId, items).slice(0, PREVIEW_TICKET_LIMIT);

/** The open tickets of a project: what is under way first, then the latest. */
export function openTicketsOf(projectId: string, items: readonly PersistedActionItem[]): PersistedActionItem[] {
  const mine = items.filter((item) => item.egregoreProjectId === projectId);
  return countedActionItems(mine.filter(isActionItemOpen), mine)
    .slice()
    .sort((a, b) =>
      (KIND_ORDER[actionItemKind(a)] ?? 9) - (KIND_ORDER[actionItemKind(b)] ?? 9) ||
      (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

type OpenTicket = (taskRef: string) => void;

export function useOpenTicket(): OpenTicket | null {
  const layout = useLayoutPortOptional();
  if (!layout) return null;
  return (taskRef) => {
    if (openReferenceOverlay({ kind: "ticket", alias: taskRef })) return;
    void import("@/plugin/taskDiscussionSideOpen").then(({ openTaskDiscussionSide }) => {
      try {
        openTaskDiscussionSide(layout, "lens.action-board", "action-board-task", { taskRef });
      } catch {
        // The Action Board can be unregistered between rendering and this click.
      }
    });
  };
}

export function ProjectsHomePreview({
  project,
  items,
  unavailable,
  onOpenTicket,
}: {
  project: ProjectMeta;
  items: readonly PersistedActionItem[];
  /** The ticket reader is not current: say so instead of "no tickets". */
  unavailable?: boolean;
  /** Override for tests and hosts without a layout. */
  onOpenTicket?: OpenTicket;
}) {
  const fallbackOpen = useOpenTicket();
  const open = onOpenTicket ?? fallbackOpen;
  const tickets = previewTickets(project.id, items);
  const purpose = project.description?.trim();
  return (
    <div className="ph-preview">
      {purpose ? <p className="ph-preview-purpose">{purpose}</p> : null}
      <section className="ph-preview-tickets" aria-label={`Active tickets in ${project.name}`}>
        {tickets.length ? (
          <ul>
            {tickets.map((ticket) => {
              const kind = actionItemKind(ticket);
              const ref = ticket.ref && /^T-[1-9]\d*$/.test(ticket.ref) ? ticket.ref : null;
              return (
                <li key={ticket.id} className="ph-preview-ticket" data-kind={kind}>
                  <span className="ph-preview-ref"><Ticket aria-hidden="true" />{ref ?? "Ticket"}</span>
                  <span className="ph-preview-title" title={ticket.title}>{ticket.title}</span>
                  <span className="ph-preview-state">{KIND_LABEL[kind] ?? kind}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!ref || !open}
                    title={ref ? `Open ${ref}` : "This ticket has no reference to open"}
                    aria-label={`Open ${ref ?? ticket.title}`}
                    onClick={() => (ref && open ? open(ref) : undefined)}
                  >
                    Open
                  </Button>
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyState className="ph-preview-empty">
            {unavailable ? "Tickets are not available right now" : "No active tickets"}
          </EmptyState>
        )}
      </section>
    </div>
  );
}
