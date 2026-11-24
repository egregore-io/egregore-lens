import { useEffect, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Select } from "@/ui/design/primitives";
import { FormField } from "@/ui/design/patterns";
import { STATUS_LABEL, statusLabel, type ActionPriority, type ActionStatus } from "./actionBoardModel";
import type { BuiltInActionStatus } from "@/runtime/types/projects";
import { columnOf, columnsFor, itemKind, useActionColumnsRevision, type ActionColumnKind } from "./actionBoardColumns";

type FieldProps = {
  children: ReactNode;
  label: string;
};

export function Field(props: FieldProps) {
  const { children, label } = props;
  return (
    <FormField
      className="lens-board-field-wrap"
      label={label}
      labelClassName="lens-board-field-label"
    >
      {children}
    </FormField>
  );
}

export function SelectField<T extends string>({
  label,
  onChange,
  options,
  value,
}: {
  label: string;
  onChange: (value: T) => void;
  options: Record<T, string>;
  value: T;
}) {
  return (
    <Field label={label}>
      <Select
        className="lens-board-control"
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
      >
        {Object.entries(options).map(([optionValue, labelText]) => (
          <option key={optionValue} value={optionValue}>
            {labelText as string}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/**
 * A display alias (`T-<n>`, `TR-<n>`) that copies itself. Inside a clickable
 * row it never opens the row.
 */
export function CopyAlias({
  alias,
  what,
  className,
}: {
  alias: string;
  what: string;
  className?: string;
}) {
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!copied) return;
    const handle = window.setTimeout(() => setCopied(null), 1500);
    return () => window.clearTimeout(handle);
  }, [copied]);
  return (
    <button
      type="button"
      className={cn("lens-board-alias", className)}
      data-copied={copied ?? undefined}
      title={copied === "copied" ? `Copied ${alias}` : copied === "failed" ? "Copy failed" : `Copy ${alias}`}
      aria-label={`Copy ${what} alias ${alias}`}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
        if (!clipboard?.writeText) {
          setCopied("failed");
          return;
        }
        clipboard.writeText(alias).then(
          () => setCopied("copied"),
          () => setCopied("failed"),
        );
      }}
    >
      {alias}
    </button>
  );
}

/** The column header supplies the visible label for a card's status. */
/** The stage a dot paints: the built-in id, or the stage of the column's kind. */
export function statusStage(status: ActionStatus, scope = ""): string {
  if (status in STATUS_LABEL) return status;
  return KIND_STAGE[itemKind({ status, egregoreProjectId: scope })];
}

const KIND_STAGE: Record<ActionColumnKind, string> = {
  not_started: "todo",
  active: "in_progress",
  waiting: "blocked",
  review: "in_review",
  done: "done",
  dropped: "cancelled",
};

/** The status menu offers the ticket's own board's columns (its scope's), in board order. */
export function ActionStatusChip({ status, scope = "", cardTitle, disabled, onChange }: {
  status: ActionStatus;
  /** The ticket's project id ("" for none): whose columns to offer. */
  scope?: string;
  cardTitle?: string;
  disabled?: boolean;
  onChange: (status: ActionStatus) => void;
}) {
  useActionColumnsRevision();
  const label = statusLabel(status, { egregoreProjectId: scope });
  const name = cardTitle ? `Change status of ${cardTitle}: ${label}` : `Change status: ${label}`;
  const column = columnOf({ status, egregoreProjectId: scope });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="lens-board-status-chip" disabled={disabled} aria-label={name} title={name}>
          <span className="lens-project-action-dot" data-stage={statusStage(status, scope)} data-colour={column?.colour || undefined} aria-hidden="true" />
          {!cardTitle && label}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {columnsFor(scope).columns.map((next) => (
          <DropdownMenuItem key={next.id} onSelect={() => onChange(next.id)}>{next.name}</DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function statusTone(
  status: ActionStatus,
  scope = "",
): "default" | "amber" | "blue" | "green" {
  const kind = itemKind({ status, egregoreProjectId: scope });
  if (kind === "active") return "blue";
  if (kind === "review" || kind === "waiting") return "amber";
  if (kind === "done") return "green";
  return "default";
}

export function statusDotClass(status: ActionStatus, scope = "") {
  const kind = itemKind({ status, egregoreProjectId: scope });
  return cn(
    "lens-board-status-dot",
    kind === "active"
      ? "lens-board-status-dot--doing"
      : kind === "review" || kind === "waiting"
        ? "lens-board-status-dot--review"
        : kind === "done"
          ? "lens-board-status-dot--done"
          : "lens-board-status-dot--todo",
  );
}

export function Pill({
  children,
  tone = "default",
}: {
  children: ReactNode;
  tone?: "default" | "amber" | "blue" | "green" | "red";
}) {
  return (
    <span
      className="lens-board-pill"
      data-tone={tone}
    >
      {children}
    </span>
  );
}

// --- Linear-style status + priority glyphs ---------------------------------
// Status is a progress ring (empty -> partial -> filled-with-check); priority
// is a three-bar meter. Both are icon-coded so dense rows stay scannable.

const STATUS_RING: Record<BuiltInActionStatus, { progress: number; tone: string }> = {
  backlog: { progress: 0, tone: "var(--lens-text-faint)" },
  todo: { progress: 0, tone: "var(--lens-text-muted)" },
  in_progress: { progress: 0.45, tone: "var(--lens-warning)" },
  in_review: { progress: 0.8, tone: "var(--lens-accent)" },
  blocked: { progress: 0.45, tone: "var(--lens-danger)" },
  done: { progress: 1, tone: "var(--lens-good)" },
  cancelled: { progress: 0, tone: "var(--lens-text-faint)" },
};

export function StatusRing({ status: id, scope = "" }: { status: ActionStatus; scope?: string }) {
  // A custom column draws the ring of its kind's built-in stage.
  const status = statusStage(id, scope) as keyof typeof STATUS_RING;
  const meta = STATUS_RING[status];
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  return (
    <svg
      className="lens-board-status-ring"
      viewBox="0 0 14 14"
      role="img"
      aria-hidden="true"
    >
      <circle
        cx="7"
        cy="7"
        r={radius}
        fill="none"
        stroke={meta.tone}
        strokeOpacity={status === "done" ? 1 : 0.35}
        strokeWidth="1.5"
        strokeDasharray={status === "backlog" ? "2 2.5" : undefined}
      />
      {meta.progress > 0 && status !== "done" ? (
        <circle
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          stroke={meta.tone}
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray={`${meta.progress * circumference} ${circumference}`}
          transform="rotate(-90 7 7)"
        />
      ) : null}
      {status === "done" ? (
        <>
          <circle cx="7" cy="7" r={radius} fill={meta.tone} />
          <path
            d="M4.8 7.2l1.6 1.6 2.9-3.4"
            fill="none"
            stroke="var(--lens-bg-primary)"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : null}
      {status === "blocked" ? (
        <circle cx="7" cy="7" r="1.6" fill={meta.tone} />
      ) : null}
    </svg>
  );
}

const PRIORITY_BARS: Record<ActionPriority, number> = {
  urgent: 3,
  high: 3,
  medium: 2,
  low: 1,
  none: 0,
};

export function PriorityGlyph({ priority }: { priority: ActionPriority }) {
  if (priority === "none") {
    return <span className="lens-board-priority" data-priority="none" aria-hidden="true" />;
  }
  if (priority === "urgent") {
    return (
      <span
        className="lens-board-priority lens-board-priority-urgent"
        data-priority="urgent"
        aria-hidden="true"
      >
        !
      </span>
    );
  }
  const lit = PRIORITY_BARS[priority];
  return (
    <span className="lens-board-priority" data-priority={priority} aria-hidden="true">
      {[1, 2, 3].map((bar) => (
        <span
          key={bar}
          className="lens-board-priority-bar"
          data-lit={bar <= lit ? "true" : "false"}
          data-bar={bar}
        />
      ))}
    </span>
  );
}
