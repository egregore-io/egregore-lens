import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { Chip, EmptyState, SectionHeaderCount } from "@/ui/design/patterns";
import "./ProjectNeedPresentation.css";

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
