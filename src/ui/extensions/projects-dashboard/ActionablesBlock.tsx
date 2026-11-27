// The Overview's Actionables (Owner 2026-11-25: "In overview, we should have
// actionables, so that I can see at a glance tickets that have been passed
// to me"; "actionables are decisions, tickets or anything that requires
// me"). At the very top of the Action Board widget, never folded and never
// filtered: every kind of thing waiting on the person (the host's one
// actionables source), longest waiting first. Each row: its kind mark, its
// title, who asks, how long it has waited and the one action it needs; the
// hover says why. A click opens it where it lives (the caller decides:
// ticket in the rail, decision as a pop-up card, discussion at its comment).
import { Chip, EmptyState, PanelSurface, SectionHeaderCount, StyledRow, TicketPresenter } from "@/ui/design/patterns";
import { useId, type MouseEvent } from "react";
import { CircleDot, Diamond, MessageCircle, SquareTerminal } from "lucide-react";
import { linkActivation } from "@/ui/design/utils/linkActivation";
import { formatWaited, type Actionable, type ActionableAction, type ActionableKind, type TicketOpenTarget } from "@/ui/extensions/host";

const ACTION_WORD: Record<ActionableAction, string> = {
  decide: "Decide",
  review: "Review",
  answer: "Answer",
  install: "Install",
  do: "Do",
};

const KIND_WORD: Record<ActionableKind, string> = {
  decision: "Decision",
  ticket: "Ticket",
  discussion: "Question",
  terminal: "Terminal",
};

function KindMark({ kind }: { kind: ActionableKind }) {
  const Icon = kind === "decision" ? Diamond : kind === "discussion" ? MessageCircle : kind === "terminal" ? SquareTerminal : CircleDot;
  return (
    <Chip className="lens-actionables-kind" data-kind={kind} title={KIND_WORD[kind]}>
      <Icon aria-hidden="true" />
    </Chip>
  );
}

export function ActionablesBlock({ items, onOpen, unknown = false }: {
  items: readonly Actionable[];
  /** `from`: the row clicked (the open cue starts there). */
  onOpen(item: Actionable, from: Element | null, ticketTarget?: TicketOpenTarget): void;
  /** Part of the sources could not be read: the count is a lower bound. */
  unknown?: boolean;
}) {
  const headingId = useId();
  return (
    <PanelSurface variant="flush" role="region" className="lens-actionables" aria-labelledby={headingId} data-empty={items.length === 0 || undefined}>
      <SectionHeaderCount variant="widget" as="header" className="lens-actionables-head" titleAs="h3"
        titleClassName="lens-actionables-title" title={<span id={headingId}>Actionables</span>}
        count={<Chip title={unknown ? "Some sources could not be read: at least this many" : undefined}>
          {items.length}{unknown ? "+" : ""}
        </Chip>} />
      {items.length === 0 ? (
        <EmptyState className="lens-actionables-empty" body="Nothing waiting on you" />
      ) : (
        <ul className="lens-actionables-list">
          {items.map((item) => {
            const row = <StyledRow as="button" density="compact"
                type="button"
                className="lens-actionables-row"
                data-kind={item.kind}
                aria-label={`Open ${item.ref ? `${item.ref} ` : ""}${item.title}: ${ACTION_WORD[item.action].toLowerCase()}`}
                title={item.why}
                {...(item.target.kind === "ticket"
                  ? linkActivation((alternate, from) => onOpen(item, from, alternate ? "popup" : "rail"))
                  : { onClick: (event: MouseEvent<HTMLButtonElement>) => onOpen(item, event.currentTarget) })}
              >
                <KindMark kind={item.kind} />
                {item.ref ? <span className="lens-actionables-ref">{item.ref}</span> : null}
                <span className="lens-actionables-text">{item.title}</span>
                {/* Why it waits on the person, on the row itself (several when merged on one ticket). */}
                <span className="lens-actionables-reason">{item.reasons.join(" · ")}</span>
                {item.askedBy ? <span className="lens-actionables-who">{item.askedBy}</span> : null}
                <span className="lens-actionables-age" title={`Waiting ${formatWaited(item.waitedMs)}`}>{formatWaited(item.waitedMs)}</span>
                <Chip className="lens-actionables-action" data-action={item.action}>{ACTION_WORD[item.action]}</Chip>
              </StyledRow>;
            return <li key={item.key}>
              {item.kind === "ticket" ? <TicketPresenter variant="row">{row}</TicketPresenter> : row}
            </li>;
          })}
        </ul>
      )}
    </PanelSurface>
  );
}
