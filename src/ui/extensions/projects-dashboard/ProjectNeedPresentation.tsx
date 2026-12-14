import { useId, type ReactNode } from "react";
import {
  Archive,
  Check,
  ChevronRight,
  CornerUpLeft,
  Diamond,
  Download,
  MessageSquare,
  Ticket,
} from "lucide-react";
import { Chip, EmptyState, Row, SectionHeaderCount, StyledRow, TicketPresenter } from "@/ui/design/patterns";
import { Button, Identicon } from "@/ui/design/primitives";
import { formatWaited } from "@/ui/extensions/host";
import type { ProjectsHomeNeed } from "./ProjectsHomeNeedsModel";
import "./ProjectNeedPresentation.css";

const glyphs = {
  ticket: Ticket,
  install: Download,
  discussion: MessageSquare,
  decision: Diamond,
  archive: Archive,
};

export function ProjectNeedHeading({
  count,
  partial,
  id,
  leading,
  variant,
  action,
}: {
  action?: ReactNode;
  count: number;
  partial: boolean;
  id?: string;
  leading?: ReactNode;
  variant?: "widget";
}) {
  return (
    <SectionHeaderCount variant={variant}
      as="header"
      id={id}
      title="Needs you"
      titleAs="h2"
      leading={leading}
      className="project-need-heading"
      count={
        <Chip title={partial ? "Some sources are unavailable" : undefined} data-attention={count > 0}>
          {count}
          {partial && "+"}
        </Chip>
      }
    >{action}</SectionHeaderCount>
  );
}

export function ProjectNeedEmpty({ children, clear = false }: { children: ReactNode; clear?: boolean }) {
  return (
    <EmptyState className="project-need-empty" role="status">
      {clear && <Check aria-hidden="true" />}
      <span>{children}</span>
    </EmptyState>
  );
}

export function ProjectNeedReceipt({
  label,
  projectMark,
  undo,
}: {
  label: string;
  projectMark?: ReactNode;
  undo?: () => void;
}) {
  return (
    <Row className="project-need-receipt">
      <Check aria-hidden="true" />
      {projectMark}
      <span role="status">{label}</span>
      {undo && (
        <Button variant="outline" size="xs" className="project-need-undo" onClick={undo}>
          <CornerUpLeft aria-hidden="true" />
          Undo
        </Button>
      )}
    </Row>
  );
}

export function ProjectNeedRow({
  row,
  open,
  now,
  label,
  toggle,
  projectMark,
  trailing,
  children,
}: {
  row: ProjectsHomeNeed;
  open: boolean;
  now: number;
  label: string;
  toggle(): void;
  projectMark?: ReactNode;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  const controls = useId();
  const Glyph = glyphs[row.body.kind];
  const ticket = row.body.kind === "ticket" || row.body.kind === "install";
  const content = (
    <>
      <div className="project-need-row-line">
        <StyledRow
          as="button"
          density="compact"
          selected={open && !ticket}
          className="project-need-toggle"
          data-project-mark={!!projectMark}
          aria-label={label}
          aria-expanded={open}
          aria-controls={open ? controls : undefined}
          title={row.why}
          onClick={toggle}
        >
          {projectMark && (
            <>
              <ChevronRight className="project-need-chevron" aria-hidden="true" />
              {projectMark}
            </>
          )}
          <Glyph className="project-need-kind" aria-hidden="true" />
          <span className="project-need-ref">{row.ref && <Chip>{row.ref}</Chip>}</span>
          <span className="project-need-title">{row.title}</span>
          <span className="project-need-who" title={row.askedBy ?? undefined}>
            {row.askedBy && <Identicon seed={row.askedBy} />}
          </span>
          <time dateTime={new Date(row.since).toISOString()}>
            {formatWaited(Math.max(0, now - row.since))}
          </time>
        </StyledRow>
        {trailing}
      </div>
      {open && (
        <div id={controls} className="project-need-body">
          {children}
        </div>
      )}
    </>
  );
  return (
    <li
      className="project-need-item"
      data-open={open}
      onKeyDown={(event) => {
        if (!open || event.defaultPrevented || event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        toggle();
        event.currentTarget.querySelector<HTMLButtonElement>("button[aria-expanded]")?.focus();
      }}
    >
      {ticket ? (
        <TicketPresenter variant="row" selected={open}>
          {content}
        </TicketPresenter>
      ) : (
        content
      )}
    </li>
  );
}
